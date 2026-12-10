# Deployment

This guide describes how Acloud's hosted environments are built and deployed,
based on what is in the repository today. Only a **closed staging** environment
is defined. There is no production deployment path yet (see
[Known gaps before launch](#known-gaps-before-launch)).

Historical detail: `infrastructure/railway/README.md`,
`infrastructure/vercel/README.md`, `infrastructure/backup/README.md`,
`docs/PAYSTACK_SETUP.md`, `docs/TESTFLIGHT_BETA.md`. The top-level `README.md`
and `docs/ARCHITECTURE.md` are stale on infrastructure.

For every variable mentioned here, see `docs/guide/configuration.md`.

## Contents

- [Topology](#topology)
- [Railway: API, worker and migrations](#railway-api-worker-and-migrations)
- [Database roles and grants](#database-roles-and-grants)
- [Supabase (staging PostgreSQL)](#supabase-staging-postgresql)
- [Vercel: website](#vercel-website)
- [Backblaze B2: media bucket](#backblaze-b2-media-bucket)
- [Resend: email](#resend-email)
- [Paystack](#paystack)
- [DNS and origins](#dns-and-origins)
- [Staging database backups](#staging-database-backups)
- [iOS beta build](#ios-beta-build)
- [Release checklist](#release-checklist)
- [Rollback](#rollback)
- [Known gaps before launch](#known-gaps-before-launch)

## Topology

```
iPhone app ──HTTPS──> API (Railway) ──TLS verify-full──> Supabase PostgreSQL (schema backup_beta)
    │                      │
    │                      ├── presigns short-lived URLs ──> Backblaze B2 private versioned bucket
    └──presigned PUT/GET───┘
                           │
Browser ──HTTPS──> Website (Vercel, Next.js) ──server-side fetch──> API
Browser <──303 redirect to a presigned GET (downloads only)── Website

Worker (Railway, private) ── same DB, same B2 ── sends email (Resend or SMTP), reconciles Paystack, verifies uploads
Paystack ──signed webhook──> API /billing/webhooks/paystack
GitHub Actions (staging-backups) ── read-only DB role ──> encrypted dumps in a separate B2 bucket
```

| Component | Host | Defined in |
| --- | --- | --- |
| API (`apps/api`) | Railway service, 1 replica, public HTTPS | `infrastructure/railway/Dockerfile`, `start.mjs api` |
| Durable worker | Railway service, 1 replica, no public ingress | same image, `start.mjs worker` |
| Release migration | Railway one-off job | same image, `start.mjs migrate` |
| Website (`apps/web`) | Vercel project `acloud-web-staging` | `infrastructure/vercel/README.md` |
| Database | Supabase project "acloud-staging", schema `backup_beta` | `infrastructure/release/*.sql`, `infrastructure/backup/README.md` |
| Media storage | Backblaze B2 (S3-compatible API) | `apps/api/src/uploads/storage*.ts` |
| Database backups | GitHub Actions to a separate B2 bucket `acloud-staging-db-backups` | `.github/workflows/staging-backups.yml`, `infrastructure/backup/` |
| Email | Resend (HTTPS API) or authenticated TLS SMTP | `apps/api/src/auth/mail.ts` |
| Payments | Paystack (NGN), TEST mode only on staging | `apps/api/src/billing/` |

## Railway: API, worker and migrations

### Image

`infrastructure/railway/Dockerfile` builds from the **repository root**:

- The base image is `node:24-bookworm-slim`, pinned by digest. The `NODE_IMAGE`
  build argument may override it, but the build fails unless the override also
  ends in `@sha256:<64 hex>`.
- Builder stage: `npm ci --ignore-scripts`, `npm rebuild argon2`, copies the API
  source, migrations, the shared package and `owner-payment-test.cjs`, builds
  shared and API, then `npm prune --omit=dev`.
- Runtime stage: `NODE_ENV=production`, runs as the non-root `node` user
  (UID 1000), and contains only `apps/api/dist`, `apps/api/migrations`, the
  shared package, `node_modules`, the scripts `migrate.mjs`,
  `release-migrate.mjs`, `run-durable-worker.mjs` and `supervise-worker.mjs`,
  and the wrapper files.
- The default command is `node infrastructure/railway/start.mjs api`.
- The image contains no credentials and no web app.

### Services

Create three Railway services or jobs from the same image:

| Service | Start command | Replicas | Ingress | Volume |
| --- | --- | --- | --- | --- |
| API | `node infrastructure/railway/start.mjs api` | 1 | Public HTTPS. Health check `/health`. Listens on Railway's `PORT`. | Own persistent volume at `/data` |
| Worker | `node infrastructure/railway/start.mjs worker` | 1 | None (private) | Own persistent volume at `/data` |
| Migrate (one-off) | `node infrastructure/railway/start.mjs migrate` | run on demand | None | None |

Volumes must be mounted at `/data` (the wrapper checks
`RAILWAY_VOLUME_MOUNT_PATH=/data`), and must be writable by UID 1000. The
wrapper creates `/data/ledger` and `/data/audit` with mode 0700 and points
`LIFECYCLE_LEDGER_DIR` and `AUDIT_ARCHIVE_DIR` at them.

### What the wrapper does (`infrastructure/railway/start.mjs`)

1. `check(env, role)` refuses to start unless all of the following hold
   (details in `configuration.md`):
   - the environment is closed staging;
   - the database is Supabase with `sslmode=verify-full`;
   - the database name and bucket are explicitly bound;
   - every exposure, payment and deletion flag is `false`;
   - for the `migrate` role, the database user is `BETA_MIGRATION_ROLE`.
2. `prepare()` writes the database CA from `DATABASE_CA_PEM` or
   `DATABASE_CA_PEM_BASE64` atomically to
   `/tmp/backup-railway-config/database-ca.pem`. It refuses symlinks and loose
   permissions, sets `DATABASE_CA_FILE`, and deletes the PEM variables from the
   environment.
3. For `api` and `worker`, it prepares `/data/ledger` and `/data/audit`. For
   `api`, it sets `API_PORT` from `PORT`.
4. For `api` and `worker`, it runs `validateConfiguration()` and
   `lifecyclePolicy()` from the built API.
5. It spawns the real process and forwards SIGTERM and SIGINT:
   - `api`: `apps/api/dist/main.js`
   - `worker`: `scripts/supervise-worker.mjs`
   - `migrate`: `scripts/release-migrate.mjs --apply`
6. On failure it prints only "Railway staging configuration refused;
   credentials suppressed". For the owner payment test it may add a fixed
   `PAYMENT_TEST_*` code.

### API startup (`apps/api/src/main.ts`)

In production mode, the API refuses to start unless:

- PostgreSQL answers `SELECT 1`;
- the storage provider is healthy, meaning the B2 bucket ACL grants access only
  to its owner and bucket versioning is `Enabled` (`isHealthy()` in
  `apps/api/src/uploads/storage.ts`).

It then enables CORS for `WEB_ORIGIN` only, runs beta policy startup checks,
replays deletion tombstones from the ledger, and listens on `0.0.0.0:API_PORT`.
Every response gets `X-Request-ID`, `Cache-Control: no-store`,
`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and (in
production) HSTS.

### Worker process

`scripts/supervise-worker.mjs` loops forever:

1. Start `scripts/run-durable-worker.mjs --apply --max 1`.
2. Wait for it to exit.
3. Sleep 15 s.

Each child boots the Nest application context, writes a heartbeat row, runs
`OperationsWorker.run(1)` (schedule due jobs, then claim and run at most one
job), marks the heartbeat `STOPPED`, and exits. Scheduling and leases live in
PostgreSQL (`durable_jobs`, `durable_schedules`), so a restart loses no work.
See `docs/guide/operations-runbook.md`.

### Release migrations

Migrations are **never** run automatically by the API or worker. To migrate
staging:

1. Take a fresh database backup first: dispatch the `Staging database backups`
   workflow with mode `daily` (`infrastructure/backup/README.md` says to back
   up manually before schema migrations).
2. Run the one-off migrate job (`node infrastructure/railway/start.mjs migrate`)
   with a `DATABASE_URL` that uses the **migrator** login, and
   `BETA_MIGRATION_ROLE` set to that login name. Never give migrator
   credentials to the API or worker services.
3. `scripts/release-migrate.mjs` requires `--apply`, `NODE_ENV=production`,
   `APP_ENV=staging`, `BETA_DATABASE_NAME`, `DATABASE_CA_FILE`, a database name
   that matches, `sslmode=verify-full`, and a user equal to
   `BETA_MIGRATION_ROLE`. It then calls `migrate()` (advisory lock, checksum
   check, one transaction) and prints `{"applied":N,"result":"PASS"}`.
4. Re-apply the reviewed grants (`infrastructure/release/grants.sql`) so new
   tables get the right privileges.
5. Deploy the matching API and worker image. Migrations are additive, so the
   order is: back up, migrate, then deploy code.

`infrastructure/railway/README.md` records that staging had all 15 migrations
applied at the time it was written. The repository now has 18
(`016_saved_thumbnails.sql`, `017_storage_32gb.sql`,
`018_deferred_downgrades.sql`). Check `schema_migrations` before deploying.

## Database roles and grants

`infrastructure/release/roles.sql` is an operator-reviewed example, run once by
the database owner. It creates NOLOGIN group roles. Map real login identities
to them. It never contains passwords.

| Role | Purpose | Privileges (from `grants.sql`) |
| --- | --- | --- |
| `backup_beta_migrator` | Owns schema `backup_beta`, runs migrations | Owner |
| `backup_beta_runtime` | API and worker | SELECT, INSERT, UPDATE, DELETE on all tables, except: no writes to `schema_migrations`, `beta_environment` or `beta_acceptance`; no UPDATE or DELETE on the audit tables (`security_audit`, `internal_admin_audit`, `beta_admission_audit`, `auth_audit_events`, `upload_audit_events`, `billing_audit`, `local_cleanup_audit`); no UPDATE on `saved_thumbnails` |
| `backup_beta_operator` | Offline operator ceremonies (`beta-acceptance.mjs`, `staff-authenticator.mjs`) | SELECT on all tables; INSERT and UPDATE on `beta_environment`, `beta_acceptance`, `staff_credentials`, `internal_admin_sessions`; INSERT on `security_audit`; no access to `saved_thumbnails` |
| `backup_beta_auditreader` | Read audit trails | SELECT on `security_audit`, `internal_admin_audit`, `beta_admission_audit` |
| `backup_beta_backup` | Backup job (created privately, not in the repo) | SELECT only. `infrastructure/backup/policy.mjs` checks it is not superuser and cannot create or write. |

`roles.sql` also runs `REVOKE CREATE ON SCHEMA public FROM PUBLIC`. Its comment
says to apply grants only after migrations 001-012. Re-apply them after every
additive migration, and never grant ownership, `BYPASSRLS` or blanket UPDATE on
user, asset or object-state tables to the operator.

The Railway README asks for separate runtime and worker identities, and the
restore drill creates a `backup_beta_worker` role, but `roles.sql` defines no
worker role. See Known gaps.

## Supabase (staging PostgreSQL)

From the repository:

- The application lives in the private schema `backup_beta`
  (`infrastructure/release/roles.sql`, `infrastructure/backup/policy.mjs`).
- The Railway wrapper requires a `*.supabase.co` or `*.supabase.com` host with
  `sslmode=verify-full`, and a database name equal to `BETA_DATABASE_NAME`.
- The backup job connects through the Supabase session pooler on port 5432 in
  eu-central-1, database `postgres` (`infrastructure/backup/database.mjs`).
- The public CA certificate is supplied to Railway as `DATABASE_CA_PEM` (or
  base64). TLS verification is never disabled.
- The application tables must be found without schema qualification. Unverified
  how hosted staging does this; the likely mechanism is the `options` query
  parameter on `DATABASE_URL` (for example `-c search_path=backup_beta`), which
  is also part of the beta resource hash.
- Pool sizing: on `main` each API or worker process uses at most 5 connections.
  PR #2 (pending merge) makes this `DATABASE_POOL_MAX` (default 10). Keep the
  total across all processes, including the short-lived worker children, under
  the pooler limit.

Not in the repository: point-in-time recovery settings, Supabase plan, network
restrictions, and a production project.

## Vercel: website

From `infrastructure/vercel/README.md`:

| Setting | Value |
| --- | --- |
| Project | `acloud-web-staging`, importing this repository on `main` |
| Framework | Next.js |
| Root directory | `apps/web` |
| Include files outside root | Enabled (shared workspace) |
| Node | 24.x |
| Install command | `cd ../.. && npm ci` |
| Build command | `cd ../.. && npm run build --workspace @backup/shared && npm run build --workspace @backup/web` |
| Output | Next.js default (`.next`) |
| Domain | `staging.useacloud.com` (after following Vercel's DNS instructions) |

Environment variables: only the non-secret settings in
`infrastructure/vercel/staging.env.example`, set for both build and runtime.
Vercel needs no database, B2, SMTP, MFA, ledger or Paystack credentials. Do not
import Railway variable sets. After PR #2 merges, add
`CLIENT_IP_FORWARD_SECRET` with the same value as Railway. The production build
fails unless `WEB_ORIGIN`, `STAFF_ORIGIN` and `API_BASE_URL` are HTTPS origins
and `SECURE_COOKIES` and `ADMIN_MFA_REQUIRED` are `true`.

Vercel's "Production" deployment environment can host this staging app;
`APP_ENV` stays `staging`. Keep preview deployments protected. Fixed Origin
checks reject mutations from arbitrary preview host names anyway.

Security headers: `apps/web/next.config.ts` sets HSTS (production),
`Referrer-Policy: no-referrer`, `nosniff`, `X-Frame-Options: DENY` and a
restrictive `Permissions-Policy`. `apps/web/proxy.ts` sets a nonce-based CSP
(`apps/web/lib/security.ts`) with `connect-src 'self'`, so the browser never
calls the API or B2 directly from script.

Acceptance before use (from the Vercel README):

- the custom API DNS name and certificate verify;
- the frontend certificate is valid;
- `/status` shows Connected;
- an anonymous visit to the dashboard redirects to login;
- registration is invitation-only;
- cookies are `Secure` and `HttpOnly`;
- mutations from a foreign origin are denied.

## Backblaze B2: media bucket

The repository contains no B2 setup script for the media bucket. The
requirements below are derived from the code.

| Requirement | Why (code reference) |
| --- | --- |
| **Private bucket** (B2 "allPrivate"). The ACL may grant only the owner. | `ensurePrivate()` in `apps/api/src/uploads/storage.ts` calls `GetBucketAcl` before every operation and throws "Private bucket required" if any grant has a URI grantee or a grantee other than the owner. `AGENTS.md` rule 4. |
| **Versioning reported as `Enabled`** through the S3 API | `isHealthy()` and verification require `GetBucketVersioning` to return `Enabled`; otherwise uploads cannot be protected (`IMMUTABILITY_UNAVAILABLE`). Unverified: B2 keeps file versions by default, but confirm what its S3 API reports. |
| **No lifecycle rule that hides or deletes old versions** | Protected assets are pinned to an exact `storage_version_id`. Deleting versions would turn protected media into `OBJECT_MISSING` integrity failures. Not configured anywhere in the repo. |
| **Endpoint** `https://s3.<region>.backblazeb2.com` | Exact format enforced by `storageConfig()`. Set `B2_REGION` to match. The website's `PREVIEW_STORAGE_ORIGIN` must be the same origin (default eu-central-003). |
| **Separate buckets per environment** | Staging must not use `acloud-prod-media` (wrapper and owner-test checks). `BETA_EXPECTED_BUCKET` must restate the bucket name. Production and development stay separate (`AGENTS.md` rule 22). |
| **Application key restricted to that one bucket** | The API needs to: read the bucket ACL and versioning; put, get and head objects; list object versions; delete specific versions (only for the gated deletion flows and multipart cleanup); and create, list, complete and abort multipart uploads (`apps/api/src/uploads/storage.ts`). Grant only those capabilities, on the one bucket. Optionally restrict the key to the `objects/` prefix, which is the only key prefix the API writes (`apps/api/src/uploads/upload.service.ts`). The exact B2 capability names are not in the repo; confirm them against B2 documentation. |
| **CORS: none needed by current code** | The iOS app uploads with presigned URLs (native, no CORS). Browser downloads are top-level navigations via a 303 redirect from `/api/media-download/...`. Previews and thumbnails are fetched server-side by the website. Do not add a permissive CORS rule. |
| **Presigned URL lifetimes** | PUT at most 300 s, GET at most 60 s (`apps/api/src/uploads/input.ts`). `AGENTS.md` rules 5 and 7. |

The backup bucket `acloud-staging-db-backups` is separate. Its key must be
scoped to that bucket with the name prefix `database/` and the capabilities
`listBuckets`, `readBuckets`, `listFiles`, `readFiles` and `writeFiles`
(`validateScope` in `infrastructure/backup/policy.mjs`). The 30-day prune
calls `b2_delete_file_version` (`infrastructure/backup/b2.mjs`), so in practice
the key also needs `deleteFiles`. The scope check does not require or verify
that capability.

## Resend: email

- The API and worker send through `https://api.resend.com/emails` when
  `EMAIL_PROVIDER=resend`, using `RESEND_API_KEY` (must match `re_...`) and
  sender `Account Service <SMTP_FROM>` (`apps/api/src/auth/mail.ts`).
- Alternatively `EMAIL_PROVIDER=smtp` with `SMTP_HOST`, `SMTP_PORT` 465 or 587,
  `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_TLS=true`.
- In production every account email is queued, encrypted, in `durable_email`
  and delivered by the **worker**. With no worker running, no verification,
  reset, invitation or deletion email is sent.
- PR #2 (pending merge) adds operational alert email via Resend to
  `ALERT_EMAIL_TO`.
- The staging backup job uses its own Resend key (`BACKUP_ALERT_RESEND_KEY`)
  and sender (`BACKUP_ALERT_FROM`).
- Domain verification (SPF, DKIM, DMARC records) is not documented in the
  repository. Use a verified sending domain and a sending-only key.

## Paystack

From `docs/PAYSTACK_SETUP.md` and `apps/api/src/billing/`:

- **Webhook URL:** `https://<API_PUBLIC_ORIGIN>/billing/webhooks/paystack`
  (staging: `https://api-staging.useacloud.com/billing/webhooks/paystack`).
  `POST`, raw body at most 256 KiB, header `x-paystack-signature` verified as
  HMAC-SHA512 of the raw body with `PAYSTACK_SECRET_KEY`. Events are stored
  idempotently in `billing_webhook_events`.
- **Return URL:** `<WEB_ORIGIN>/billing/success`. A return alone never activates
  capacity; only verified server-side events do.
- **Keys:** server-side secret key only, on the Railway API and worker. No
  public key, no client SDK, nothing in the iOS app (`AGENTS.md` rule 17).
  Staging accepts only `sk_test_` with `PAYSTACK_ENVIRONMENT=TEST`; production
  requires `sk_live_` and `LIVE`.
- **Plans:** `scripts/paystack-test-plans.mjs` creates or verifies the 14
  approved TEST plans (STANDARD_32 to STANDARD_2TB, monthly and annual, NGN).
  Matching immutable `billing_prices` rows must be inserted and activated by an
  operator. No script in the repo does that insert.
- **Activation:** follow the sequence in `docs/PAYSTACK_SETUP.md`. Note that the
  current Railway wrapper refuses `BILLING_ENABLED=true` except under the
  owner payment test profile.
- Enable the `billing` row in `durable_schedules` so reconciliation runs.

## DNS and origins

Host names stated in the repository for staging:

| Host | Points to | Used as |
| --- | --- | --- |
| `staging.useacloud.com` | Vercel | `WEB_ORIGIN`, Paystack return |
| `staff-staging.useacloud.com` | the staff console host (Vercel; separate staff-host acceptance pending) | `STAFF_ORIGIN`; `STAFF_RP_ID` is this host name |
| `api-staging.useacloud.com` | Railway API | `API_PUBLIC_ORIGIN`, `API_BASE_URL`, iOS Debug `API_BASE_URL`, Paystack webhook |
| `s3.eu-central-003.backblazeb2.com` | Backblaze | iOS Debug `STORAGE_ORIGIN`, web default `PREVIEW_STORAGE_ORIGIN` |

All origins must be HTTPS with no path. `CORS_ORIGINS` must equal `WEB_ORIGIN`.
`infrastructure/railway/README.md` notes that these hostnames "still require DNS
and origin configuration". No production host names are defined.

## Staging database backups

`.github/workflows/staging-backups.yml` runs in the GitHub environment
`staging-backups`, only on `Jabia01/Acloud` and `refs/heads/main`. The schedule
and procedures are in `docs/guide/operations-runbook.md`. Owner setup steps
(create the read-only role, the GitHub environment and secrets, then the first
manual run with `force_restore=true`) are in `infrastructure/backup/README.md`.
Those steps are not confirmed complete in the repo.

## iOS beta build

- Release builds use `apps/ios/Configuration/Beta.xcconfig` and
  `Info-Beta.plist`. Supply `BETA_BUNDLE_IDENTIFIER`, `BETA_DEVELOPMENT_TEAM`,
  `BETA_API_BASE_URL`, `BETA_STORAGE_ORIGIN` and `BETA_DEPLOYMENT_FINGERPRINT`
  through reviewed build configuration.
- Generate the project with `xcodegen generate` in `apps/ios`, then archive the
  `BackupClient` scheme in Xcode with distribution signing.
- Run the preflight on macOS:

  ```sh
  BETA_ENVIRONMENT=staging BETA_DEPLOYMENT_FINGERPRINT=<64 hex> \
  BETA_BUNDLE_IDENTIFIER=<reverse.dns.id> BETA_DEVELOPMENT_TEAM=<TEAMID> \
  BETA_API_BASE_URL=https://<api host> BETA_STORAGE_ORIGIN=https://<b2 endpoint> \
  BETA_ARCHIVE_PATH=<path>.xcarchive node scripts/beta-release-preflight.mjs
  ```

  The preflight checks:

  - the identifiers and origins are valid;
  - the app icon exists;
  - the Release plist does not enable free-up-space or disposable cleanup;
  - the archive holds exactly one app, with a valid `PrivacyInfo.xcprivacy`;
  - the signature verifies strictly, with the expected team and not ad hoc;
  - Info.plist values (bundle ID, API URL, storage origin, fingerprint,
    `BetaEnvironment=staging`, `BetaRelease=true`, cleanup flags `false`,
    `BackgroundUploadsEnabled=true`) match;
  - there is no `get-task-allow` entitlement;
  - an embedded provisioning profile is present.

- Passing the preflight is local evidence only. Apple validation, TestFlight
  upload and installation remain separate steps (`docs/TESTFLIGHT_BETA.md`,
  `docs/TESTFLIGHT_ACCEPTANCE.md`).

## Release checklist

A release-gate script for the whole system does not exist. This checklist
combines the checks the repository does define. Record evidence for each item;
do not mark beta gates `PASS` without it (`scripts/beta-acceptance.mjs` needs
two distinct SUPERADMIN identities).

**Before deploying**

- [ ] CI is green on the commit: `node` and `swift` jobs (`.github/workflows/ci.yml`).
- [ ] `npm run security:scan` passes locally.
- [ ] No migration file already applied in staging was edited (the migrate
      checksum check enforces this).
- [ ] Any destructive migration has written documentation and a recovery plan
      (`AGENTS.md` rule 16).
- [ ] Railway variables reviewed against `docs/guide/configuration.md`: closed
      flags `false`, bucket binding, `sslmode=verify-full`, CA present,
      `AUDIT_ARCHIVE_KEY` and `LIFECYCLE_LEDGER_KEY` set, API and worker
      sharing `MFA_ENCRYPTION_KEY`.
- [ ] Vercel variables reviewed: HTTPS origins, `SECURE_COOKIES=true`,
      `ADMIN_MFA_REQUIRED=true`, no secrets.

**Deploy**

- [ ] Manual staging backup (`staging-backups` workflow, mode `daily`) succeeded.
- [ ] Migrate job printed `"result":"PASS"`. Grants re-applied.
- [ ] API deployed; `/health` returns 200 with `"database":"up"`.
- [ ] Worker deployed; a fresh heartbeat appears (`beta_worker_heartbeat.last_seen_at`
      within 2 minutes; the beta dashboard shows it only when support tools are enabled).
- [ ] Required `durable_schedules` rows enabled deliberately (maintenance,
      observability, audit_forward, integrity_sample, staff_uploads; billing
      only when billing is on; privacy_deletion and lifecycle-retention only
      after approval).
- [ ] Website deployed; the Vercel acceptance list above passes.

**iOS (if shipping a build)**

- [ ] `scripts/beta-release-preflight.mjs` passes on the signed archive.
- [ ] `BETA_DEPLOYMENT_FINGERPRINT` in the build equals the API's
      `X-Environment-Fingerprint` header.
- [ ] Apple validation and TestFlight processing complete.

**After deploying**

- [ ] Generated-object upload, verification (PROTECTED only after the
      server-side size and SHA-256 check), download and abort exercised on
      staging. No real customer media.
- [ ] Email delivery confirmed in a real inbox (provider acceptance alone is not
      proof).
- [ ] Alert path tested (after PR #2: an `ALERT_EMAIL_TO` delivery; backup
      alerts: workflow mode `alert-test`).

## Rollback

- **Code:** redeploy the previous Railway image or Vercel deployment.
  Migrations are forward-only and additive, so older code generally tolerates a
  newer schema. Confirm this for each migration; it is not tested in the repo.
- **Schema:** there are no down-migrations. Recovery means restoring from an
  encrypted backup, which has no tested hosted cut-over (see the runbook).
- **Owner payment test:** set `OWNER_PAYMENT_TEST_ENABLED=false` **and**
  `BILLING_ENABLED=false` together on both the API and worker
  (`docs/PAYSTACK_SETUP.md`).
- **Features:** use the beta kill switches (`beta_switches`, set through
  `POST /internal/beta/switch` with reason `SECURITY_INCIDENT`) to block
  uploads, downloads, checkout, workers and so on without redeploying. The
  endpoint needs `BETA_ALLOW_SUPPORT_TOOLS=true`, which closed staging forbids,
  so on staging today this means direct SQL (see the operations runbook).

## Known gaps before launch

- **There is no production deployment path.** `infrastructure/railway/start.mjs`
  and `scripts/release-migrate.mjs` reject anything but `APP_ENV=staging`.
  There is no production Railway template, no Vercel production template, and
  no production Supabase or B2 setup.
- **The staging wrapper cannot open the beta or billing.**
  `infrastructure/railway/start.mjs` requires `BETA_ENABLED`, `BETA_ALLOW_*`,
  `BILLING_ENABLED` and the deletion flags to be exactly `false`.
- **Railway-hosted acceptance has not happened.** `infrastructure/railway/README.md`:
  "No Railway deployment or registry publication has occurred". Local container
  checks do not establish Railway-hosted acceptance.
- **Staging may be missing migrations 016-018.** The Railway README records 15
  applied migrations; the repo has 18.
- **No worker database role.** `infrastructure/release/roles.sql` has no
  `backup_beta_worker` role, yet the Railway README asks for separate runtime
  and worker identities and `infrastructure/backup/restore.mjs` creates one.
  The grants comment also says "after migrations 001-012" and has not been
  revisited for 013-018 tables beyond `saved_thumbnails`.
- **The API and worker have separate ledger volumes.** They do not share an
  independently backed-up deletion ledger, which blocks enabling deletion
  (`infrastructure/railway/README.md`).
- **There is no B2 media bucket setup script or documented key capabilities.**
  The requirements above are derived from `apps/api/src/uploads/storage.ts`.
  B2 lifecycle, Object Lock and replication settings are not addressed.
- **The backup key's delete permission is not checked.** The backup B2 key
  scope check (`infrastructure/backup/policy.mjs`) does not require
  `deleteFiles`, yet pruning calls `b2_delete_file_version`
  (`infrastructure/backup/b2.mjs`). A key without it would fail pruning; a key
  with it is not otherwise constrained by the check.
- **DNS and TLS for the staging host names are not configured**, per
  `infrastructure/railway/README.md` and `infrastructure/vercel/README.md`.
- **Staff host acceptance is pending.** Separate staff-host and MFA acceptance
  is still required (`infrastructure/vercel/README.md`), and
  `staging.env.example` sets `INTERNAL_ADMIN_ENABLED=false`.
- **Billing prices need manual SQL.** No script inserts or activates
  `billing_prices` rows (`docs/PAYSTACK_SETUP.md`). LIVE Paystack configuration
  and plans do not exist.
- **Email domain setup is undocumented.** Resend domain verification and
  SPF/DKIM/DMARC are not described in the repository.
- **Schedules start disabled.** `durable_schedules` rows are created with
  `enabled=false` (`apps/api/migrations/010_production_hardening.sql`), and no
  deployment step or script enables them.
- **There is no automated rollback or down-migration.** Restoring a backup to a
  hosted database is untested (`infrastructure/backup/README.md`: "No hosted
  cutover").
- **iOS distribution is incomplete.** Apple validation, TestFlight upload and
  physical iPhone acceptance are pending. Physical iPhone PhotoKit upload
  integration is UNVALIDATED (`AGENTS.md`). The Release identifiers in
  `apps/ios/Configuration/Beta.xcconfig` are blank.
- **Main runs a vulnerable Next.js** (16.3.8, `/_next/image` RCE advisory) until
  PR #2 merges.
