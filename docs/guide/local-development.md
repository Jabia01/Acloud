# Local development

This guide explains how to run Acloud on your own machine, what each npm script
does, how the tests are organised, and what CI runs. It replaces the setup
sections of the top-level `README.md`, which is partly stale (it says that there
is no Paystack, B2 or worker code; all three exist now). Treat the README and the
per-ticket files in `docs/*.md` as historical detail.

Read `AGENTS.md` before changing anything. Its data-safety rules apply to local
work too: use only generated test files, never real customer media, and never
commit secrets.

## Contents

- [Prerequisites](#prerequisites)
- [First-time setup](#first-time-setup)
- [Windows notes](#windows-notes)
- [Running the API and the website](#running-the-api-and-the-website)
- [Local services (Docker Compose)](#local-services-docker-compose)
- [npm scripts reference](#npm-scripts-reference)
- [Tests](#tests)
- [Continuous integration](#continuous-integration)
- [Secret scan](#secret-scan)
- [Troubleshooting](#troubleshooting)
- [Known gaps before launch](#known-gaps-before-launch)

## Prerequisites

| Tool | Version / note | Source of truth |
| --- | --- | --- |
| Node.js | 24.x (`>=24 <25`) | `package.json` `engines` |
| npm | 11 or newer | `package.json` `engines` |
| Docker with Compose v2 | Runs PostgreSQL 17, MinIO and Mailpit | `infrastructure/docker/compose.yml` |
| Git | Any recent version | |
| macOS, Xcode (iOS 17+ SDK), XcodeGen | Only for the iOS app | `CLAUDE.md`, `.github/workflows/ci.yml` (`swift` job) |

The iOS app (`apps/ios`) cannot be built on Linux or Windows. If you cannot run
Swift checks, record them as unvalidated rather than skipping them silently.

## First-time setup

Run these from the repository root, in this order:

```sh
cp .env.example .env                      # first time only; never overwrite an existing .env
npm ci                                    # installs all three workspaces from package-lock.json
npm run build --workspace @backup/shared  # the API and web import the compiled shared package
npm run storage:configure                 # fills blank MinIO/S3 credentials in .env
npm run services:up                       # starts PostgreSQL, Mailpit, MinIO and the bucket-init job
npm run db:migrate                        # applies apps/api/migrations/*.sql
```

What each step does:

1. **`.env`**: `.env.example` holds local-only defaults (database user
   `backup_dev`, password `local_dev_only_change_me`, ports, upload limits, and
   every feature flag set to its safe "off" value). `.env` is ignored by Git
   (`.gitignore`). If you already have a `.env`, do not copy over it. Instead, add
   any new keys from `.env.example` by hand.
2. **`npm ci`**: installs the workspaces `apps/api` (`@backup/api`), `apps/web`
   (`@backup/web`) and `packages/shared` (`@backup/shared`).
3. **Build shared**: `packages/shared` compiles to `dist/`, which the API and
   web consume (`packages/shared/package.json` `main: dist/index.js`).
4. **`storage:configure`** (`scripts/setup-storage-env.mjs`): reads `.env` and,
   only where a key is missing or blank, writes random `MINIO_ROOT_USER`,
   `MINIO_ROOT_PASSWORD`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, plus
   defaults for `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `UPLOAD_MAX_BYTES`,
   `FREE_DEV_QUOTA_BYTES`, `UPLOAD_TTL_SECONDS` and `DOWNLOAD_TTL_SECONDS`. It
   never replaces a non-empty value, rewrites `.env` with mode 0600, and prints
   no credentials. `.env` must already exist.
5. **`services:up`**: builds the MinIO image from pinned source (the first build
   can take several minutes), then starts `db`, `mail`, `storage` and
   `storage-init`. See [Local services](#local-services-docker-compose).
6. **`db:migrate`** (`scripts/migrate.mjs` with `--env-file=.env`): see
   [Migrations](#migrations).

> **Never run `docker compose down -v`.** The `-v` flag deletes the
> `database-data` and `object-data` volumes, which destroys your local database
> and stored objects. `npm run services:down` stops containers but keeps volumes.

### Migrations

`scripts/migrate.mjs`:

- reads `DATABASE_URL` (required);
- takes a transaction-scoped advisory lock (`pg_advisory_xact_lock(73491001)`)
  so two runners cannot race;
- creates `schema_migrations(name, checksum, applied_at)` if missing;
- applies every `apps/api/migrations/NNN_name.sql` file not yet recorded, in
  file-name order, inside one transaction;
- refuses to continue if an already-applied file's SHA-256 has changed
  ("Applied migration was modified");
- if `DATABASE_CA_FILE` is set, requires `sslmode=verify-full` in the URL and
  verifies the server certificate against that CA.

Migrations are forward-only. There are currently 18 files, `001_foundation.sql`
to `018_deferred_downgrades.sql`. Never edit an applied migration; add a new
numbered file. Destructive migrations need written documentation and a
recovery plan (`AGENTS.md` rules 15 and 16).

## Windows notes

The API and web run on Windows. SwiftUI and the iOS simulator do not.

PowerShell equivalent of the setup (from `README.md`):

```powershell
Copy-Item .env.example .env
npm.cmd ci
npm.cmd run build --workspace @backup/shared
npm.cmd run storage:configure
npm.cmd run services:up
npm.cmd run db:migrate
```

- Use `npm.cmd` instead of `npm` if PowerShell's execution policy blocks
  `npm.ps1`.
- After installing Docker Desktop, open a new terminal so `docker` and its
  credential helper are on `PATH`.
- `.gitattributes` forces LF line endings for `*.sh`. This matters for
  `infrastructure/docker/storage-init.sh`, which runs inside a Linux container.
- Wait for PostgreSQL to be healthy before migrating:
  `docker compose --env-file .env -f infrastructure/docker/compose.yml ps`.

## Running the API and the website

Use two terminals:

```sh
npm run dev:api   # NestJS API on http://127.0.0.1:3001 (API_PORT)
npm run dev:web   # Next.js site on http://localhost:3000
```

- `dev:api` runs `node --env-file=../../.env --import tsx --watch src/main.ts`
  in `apps/api`, so it reloads on change and reads the root `.env`.
- `dev:web` runs `next dev`. `apps/web/next.config.ts` loads the root `.env`
  only in the development-server phase. In production build and server phases
  it calls `validateWebConfiguration()` instead
  (`apps/web/lib/production-config.ts`).
- `apps/web` uses Next.js 16. Read `apps/web/AGENTS.md` before changing web code.

Useful local URLs:

| URL | What it is |
| --- | --- |
| http://localhost:3000 | Website (customer control panel, pricing, login) |
| http://localhost:3000/status | Server-side API health check page |
| http://localhost:3000/admin | Staff console (needs `INTERNAL_ADMIN_ENABLED=true` locally and a staff account) |
| http://127.0.0.1:3001/health | API health: `{"status":"ok","checks":{"api":"up","database":"up"}}`, or HTTP 503 with `"degraded"` when PostgreSQL is unreachable (`apps/api/src/health.controller.ts`) |
| http://localhost:8025 | Mailpit inbox |

The browser never talks to the API directly. Next.js route handlers under
`apps/web/app/api/*` proxy to `API_BASE_URL` on the server side.
`API_BASE_URL` must never get a `NEXT_PUBLIC_` prefix.

### Running the durable worker locally

Background work (email delivery in production mode, upload verification
retries, billing reconciliation, retention, integrity sampling) runs in a
separate worker process, not in the API. Locally you can run one bounded pass
after building the API:

```sh
npm run build --workspace @backup/api
node scripts/run-durable-worker.mjs            # dry run: prints a notice and exits
node scripts/run-durable-worker.mjs --apply --max 20
```

`scripts/run-durable-worker.mjs` loads `.env` if present, validates
configuration, writes a heartbeat row to `beta_worker_heartbeat`, claims up to
`--max` jobs (1 to 100), and exits. `scripts/supervise-worker.mjs` is the
long-running loop used in deployment. See `docs/guide/operations-runbook.md`
for job types.

Scheduled job types (maintenance, billing, integrity sampling and so on) only
run when their row in `durable_schedules` has `enabled = true`. Migrations
create those rows with `enabled = false` (`apps/api/migrations/010_production_hardening.sql`,
`015_data_lifecycle.sql`), and no code enables them, so enable them
deliberately with SQL if you need them locally.

### Local email (Mailpit)

In development, `LocalAccountMailer` (`apps/api/src/auth/mail.ts`) sends account
emails over plain SMTP to `DEV_SMTP_HOST` on port 1025. It sends only when:

- `NODE_ENV` is not `production`, and
- `DEV_MAIL_ENABLED=true`, and
- `DEV_SMTP_HOST` is `127.0.0.1`, `localhost` or `mail` (the Compose service name).

Links use `WEB_BASE_URL` and carry the token in the URL fragment (`#token=...`),
so it never appears in server logs. Open http://localhost:8025 to read them.
If `EMAIL_PROVIDER` is set to `resend` or `smtp`, the local mailer hands off to
the real provider instead, so leave it as `local` in development.

### Local object storage (MinIO)

`infrastructure/docker/storage.Dockerfile` builds MinIO and the `mc` client from
pinned upstream source (`RELEASE.2025-10-15T17-29-55Z` and
`RELEASE.2025-08-13T08-35-41Z`). The MinIO web console is disabled
(`MINIO_BROWSER=off`). The one-shot `storage-init` container runs
`infrastructure/docker/storage-init.sh`, which:

- creates the bucket `S3_BUCKET` (default `backup-dev-objects`);
- removes anonymous access (`mc anonymous set none`);
- enables versioning;
- creates an application user from `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`
  with a policy limited to `objects/*` (Put/Get/GetVersion/Delete/DeleteVersion,
  multipart parts and abort) plus `GetBucketVersioning` on the bucket.

The API uses the application user, never the MinIO root user. Object keys have
the form `objects/<8 hex>/<uuid>` (`apps/api/src/uploads/upload.service.ts`).
For local MinIO, `apps/api/src/uploads/storage-config.ts` only accepts
endpoints on `localhost`, `127.0.0.1` or `storage`. `S3_PUBLIC_ENDPOINT` may
also be a `.local` host outside production, which helps when testing from a
device on your LAN.

## Local services (Docker Compose)

All services are defined in `infrastructure/docker/compose.yml` (project name
`media-backup-dev`). Every port binds to `127.0.0.1` only.

| Service | Image | Port(s) | Volume | Notes |
| --- | --- | --- | --- | --- |
| `db` | `postgres:17-alpine` | 5432 | `database-data` | Credentials from `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB`; Compose refuses to start if `.env` is missing. Health check: `pg_isready`. |
| `mail` | `axllent/mailpit:v1.29` | 1025 (SMTP), 8025 (UI) | none | Development mail sink. No delivery outside your machine. |
| `storage` | built from `storage.Dockerfile` | 9000 | `object-data` | MinIO, console off. Health check: `/minio/health/ready`. |
| `storage-init` | same image | none | none | One-shot bucket, versioning and policy setup. |
| `api` (profile `api`) | built from `infrastructure/docker/api.Dockerfile` | 3001 | none | Optional containerised API. Runs `scripts/migrate.mjs` and then `apps/api/dist/main.js` with `NODE_ENV=development`. Talks to `db`, `mail` and `storage` by service name. Signs URLs for `S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000`. |

`api.Dockerfile` is for local development only. The deployable image is
`infrastructure/railway/Dockerfile` (see `docs/guide/deployment.md`).

## npm scripts reference

### Root (`package.json`)

| Script | Command | Purpose |
| --- | --- | --- |
| `dev:api` | `npm run dev --workspace @backup/api` | API in watch mode |
| `dev:web` | `npm run dev --workspace @backup/web` | Next.js dev server |
| `build` | builds shared, then api, then web | Full build. The web build runs production config validation, so it fails without HTTPS `WEB_ORIGIN`, `STAFF_ORIGIN`, `API_BASE_URL` plus `SECURE_COOKIES=true`, `ADMIN_MFA_REQUIRED=true` and `APP_ENV` set to `staging` or `production`. CI passes placeholder `.invalid` origins for this. |
| `test` | `node --test scripts/test/*.test.mjs infrastructure/railway/owner-payment-test.test.mjs`, then shared, api and web unit tests | All unit tests. No database needed. |
| `test:integration` | `npm run test:integration --workspace @backup/api` | API integration suites against real PostgreSQL |
| `test:uploads` | `npm run test:uploads --workspace @backup/api` | Upload integration tests against real PostgreSQL and MinIO |
| `test:uploads:live` | `node scripts/validate-upload-live.mjs` | End-to-end upload check against a running local API |
| `uploads:abandoned` | `node scripts/list-abandoned-uploads.mjs` | Read-only count of expired, unfinished upload sessions by status |
| `test:auth:live` | `node scripts/validate-auth-live.mjs --web` | End-to-end account flow against running local API, web and Mailpit |
| `db:migrate` | `node --env-file=.env scripts/migrate.mjs` | Apply pending migrations |
| `storage:configure` | `node scripts/setup-storage-env.mjs` | Generate local storage credentials into `.env` |
| `services:up` | `docker compose ... up -d --build db mail storage storage-init` | Start local infrastructure |
| `services:down` | `docker compose ... down` | Stop and remove containers. Keeps volumes. |
| `services:api` | `docker compose ... --profile api up -d --build` | Also start the containerised API |
| `services:logs` | `docker compose ... logs -f` | Follow container logs |
| `security:scan` | `node scripts/security-scan.mjs` | Heuristic secret scan (see below) |

### `@backup/api` (`apps/api/package.json`)

All `node --test` scripts load the root `.env` and run with
`--test-concurrency=1` where shown.

| Script | What it runs |
| --- | --- |
| `dev` | `node --env-file=../../.env --import tsx --watch src/main.ts` |
| `build` | `tsc -p tsconfig.json` to `apps/api/dist` |
| `start` | `node --env-file=../../.env dist/main.js` |
| `test` | `jest --runInBand`, matching `test/**/*.spec.ts` (`apps/api/jest.config.cjs`) |
| `test:integration` | `node --test` over: `database`, `auth`, `dashboard`, `admin`, `billing`, `billing-migration` integration suites; `paystack-provider`, `storage-cost`, `payment-configuration`, `owner-payment-test`, `owner-device-test` (`.mjs`), `export-advancement`, `storage-provider` tests; `b2-domain`, `storage-migration`, `local-cleanup` integration; `hardening` test and integration; `beta` test and integration; `acceptance`; `lifecycle` test and integration; `preview`, `thumbnail`, `thumbnail-access` tests and `thumbnail` integration; `owner-read-only` test and integration |
| `test:uploads` | `test/upload.integration.ts` |
| `test:billing` | billing, billing-migration, paystack-provider, storage-cost, payment-configuration, owner-payment-test |
| `test:storage` | `test/storage-provider.test.ts` (no `.env` needed) |
| `test:cleanup` | `test/local-cleanup.integration.ts` |
| `test:hardening` | `test/hardening.test.ts`, `test/hardening.integration.ts` |
| `test:beta` | `test/beta.test.ts`, `test/beta.integration.ts` |
| `test:lifecycle` | `test/lifecycle.test.ts`, `test/lifecycle.integration.ts` |

### `@backup/web` (`apps/web/package.json`)

| Script | What it runs |
| --- | --- |
| `dev` | `next dev` |
| `build` | `next build --webpack` (runs `validateWebConfiguration`) |
| `start` | `next start` |
| `test` | `tsx --test test/*.test.ts test/*.test.tsx` (18 files in `apps/web/test`) |

### `@backup/shared` (`packages/shared/package.json`)

| Script | What it runs |
| --- | --- |
| `build` | `tsc -p tsconfig.json` |
| `test` | `tsx --test test/*.test.ts` (`health.test.ts`, `upload.test.ts`) |

### Standalone operator scripts (`scripts/`)

These are not wired to npm scripts. Most refuse to run without explicit flags.

| Script | Purpose |
| --- | --- |
| `scripts/run-durable-worker.mjs` | One bounded worker pass. Dry run unless `--apply`. `--max N` (1-100, default 20). Needs a built API. |
| `scripts/supervise-worker.mjs` | Loop that starts `run-durable-worker.mjs --apply --max 1`, waits for it to exit, sleeps 15 s, and repeats until SIGTERM/SIGINT. |
| `scripts/release-migrate.mjs` | Staging release migration with identity checks (see deployment guide). |
| `scripts/beta-release-preflight.mjs` | macOS-only check of a signed iOS beta archive (bundle ID, team, origins, fingerprint, privacy manifest, no debug entitlement). |
| `scripts/beta-acceptance.mjs` | Records a beta acceptance gate (`PASS`/`PENDING`/`BLOCKED`) with two distinct SUPERADMIN identities. Needs `--request-stdin --apply`. |
| `scripts/staff-authenticator.mjs` | Enrol, revoke or recover a staff authenticator with two operator attestations and a ticket UUID. Needs `--request-stdin --apply`. |
| `scripts/prepare-owner-device-test.mjs` | Writes the six `OWNER_DEVICE_TEST_*` settings for a two-hour owner-device test window to a new file. Changes nothing live. |
| `scripts/paystack-test-plans.mjs` | Lists or creates (`--apply`) the 14 approved Paystack TEST plans. Needs `--key-file` with an `sk_test_` key and `--output`. |
| `scripts/ci-integration-annotations.mjs` | CI helper that turns failing test locations into GitHub annotations without printing output bodies. |
| `scripts/security-scan.mjs` | See [Secret scan](#secret-scan). |

## Tests

| Layer | Command | Needs | Notes |
| --- | --- | --- | --- |
| Unit (all) | `npm test` | Node only | Root `scripts/test/*.test.mjs` (beta-release, paystack-test-plans, storage-policy, migrate, ci-integration-annotations), `infrastructure/railway/owner-payment-test.test.mjs`, then shared, API Jest specs and web tests |
| API integration | `npm run test:integration` | Local PostgreSQL, migrated | Suites create random schemas and assert the database host is `localhost` or `127.0.0.1` before touching it. CI also installs `postgresql-client-17` for recovery tests. |
| Upload integration | `npm run test:uploads` | PostgreSQL and MinIO running | Real presigned PUT/GET, checksum and version checks |
| Live upload check | `npm run test:uploads:live` | Built API running locally, PostgreSQL, MinIO | Generated 512 KiB file only. Asserts API and storage are local. Checks that no secret appears in API responses. |
| Live auth check | `npm run test:auth:live` | API, web and Mailpit running locally | Creates random `@example.invalid` accounts. Asserts the database and API are local. |
| Backup tooling | `cd infrastructure/backup && npm ci --ignore-scripts && npm test` | Node only | Separate package. Policy, crypto, retry, B2 and alert tests. |
| Railway wrapper | `node --test infrastructure/railway/start.test.mjs` | Node only | Guard checks for the staging start wrapper. Not part of `npm test`. |
| Swift packages | `swift test` in each `apps/ios/Packages/*` | macOS | HealthClient, PhotoDiscovery, UploadFoundation, MediaPreservation, BackupEngine, RestoreEngine |
| Swift policy scripts | `swiftc apps/ios/Sources/<Policy>.swift scripts/test/<name>.swift -o /tmp/<bin> && /tmp/<bin>` | macOS or Swift toolchain | `backup-selection.swift`, `restore-selection.swift`, `mobile-notifications.swift`. See `docs/BATCH_BACKUP.md`, `docs/BATCH_RESTORE.md`, `docs/MOBILE_NOTIFICATIONS.md`. Not run in CI. |

Never point any test at a staging or production database or bucket. The
integration suites and live validators check for local hosts, but treat that
check as a backstop, not as permission.

Live B2 storage tests are possible only with `STORAGE_PROVIDER=backblaze_b2`,
`STORAGE_ENVIRONMENT=test`, `ALLOW_LIVE_STORAGE_TESTS=true` and
`EXPECTED_TEST_BUCKET` equal to `B2_BUCKET_NAME`
(`liveTestConfig()` in `apps/api/src/uploads/storage-config.ts`). Test keys must
match `test/<run uuid>/<uuid>` (`ownedTestKey`). Use a dedicated test bucket.

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request with
`contents: read` permission. It has two jobs.

### `node` (ubuntu-latest)

Service container: `postgres:17-alpine` with the same local credentials as
`.env.example`, on port 5432.

1. Checkout, set up Node 24 with npm cache.
2. `cp .env.example .env`
3. `npm ci`
4. Build `@backup/shared`, then `@backup/api`.
5. `npm test`
6. `npm run db:migrate`
7. Install `postgresql-client-17` from the PostgreSQL apt repository (used by
   recovery tests).
8. `npm run storage:configure`
9. `npm run test:integration` with `NODE_ENV=test`. On failure,
   `scripts/ci-integration-annotations.mjs` adds file/line annotations.
10. `npm run build` with `APP_ENV=staging`, placeholder `https://*.example.invalid`
    origins, `SECURE_COOKIES=true`, `ADMIN_MFA_REQUIRED=true`. This proves the
    production web build validates.
11. Start MinIO (`storage`) with `--wait`, then run `storage-init` once.
12. `npm run test:uploads` with `NODE_ENV=test`, with the same annotation
    handling.
13. `npm run security:scan`
14. Always stop `storage` and `storage-init`.

### `swift` (macos-latest)

1. `swift test` in each of the six Swift packages listed above.
2. `brew install xcodegen`, then `xcodegen generate` in `apps/ios`.
3. `xcodebuild -project BackupClient.xcodeproj -scheme BackupClient -sdk iphonesimulator -configuration Debug CODE_SIGNING_ALLOWED=NO build`

CI does not deploy anything. The separate workflow
`.github/workflows/staging-backups.yml` runs staging database backups. See
`docs/guide/operations-runbook.md`.

## Secret scan

Run `npm run security:scan` before every commit (`CLAUDE.md`). The scanner
(`scripts/security-scan.mjs`):

- lists Git-visible files (`git ls-files --cached --others --exclude-standard`);
- fails if any `.env*` file other than `.env.example` is visible to Git;
- flags lines matching patterns for presigned signatures, B2 key assignments,
  private keys, AWS access keys, GitHub tokens, Paystack live keys, quoted
  password/secret/token assignments, credentialed PostgreSQL URLs, long bearer
  tokens, auth tokens in browser storage or `UserDefaults`, and logging of
  tokens or secret environment variables;
- allows the known local defaults (`local_dev_only_change_me`,
  `test_user:test_secret`, the Compose URL template);
- prints only file and line, never the suspected value; exits 1 on any finding.

It is a heuristic and does not scan Git history. It is not a replacement for a
dedicated secret scanner.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `Copy .env.example to .env` from Compose | `.env` is missing. Copy it (first time only). |
| `Run storage:configure` from Compose | MinIO or S3 keys are blank in `.env`. Run `npm run storage:configure`. |
| `npm run storage:configure` fails with ENOENT | `.env` does not exist yet. |
| Migration fails with "Applied migration was modified" | Someone edited an applied `.sql` file. Restore the original file and add a new migration. |
| Migration fails with a connection error | PostgreSQL is not healthy yet. Check `docker compose --env-file .env -f infrastructure/docker/compose.yml ps`. The script suppresses details on purpose. |
| Changed `POSTGRES_PASSWORD` but login fails | The `database-data` volume keeps the original password. Change the role password in PostgreSQL deliberately. Do not delete the volume. |
| API exits immediately with no output | Startup validation failed (`validateConfiguration`, `lifecyclePolicy`, beta/owner-test config). Errors are suppressed to protect secrets, and only `API_STARTUP_FAILED` is logged. Compare `.env` with `.env.example`, especially booleans (must be exactly `true` or `false`) and numeric limits. |
| `/health` returns 503 | PostgreSQL is unreachable from the API. |
| Registration emails do not arrive in Mailpit | Check `DEV_MAIL_ENABLED=true`, `DEV_SMTP_HOST=127.0.0.1` and `EMAIL_PROVIDER=local`, and that the `mail` container is up. |
| Upload authorisation fails with storage errors | MinIO not running, or the bucket was not initialised. Re-run `npm run services:up`. |
| `npm run build` fails in `@backup/web` | The production build requires HTTPS origins and secure flags (see the `build` row above). Use `npm run dev:web` for local work, or pass the CI placeholder values. |
| Web cannot reach API | `API_BASE_URL` must match `API_PORT`. If you change the port, also update the iOS `API_BASE_URL` in `apps/ios/project.yml`. |
| `npm.ps1 cannot be loaded` on Windows | Use `npm.cmd`. |

## Known gaps before launch

- **Five API test files are not run by any script or CI job.** These are
  `apps/api/test/account-email-atomic.test.mjs`,
  `apps/api/test/development-restore.test.ts`,
  `apps/api/test/media-manifest-migration.integration.ts`,
  `apps/api/test/media-manifest.test.ts` and `apps/api/test/resend-mail.test.ts`.
  None of them appear in `apps/api/package.json` scripts, and Jest only matches
  `*.spec.ts` (`apps/api/jest.config.cjs`).
- **The Railway wrapper tests are not run in CI.** `infrastructure/railway/start.test.mjs`
  is not in the root `test` script or `.github/workflows/ci.yml`.
- **The backup tooling tests only run inside the staging backup workflow**
  (`.github/workflows/staging-backups.yml`, restricted to `main` on
  `Jabia01/Acloud`), not on pull requests.
- **The Swift policy tests are not run in CI.** `scripts/test/backup-selection.swift`,
  `restore-selection.swift` and `mobile-notifications.swift` are run by hand only
  (see `docs/BATCH_BACKUP.md` and related files).
- **No end-to-end or browser tests exist for the website.** `apps/web/test` holds
  unit tests only. The live validators (`scripts/validate-*-live.mjs`) are local
  and manual.
- **The secret scan is heuristic** (`scripts/security-scan.mjs` says so). There
  is no history scan or dedicated secret scanner in CI.
- **`README.md` and `docs/ARCHITECTURE.md` are stale.** They describe a
  pre-Paystack, pre-B2, pre-worker system and should be updated or marked
  historical.
- **`uploads:abandoned` only works with a local `.env`.**
  `scripts/list-abandoned-uploads.mjs` calls `process.loadEnvFile('.env')` and
  has no `DATABASE_CA_FILE` TLS support, so it cannot be used against staging
  as written.
- **CI uses unpinned action tags** (`actions/checkout@v4`, `actions/setup-node@v4`
  in `ci.yml`), while `staging-backups.yml` pins them by commit SHA.
- **PR #2 (pending merge) upgrades Next.js from 16.3.8 to 16.5.1** to fix
  published advisories, including an unauthenticated RCE in `/_next/image`, and
  sets `images.unoptimized`. Until it merges, `main` runs the vulnerable version.
- **Physical iPhone validation is pending.** The CI `swift` job builds for the
  simulator only. Physical iPhone PhotoKit upload integration is UNVALIDATED
  (`AGENTS.md`).
