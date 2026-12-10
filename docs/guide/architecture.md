# Acloud architecture

This guide is for developers joining the project. It explains how the parts of
the Acloud monorepo fit together, how requests flow, what each API module owns,
how background work runs, and which safety rules the code enforces. Every claim
points at the source file it came from. The code is authoritative; where this
guide and the code disagree, trust the code and fix the guide.

Older documents that this guide supersedes (keep them for historical detail
only; parts of them are stale, for example `docs/ARCHITECTURE.md` and the
README predate Paystack, Backblaze B2 and the durable worker):

- `docs/ARCHITECTURE.md`, `docs/REPOSITORY_TREE.md`, `docs/SECURITY_PRINCIPLES.md`
- `docs/UPLOAD_LIFECYCLE.md`, `docs/UPLOAD_SECURITY.md`, `docs/AUTHENTICATION.md`
- `docs/THREAT_MODEL_AUTH.md`, `docs/DATA_LIFECYCLE.md`, `docs/OWNER_READ_ONLY_CONSOLE.md`

The companion guide [data-model.md](data-model.md) documents every database
table and migration.

---

## 1. System overview

Acloud is a privacy-first iPhone photo and video backup service. The repository
is an npm workspace monorepo:

| Path | What it is |
| --- | --- |
| `apps/api` | NestJS 11 HTTP API and the code the durable worker runs. PostgreSQL access through `pg` (`apps/api/src/database.service.ts`). Forward-only SQL migrations in `apps/api/migrations`. |
| `apps/web` | Next.js 16 / React 19 site: marketing and pricing pages, customer control panel (`app/(control)`), staff console (`app/admin`), and server-side proxy routes (`app/api/*`). |
| `apps/ios` | SwiftUI iPhone app plus local Swift packages (`apps/ios/Packages`), generated with XcodeGen (`apps/ios/project.yml`). |
| `packages/shared` | TypeScript contracts shared by API and web (for example `HealthResponse`, imported in `apps/api/src/health.controller.ts`). |
| `scripts` | Migration runners, the durable worker entry point and supervisor, operator tools. |
| `infrastructure` | Docker Compose for local services, Railway start wrapper, Vercel notes, database roles/grants, staging database backup job. |

### Components and external services

| Component | Hosting (as configured in the repo) | Role |
| --- | --- | --- |
| API | Railway service, `node infrastructure/railway/start.mjs api` (`infrastructure/railway/README.md`) | All business logic, authorization, quota, upload verification, billing, staff operations. |
| Durable worker | Separate Railway service, `node infrastructure/railway/start.mjs worker` | Runs jobs from the `durable_jobs` table: email, upload re-verification, billing reconciliation, deletion, exports, audit forwarding, alerts. |
| Web | Vercel (`infrastructure/vercel/README.md`) | Browser UI. Holds the customer and staff bearer tokens in HttpOnly cookies and proxies calls to the API. |
| iOS app | TestFlight / App Store | Talks to the API directly with a bearer token; uploads bytes directly to storage with short-lived signed URLs. |
| PostgreSQL | Supabase (staging). The Railway wrapper requires a `*.supabase.co` or `*.supabase.com` host (`infrastructure/railway/start.mjs`). | System of record. Also holds job queue, rate-limit counters, outboxes. |
| Object storage | Backblaze B2 via its S3-compatible API in staging/production; MinIO locally (`apps/api/src/uploads/storage-config.ts`) | Private, versioned bucket for original media. |
| Email | Resend HTTP API or authenticated TLS SMTP in staging/production; Mailpit locally (`apps/api/src/auth/mail.ts`) | Verification, password reset, invites, deletion notices. |
| Payments | Paystack (`apps/api/src/billing/provider.ts`) | NGN checkout and recurring subscriptions; webhooks to the API. |
| Staging DB backup | GitHub Actions `.github/workflows/staging-backups.yml` running `infrastructure/backup/run.mjs` | Daily encrypted logical backup to a private B2 bucket, hourly freshness check, monthly restore test. |

```mermaid
flowchart LR
  subgraph Client
    IOS[iOS app<br/>bearer token in app]
    BROWSER[Browser]
  end
  subgraph Vercel
    WEB[Next.js web<br/>pages + /api proxy routes<br/>HttpOnly cookies]
  end
  subgraph Railway
    API[NestJS API<br/>apps/api/dist/main.js]
    WORKER[Durable worker<br/>scripts/supervise-worker.mjs]
  end
  DB[(PostgreSQL<br/>Supabase)]
  B2[(Backblaze B2<br/>private, versioned)]
  RESEND[Resend / SMTP]
  PAYSTACK[Paystack]

  BROWSER -->|HTTPS, cookie| WEB
  WEB -->|Bearer token, server-side fetch| API
  IOS -->|Bearer token| API
  IOS -->|signed PUT, max 300 s| B2
  BROWSER -->|303 to signed GET, max 60 s| B2
  BROWSER -->|checkout redirect| PAYSTACK
  PAYSTACK -->|signed webhook| API
  API --> DB
  API -->|verify, sign URLs| B2
  API -->|initialize / verify / subscriptions| PAYSTACK
  WORKER --> DB
  WORKER -->|verify, abort, delete versions| B2
  WORKER -->|send queued mail| RESEND
  WORKER -->|reconcile| PAYSTACK
```

Notes on the diagram:

- The API itself does not send email in production. `AuthModule` binds
  `AccountMailer` to `DurableEmailQueue` when `NODE_ENV=production`
  (`apps/api/src/auth/auth.module.ts`), so mail is encrypted into the
  `durable_email` table and the worker delivers it (`apps/api/src/hardening/email.ts`).
- Original media bytes never pass through the API or Vercel. Uploads go from the
  iPhone straight to storage and downloads are a `303` redirect from the web
  proxy to a signed URL (`apps/web/app/api/media-download/[...segments]/route.ts`).

---

## 2. Request paths

### 2.1 Browser to web to API

The browser never sees the API bearer token.

1. Login: the browser posts to `/api/auth/login` (`apps/web/app/api/auth/[...segments]/route.ts`).
   The route forwards to `POST /auth/login` on `API_BASE_URL`, then
   `publicLogin()` (`apps/web/lib/auth-proxy.ts`) extracts the 43-character
   `sessionToken`, stores it in an HttpOnly, `SameSite=Strict` cookie named
   `__Host-backup_session` in production (`backup_session` in development), and
   returns only a whitelisted user summary to the browser.
2. Later calls go to one of the proxy routes, which read the cookie and call the
   API with `Authorization: Bearer <token>`:

| Web proxy route | Forwards to | Notes |
| --- | --- | --- |
| `app/api/auth/[...segments]` | `/auth/*`, `/me`, `/sessions`, `/devices` | Fixed route table; non-GET requests must pass `sameOrigin()` against `WEB_ORIGIN` and be `application/json`; body limit 16 KiB. |
| `app/api/control/[...segments]` | `/assets`, `/storage/summary`, `/backup/summary`, `/media-manifests...`, `/assets/:id/download` | Allowlist in `controlRoute()` (`apps/web/lib/control.ts`). |
| `app/api/billing/[...segments]` | `/billing/*` | Customer billing pages. |
| `app/api/privacy/[...segments]` | `/privacy/*` | Deletion and export. |
| `app/api/beta/[...segments]` | `/beta/*` | Invite redemption, acknowledgement, feedback. |
| `app/api/internal/[...segments]` | `/internal/*` | Staff console. Uses a separate cookie `__Host-backup_staff` (`apps/web/lib/admin.ts`). |
| `app/api/media-download/[...segments]` | `POST /assets/:id/download` or `POST /media-manifests/:m/resources/:r/download` | Requires a same-origin navigation (`downloadNavigationAllowed`), then returns `303` to the signed storage URL. |
| `app/api/media-preview/[id]`, `app/api/media-thumbnail/[id]` | `/restore/assets/:id/preview...`, `/restore/assets/:id/thumbnail` | Bounded preview and small private thumbnails. |

The web layer also sets a nonce-based Content Security Policy and
`Cache-Control: private, no-store` on every page through `apps/web/proxy.ts`
and `apps/web/lib/security.ts`.

### 2.2 iOS to API

The iOS app calls the API directly with `Authorization: Bearer <token>`
(`apps/ios/Packages/UploadFoundation/Sources/UploadFoundation/HTTPUploadClients.swift`,
`apps/ios/Packages/BackupEngine/Sources/BackupEngine/HTTPMultipartAPI.swift`).
The API base URL is a build setting (`API_BASE_URL` in `apps/ios/project.yml`,
`BETA_API_BASE_URL` in `apps/ios/Configuration/Beta.xcconfig`). No storage
credentials are embedded in the app; the app only ever receives short-lived
signed URLs from the API.

Typical single-object upload (see `apps/api/src/uploads/upload.controller.ts`
and `upload.service.ts`):

```mermaid
sequenceDiagram
  participant App as iOS app
  participant API
  participant DB as PostgreSQL
  participant S as B2 / MinIO
  App->>API: POST /uploads (media_type, size, sha256, Idempotency-Key)
  API->>DB: lock user, reserve quota, create asset + upload_session (QUEUED)
  API-->>App: upload id + signed PUT (TTL <= 300 s)
  App->>API: POST /uploads/:id/start (status UPLOADING)
  App->>S: PUT bytes with signed URL
  App->>API: POST /uploads/:id/complete
  API->>DB: UPLOADED, then VERIFYING with 16-minute lease
  API->>S: GetBucketVersioning, HeadObject, GetObject (stream + SHA-256)
  API->>DB: PROTECTED (or FAILED) + asset_verifications row
  API-->>App: status
```

Multipart uploads add `POST /uploads/:id/multipart`, `GET /uploads/:id/parts`,
`POST /uploads/:id/parts/:number/authorize` and
`POST /uploads/:id/complete-multipart` before `complete`.

### 2.3 Paystack to API

Paystack posts to `POST /billing/webhooks/paystack`
(`apps/api/src/billing/controller.ts`). The API keeps the raw body
(`rawBody:true` in `apps/api/src/main.ts`), rejects bodies over 256 KiB, checks
the `x-paystack-signature` HMAC-SHA512 against the Paystack secret key with a
constant-time compare (`apps/api/src/billing/provider.ts`), and records each
event once in `billing_webhook_events` keyed by `event_key`
(`apps/api/src/billing/service.ts`). The browser checkout return URL is
`WEB_ORIGIN/billing/success`; payment status is always re-verified server-side
with Paystack's verify endpoint and is never trusted from the client.

### 2.4 Global API behaviour

From `apps/api/src/main.ts`:

- JSON body limit 64 KiB, urlencoded 16 KiB, `x-powered-by` disabled.
- Every response gets a random `X-Request-ID`, `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and in
  production/staging `Strict-Transport-Security`.
- Express `trust proxy` is hard-coded to `false` on `main`. (Added by PR #2,
  pending merge: `TRUST_PROXY` becomes `false` or a hop count of 1 to 3, `true`
  is refused, and the web proxy sends an HMAC-signed `X-Acloud-Client-IP`
  header using the shared `CLIENT_IP_FORWARD_SECRET`, at least 32 characters,
  set on both Railway and Vercel.)
- CORS is only enabled in production/staging, for `WEB_ORIGIN`, without
  credentials, methods GET/POST/DELETE.
- In production/staging, startup refuses to listen unless the database is
  reachable and the storage bucket is healthy (versioning enabled; for B2 the
  bucket ACL must also grant nothing beyond the owner).
- A global exception filter (`apps/api/src/auth/safe-errors.ts`) returns safe
  messages and records failures through `BetaErrorReporter`.
- `GET /health` returns `{status, checks:{api, database}}` with 200 or 503
  (`apps/api/src/health.controller.ts`).

---

## 3. API module map

`apps/api/src/app.module.ts` imports, in order: `MediaManifestModule`,
`RestoreModule`, `BetaCoreModule`, `BetaModule`, `HardeningModule`,
`OperationsModule`, `AuthModule`, `UploadModule`, `LocalStorageModule`,
`AdminModule`, `BillingModule`, and registers `HealthController` and
`DatabaseService`.

Two global guards apply to every route: `ProductionRateGuard`
(`apps/api/src/hardening/limiter.ts`, registered by `HardeningModule`) and
`BetaRequestGuard` (registered by `BetaCoreModule` in
`apps/api/src/beta/module.ts`). `SafeMetricsInterceptor` is a global
interceptor.

| Module (folder) | Controllers and route prefixes | What it owns |
| --- | --- | --- |
| Root (`database.service.ts`, `health.controller.ts`, `main.ts`) | `GET /health` | `pg` pool (max 5 connections on `main`, 2 s connect/query/statement timeouts, optional verified TLS via `DATABASE_CA_FILE`). Bootstrap and security headers. PR #2 (pending merge) adds `DATABASE_POOL_MAX` (default 10, range 1 to 50) and `idle_in_transaction_session_timeout` of 60 s. |
| `auth` | `POST /auth/register`, `/auth/login`, `/auth/logout`, `/auth/email/verify`, `/auth/email/resend`, `/auth/password/forgot`, `/auth/password/reset`; `GET /me`; `GET/DELETE /sessions`, `DELETE /sessions/:id`; `GET/POST /devices`, `DELETE /devices/:id` | Customer accounts, Argon2id passwords (`password.service.ts`, at most 2 concurrent hashes and 16 waiters), opaque bearer sessions (SHA-256 hash stored, 30-day expiry, `MAX_ACTIVE_SESSIONS` default 10), devices, verification (24 h) and reset (30 min) tokens, `SessionGuard`, `AuthRateLimit`, mail transports (`mail.ts`). |
| `uploads` | `POST /uploads`, `GET /uploads/:id`, `POST /uploads/:id/start`, `/complete`, `/multipart`, `GET /uploads/:id/parts`, `POST /uploads/:id/parts/:number/authorize`, `/complete-multipart`, `DELETE /uploads/:id`; `GET /assets`, `/assets/:id`, `/assets/:id/integrity`, `POST /assets/:id/download`; `GET /storage/summary`, `/backup/summary` | Upload sessions, quota reservation, server-side verification, the `PROTECTED` transition, protected inventory, signed download grants. `ObjectStorageProvider` (`storage.ts`) with MinIO and B2 implementations, chosen by `createStorageProvider()`. |
| `media-manifests` | `/media-manifests` (create, list, get, `for-asset/:id`, `:id/status`, `:id/source-changed`, resource `capture`, `upload`, `download`, `restore-authorization`, `:id/restore-plan`) | Multi-resource PhotoKit preservation records (Live Photos, RAW, edits) linking resources to assets. |
| `restore` | `/restore/status`, `/restore/assets/:id` (get, `authorize`, `recheck`, `preview`, `preview/authorize`, `preview/recheck`, `thumbnail-evidence`, `thumbnail` GET/POST), `POST /restore/events` | Restore authorization, preview bytes (up to 32 MiB, `preview-policy.ts`), small private JPEG thumbnails (max 40 KiB, 240x240, no EXIF, 32 MiB per account, `thumbnail-policy.ts`), restore telemetry. |
| `local-storage` | `/storage/free-up-space/policy`, `eligibility`, `prepare`, `consume`, `confirm-result` | "Free up space" proofs. Disabled unless `NODE_ENV` is not production and both `ENABLE_FREE_UP_SPACE` and `DISPOSABLE_CLEANUP_CONTEXT` are `true` (`cleanupEnabled()` in `service.ts`). The server never deletes device photos. |
| `billing` | `/billing/status`, `plans`, `subscription`, `history`, `checkout`, `cancel`, `plan-change`, `plan-change/undo`, `webhooks/paystack`; staff `/internal/billing`, `accounts`, `users/:id`, `users/:id/reconcile` | Plans, prices, Paystack checkout and subscriptions, webhooks, entitlement and quota projection (`entitlement.ts`), configuration gate (`configuration.ts`), storage cost estimate (`storage-cost.ts`). |
| `admin` | `/internal/login`, `auth/challenge`, `me`, `logout`, `overview`, `storage`, `system`, `security`, `users`, `users/:id`, `users/:id/status`, `users/:id/quota`, `users/:id/sessions/revoke`, `users/:id/:kind/:target/revoke`, `uploads`, `uploads/:id/:action`, `devices`, `audit`, `admins`, `admins/:id` | Staff identities, roles (`SUPERADMIN`, `SUPPORT`, `READ_ONLY_OPS` in `policy.ts`), staff sessions (15-minute expiry, 5-minute idle), MFA (`hardening/staff-mfa.ts`), audited mutations with approved reason codes, staff upload jobs, owner read-only mode (`owner-read-only.ts`). Only enabled when `INTERNAL_ADMIN_ENABLED=true` and, in production, `ADMIN_MFA_REQUIRED=true`. |
| `beta` | `/beta/redeem`, `errors`, `admission`, `status`, `acknowledge`, `feedback`; staff `/internal/beta/dashboard`, `invites`, `invites/:id/revoke`, `accounts/:id`, `switch` | Private-beta control plane: invite-only onboarding, acceptance gates bound to a specific environment and release, kill switches (`beta_switches`), per-user and global caps, owner device test mode (`owner-test.ts`), client error outbox (`errors.ts`). |
| `hardening` | `HardeningModule` (global): no controllers. `OperationsModule` (`operations.ts`): `/privacy/*`, `/internal/operations/metrics`, `/internal/operations/jobs`, `/internal/lifecycle/*` | Configuration validation (`config.ts`), durable job queue (`jobs.ts`), encrypted email queue (`email.ts`), distributed rate limiting (`limiter.ts`), allowlisted logging (`logging.ts`), audit outbox (`audit.ts`), observability and alerts (`observability.ts`), staff MFA, privacy controller, and the `OperationsWorker` job dispatcher. |
| `lifecycle` (providers registered by `OperationsModule`) | via `/privacy/*` and `/internal/lifecycle/*` | Account deletion state machine and manifests (`service.ts`), encrypted on-disk deletion ledger and tombstones (`ledger.ts`), privacy exports (`exports.ts`), retention policies (`retention.ts`), policy and env parsing (`policy.ts`). |

---

## 4. Background jobs and the durable worker

### 4.1 Queue (`apps/api/src/hardening/jobs.ts`)

All background work lives in PostgreSQL. There is no Redis or external queue.

- `DurableJobs.enqueue(kind, key, payload)` inserts into `durable_jobs` with
  `dedupe_key = sha256(kind + NUL + key)`; duplicates are absorbed by the
  unique constraint. Payloads may only contain the keys `userId`, `requestId`,
  `exportId`, `emailId`, `afterId`, `uploadId`, each a v4 UUID; some kinds
  require specific keys.
- Job kinds: `MAINTENANCE`, `RETENTION`, `BILLING_RECONCILE`,
  `ADMIN_UPLOAD_JOBS`, `INTEGRITY_SAMPLE`, `AUDIT_FORWARD`, `OBSERVABILITY`,
  `DELETION_SWEEP`, `ACCOUNT_DELETE`, `ACCOUNT_REDELETE`, `PRIVACY_EXPORT`,
  `EMAIL`, `UPLOAD_VERIFY`, `STALE_MULTIPART`.
- `schedule()` reads due rows from `durable_schedules` (only where
  `enabled=true`), enqueues one job per schedule if none is already pending or
  running, and advances `next_at`.
- `claim()` marks expired `RUNNING` jobs that exhausted `max_attempts` as
  `DEAD`, then takes one ready job with `FOR UPDATE SKIP LOCKED`, sets a fresh
  `lease_id` and a 20-minute `lease_until`. Kinds paused by beta kill switches
  (`BetaPolicy.pausedJobs()`) are skipped.
- `complete()` and `fail()` are fenced on `lease_id`. Failures back off
  `min(3600, 15 * 2^attempts)` seconds; after `max_attempts` (default 8) the job
  is `DEAD`.
- `drain()` processes at most `min(max, 100)` jobs.

### 4.2 Handlers (`OperationsWorker` in `apps/api/src/hardening/operations.ts`)

| Kind | Default schedule (`durable_schedules`) | What it does |
| --- | --- | --- |
| `MAINTENANCE` | `maintenance`, 300 s | Enqueues `UPLOAD_VERIFY` for uploads that failed with `STORAGE_UNAVAILABLE` and `STALE_MULTIPART` for expired multipart uploads; clears dead email payloads (7 days, or 24 h for verify/reset); deletes expired rate-limit rows and old staff challenges; expires privacy exports and cleanup proofs; re-runs entitlement projection for subscriptions/manual overrides past their end date. |
| `BILLING_RECONCILE` | `billing`, 300 s | Without a user, pages through accounts with subscriptions or checkouts and enqueues per-user reconciles; with a user, calls `BillingService.reconcile`. Paused unless beta payments or the owner payment test is active. |
| `ADMIN_UPLOAD_JOBS` | `staff_uploads`, 60 s | Runs staff-requested verify/abort jobs (`AdminService.runJobs`). |
| `INTEGRITY_SAMPLE` | `integrity_sample`, 3600 s | Re-samples protected objects (`ObservabilityService.sampleIntegrity`). |
| `AUDIT_FORWARD` | `audit_forward`, 60 s | Delivers `audit_outbox` rows to the `AuditSink`. |
| `OBSERVABILITY` | `observability`, 60 s | Flushes client error outbox, checks alert thresholds, delivers alerts. |
| `DELETION_SWEEP` | `privacy_deletion`, 300 s | Enqueues `ACCOUNT_DELETE` and `ACCOUNT_REDELETE` work, skipping accounts on hold. |
| `RETENTION` | `lifecycle-retention`, 86400 s (migration 015) | Runs retention; applies only if `RETENTION_EXECUTION_ENABLED=true`, otherwise a dry run. |
| `ACCOUNT_DELETE`, `ACCOUNT_REDELETE` | on demand | Account deletion and replay after restore; continue by re-enqueueing. |
| `PRIVACY_EXPORT` | on demand | Builds export chunks in batches; dead jobs mark the export `FAILED`. |
| `EMAIL` | on demand | Decrypts one `durable_email` row and sends it through Resend, SMTP or (development only) the local sink. |
| `UPLOAD_VERIFY`, `STALE_MULTIPART` | on demand | Re-verify an upload; abort an expired incomplete multipart upload and release its reservation. |

After each run the worker also moves deletion requests whose job died to
`FAILED_REVIEW` and marks dead email rows.

Important: every row in `durable_schedules` is inserted with `enabled=false`
(migrations 010 and 015), and `scripts/run-durable-worker.mjs` prints "No
schedules enabled automatically". Scheduled jobs do nothing until an operator
enables them in the database.

### 4.3 Processes

| File | Role |
| --- | --- |
| `scripts/run-durable-worker.mjs` | Loads `.env` if present, validates configuration and lifecycle policy, exits with a dry-run message unless `--apply` is given. Creates a Nest application context (no HTTP), runs `BetaPolicy.startup()` and tombstone replay, writes a heartbeat to `beta_worker_heartbeat` every 30 s, calls `OperationsWorker.run(max)` with `--max` 1 to 100 (default 20), and marks the heartbeat `STOPPED` on exit. Handles SIGTERM/SIGINT. |
| `scripts/supervise-worker.mjs` | Long-running loop: spawns `run-durable-worker.mjs --apply --max 1`, waits for it to exit, sleeps 15 s, repeats until aborted. PostgreSQL owns scheduling and lease fencing. |
| `infrastructure/railway/start.mjs` | Railway entry point with roles `api`, `worker`, `migrate`. `check()` refuses anything that is not staging (`NODE_ENV=production`, `APP_ENV=staging`, `STORAGE_ENVIRONMENT=staging`, `STORAGE_PROVIDER=backblaze_b2`), refuses the bucket name `acloud-prod-media`, requires `B2_BUCKET_NAME` = `BETA_EXPECTED_BUCKET`, a Supabase host with `sslmode=verify-full`, and that a list of exposure flags are `false`. `prepare()` writes the database CA atomically to `/tmp/backup-railway-config/database-ca.pem`, requires a `/data` volume and creates private `/data/ledger` and `/data/audit` (setting `LIFECYCLE_LEDGER_DIR` and `AUDIT_ARCHIVE_DIR`). It then spawns `apps/api/dist/main.js`, `scripts/supervise-worker.mjs` or `scripts/release-migrate.mjs --apply`. |

---

## 5. Security model summary

### 5.1 Customer authentication

- Passwords: Argon2id, 64 MiB memory, 3 iterations (`apps/api/src/auth/password.service.ts`).
  A dummy hash keeps timing similar for unknown emails.
- Sessions: 32 random bytes, base64url (43 characters), returned only by
  `/auth/login`; only the SHA-256 hash is stored in `sessions.token_hash`.
  Sessions expire after 30 days and can be revoked individually, all others,
  or per device (`apps/api/src/auth/auth.service.ts`).
- `SessionGuard` accepts only `Bearer [A-Za-z0-9_-]{43}`
  (`apps/api/src/auth/session.guard.ts`).
- Email links put the token in the URL fragment so it is never sent in HTTP
  requests or referrers (`apps/api/src/auth/mail.ts`).
- Public self-registration is refused when `NODE_ENV=production` or beta mode is
  on: `register()` throws "Customer onboarding awaits private beta approval"
  (`apps/api/src/auth/auth.service.ts`). Accounts in hosted environments are
  only created through beta invites (`BetaService.redeem` in
  `apps/api/src/beta/service.ts`).

### 5.2 Staff authentication and MFA

- Separate tables (`internal_admins`, `internal_admin_sessions`) and a separate
  cookie in the web app.
- Staff sessions expire after 15 minutes and require activity within 5 minutes;
  sensitive operations require MFA verified within the last 5 minutes
  (`apps/api/src/admin/service.ts`).
- MFA (`apps/api/src/hardening/staff-mfa.ts`): TOTP secrets encrypted with
  AES-256-GCM under `MFA_ENCRYPTION_KEY` with the admin id as associated data,
  replay protection through `last_step`; or ES256 passkey assertions with
  2-minute single-use challenges, origin and RP ID checks, and sign-counter
  checks. Enrolment is out-of-band (for example `scripts/staff-authenticator.mjs`);
  there is no browser passkey registration.
- In production, if a staff member has no credential, login fails.
- Owner read-only mode (`apps/api/src/admin/owner-read-only.ts`): when
  `STAFF_OWNER_READ_ONLY_ENABLED=true` (staging only, beta off), one bound
  `SUPERADMIN` with an MFA credential may only use read endpoints, for at most
  30 days.

### 5.3 Audit

- Domain audit tables: `auth_audit_events`, `upload_audit_events`,
  `internal_admin_audit`, `billing_audit`, `local_cleanup_audit`,
  `operational_security_events`, `deletion_events`, `beta_admission_audit`.
  Triggers make them append-only (see [data-model.md](data-model.md)).
- Migration 010 mirrors inserts from the main audit tables into a unified
  `security_audit` table, and every `security_audit` insert adds a row to
  `audit_outbox`.
- `AuditOutbox.forward()` (`apps/api/src/hardening/audit.ts`) delivers to an
  `AuditSink`. With `AUDIT_ARCHIVE_DIR` set (the Railway wrapper sets
  `/data/audit`) the sink is `EncryptedAuditExport`
  (`apps/api/src/beta/archive.ts`): one AES-256-GCM file per record under
  `AUDIT_ARCHIVE_KEY`. Without it the sink is `PendingAuditSink`, which always
  fails, so the outbox grows.
- Staff mutations go through `AdminService.operate()`, which requires an
  idempotency key and an approved reason (`SUPPORT_REQUEST`,
  `SECURITY_INCIDENT`, `DEVELOPMENT_QUOTA`, `STAFF_ACCESS_REVIEW`) and records
  before/after summaries.

### 5.4 Rate limiting

- Global `ProductionRateGuard` (`apps/api/src/hardening/limiter.ts`) limits per
  IP, per email in the body, and per Authorization header. Production defaults:
  auth-like actions 30 per 10 minutes per IP and 15 per account; other
  mutations 120 per minute; reads 600 per minute (overridable with
  `AUTH_IP_LIMIT`, `MUTATION_IP_LIMIT`, `READ_IP_LIMIT`). Keys are
  HMAC-SHA256 under `RATE_LIMIT_KEY_SECRET`.
- Storage backend: PostgreSQL `distributed_limits` (required in production via
  `RATE_LIMIT_BACKEND=postgres`, `apps/api/src/hardening/module.ts`) or an
  in-memory map in development. If the store fails the request is rejected
  with 503, not allowed through.
- Additional in-process limiters: `AuthRateLimit` on auth endpoints and
  `AdminRateLimit` on staff endpoints. These are per-instance memory maps.
- On `main`, `trust proxy` is `false`, so behind Railway's proxy `request.ip`
  is the proxy address and per-IP limits are shared by all clients. PR #2
  (pending merge) addresses this with `TRUST_PROXY` and the signed
  `X-Acloud-Client-IP` header.

### 5.5 Logging redaction

- `logEvent()` / `safeLog()` (`apps/api/src/hardening/logging.ts`) emit JSON
  with only an allowlisted set of fields: timestamp, code (uppercase pattern),
  severity, service, correlation id, count, duration. Anything else is dropped.
- Nest's own logger is disabled (`logger:false` in `main.ts` and the worker).
- Scripts print fixed messages on failure ("Details suppressed to protect
  credentials").
- `SENSITIVE_LOGGING=true` is refused in production/staging
  (`apps/api/src/hardening/config.ts`).
- Email payloads are encrypted at rest in `durable_email` and wiped after
  sending.

### 5.6 Private storage and signed URLs

- The S3 bucket must have versioning enabled; B2 calls also check the bucket
  ACL grants nothing beyond the owner (`ensurePrivate()` in
  `apps/api/src/uploads/storage.ts`). Startup in production/staging fails if
  storage is unhealthy.
- Object keys are random (`objects/<8 hex>/<uuid>`); filenames are never part of
  a key. Clients cannot choose keys.
- Upload authorizations are signed PUTs bound to the exact key, content length
  and (MinIO) SHA-256, with TTL at most 300 s (`uploadTTL()` in
  `apps/api/src/uploads/input.ts`). Multipart part URLs also max 300 s.
- Download authorizations are signed GETs pinned to the verified version id,
  TTL at most 60 s (`downloadTTL()`).
- Every asset records its `storage_provider` and `storage_binding` (a hash of
  provider, environment, endpoint and bucket, excluding credentials), and the
  provider refuses to touch an asset whose binding does not match the current
  deployment (`assertBinding()`).

### 5.7 Payments

- Paystack secret key only on the server. Key prefix must match the
  environment: `sk_live_` in production, `sk_test_` in staging
  (`apps/api/src/hardening/config.ts`, `apps/api/src/billing/configuration.ts`).
- Checkout URLs are accepted only if they are `https://checkout.paystack.com`.
- Webhooks are signature-checked and idempotent. Entitlements change only from
  verified server-side events or reconciliation.
- The iOS app contains no payment code (AGENTS.md rule 17).

---

## 6. Environment separation

### 6.1 API (`apps/api/src/hardening/config.ts`, `validateConfiguration`)

Runs at API startup, worker startup and in the Railway wrapper. The mode is
`APP_ENV`, else `NODE_ENV`, else `development`, and must be one of
`development`, `test`, `staging`, `production`. `NODE_ENV=production` is only
allowed with mode `staging` or `production`.

For `staging` and `production` the API refuses to start unless:

| Area | Requirement |
| --- | --- |
| Runtime | `NODE_ENV=production`. |
| Dangerous flags | Each of `ENABLE_FREE_UP_SPACE`, `DISPOSABLE_CLEANUP_CONTEXT`, `DEV_MAIL_ENABLED`, `DEV_PHOTOKIT_ENABLED`, `B2_LIVE_TEST_ENABLED`, `ALLOW_ADMIN_BOOTSTRAP`, `MOCK_BILLING_ENABLED`, `DEBUG_ENDPOINTS_ENABLED`, `ALLOW_LIVE_STORAGE_TESTS`, `CUSTOMER_REGISTRATION_ENABLED` is unset or `false`. |
| Storage | `STORAGE_PROVIDER=backblaze_b2` and `STORAGE_ENVIRONMENT` equals the mode; endpoint must be `https://s3.<region>.backblazeb2.com` (`storage-config.ts`). |
| Secrets | `DATABASE_URL`, `B2_KEY_ID`, `B2_APPLICATION_KEY`, `RATE_LIMIT_KEY_SECRET`, `MFA_ENCRYPTION_KEY` present, 16+ characters, and not looking like placeholders. `MFA_ENCRYPTION_KEY` must be 64 hex characters. |
| Database | Password present, `sslmode=verify-full`, `DATABASE_CA_FILE` set. |
| Controls | `RATE_LIMIT_BACKEND=postgres`, `SECURE_COOKIES=true`, `ADMIN_MFA_REQUIRED=true`. |
| Origins | `WEB_ORIGIN`, `STAFF_ORIGIN`, `API_PUBLIC_ORIGIN` are bare HTTPS origins (not localhost or `.invalid`); `CORS_ORIGINS` equals `WEB_ORIGIN`; `STAFF_RP_ID` equals the staff hostname. |
| Transport | On `main`: `TRUST_PROXY=false`. PR #2 (pending merge): `TRUST_PROXY` must be set to `false` or `1`-`3`, and `CLIENT_IP_FORWARD_SECRET` must be valid. |
| Email | `SMTP_FROM` set; `EMAIL_PROVIDER=resend` with `RESEND_API_KEY` starting `re_`, or `EMAIL_PROVIDER=smtp` with `SMTP_TLS=true`, host, user and password. PR #2 (pending merge): if `ALERT_EMAIL_TO` is set it must be a valid address and `EMAIL_PROVIDER` must be `resend`. |
| Billing | If `BILLING_ENABLED=true`: `PAYSTACK_ENVIRONMENT` is `LIVE` (production) or `TEST` (staging) and the key prefix matches. |
| Lifecycle | `DELETION_COOLDOWN_SECONDS` at least 86400 if set; `ACCOUNT_DELETION_ENABLED=true` requires `PRIVACY_RETENTION_APPROVED=true`. |

It also runs `betaConfiguration()` (`apps/api/src/beta/config.ts`: beta must be
on isolated staging, bound to `BETA_DATABASE_NAME` and `BETA_EXPECTED_BUCKET`,
payments TEST only, real media requires B2), the owner payment test check
(`infrastructure/railway/owner-payment-test.cjs`) and the owner read-only check.
`lifecyclePolicy()` (`apps/api/src/lifecycle/policy.ts`) separately requires an
encrypted deletion ledger before deletion execution is enabled.

Storage separation (`apps/api/src/uploads/storage-config.ts`): non-production
`NODE_ENV` may not use a `staging` or `production` storage environment, and B2
in development/test is only allowed for an explicitly named test bucket
(`ALLOW_LIVE_STORAGE_TESTS=true` and `EXPECTED_TEST_BUCKET`).

### 6.2 Web (`apps/web/lib/production-config.ts`)

`validateWebConfiguration()` runs from `apps/web/next.config.ts` for production
builds and the production server. It requires `APP_ENV` to be `staging` or
`production` (default `production`), `WEB_ORIGIN`, `STAFF_ORIGIN` and
`API_BASE_URL` to be bare HTTPS origins that are not localhost,
`SECURE_COOKIES=true`, `ADMIN_MFA_REQUIRED=true`, and the flags
`ENABLE_FREE_UP_SPACE`, `DISPOSABLE_CLEANUP_CONTEXT`, `ALLOW_ADMIN_BOOTSTRAP`,
`DEBUG_ENDPOINTS_ENABLED`, `MOCK_BILLING_ENABLED`, `ALLOW_LIVE_STORAGE_TESTS`,
`DEV_PHOTOKIT_ENABLED` to be unset or `false`.

### 6.3 Railway wrapper (`infrastructure/railway/start.mjs`)

Adds staging-only checks on top of the API checks (see section 4.3). The
wrapper is staging only: it throws "Staging only" for any other environment.

### 6.4 Database and migrations

Release migrations (`scripts/release-migrate.mjs`) only run with
`--apply`, `NODE_ENV=production`, `APP_ENV=staging`, a database name equal to
`BETA_DATABASE_NAME`, `sslmode=verify-full`, a CA file, and a login role equal
to `BETA_MIGRATION_ROLE`. See [data-model.md](data-model.md).

---

## 7. Key invariants

These come from `AGENTS.md` and are enforced in code:

1. `UPLOADED` is not `PROTECTED`. `UPLOADED` only records the client's claim
   that it finished sending (`CLIENT_RECEIPT_CLAIM` audit event). An asset
   becomes `PROTECTED` only inside `UploadService.completeInternal`
   (`apps/api/src/uploads/upload.service.ts`) after the server confirmed
   bucket versioning is on, the object's version id is real, the stored size
   equals the expected size, and the streamed SHA-256 equals the expected
   checksum. The database enforces the same rule: `assets` has
   `CHECK((status='PROTECTED') = (protected_at IS NOT NULL))` and
   `CHECK(status<>'PROTECTED' OR (storage_version_id IS NOT NULL AND verified_size_bytes=expected_size_bytes))`
   (migration 003).
2. Verification is leased (16 minutes) and fenced, so concurrent completes or
   worker retries cannot double-count quota.
3. Quota is enforced server-side. Uploads reserve bytes before a URL is signed;
   `reserved_bytes` move to `protected_bytes` only on verification; expired or
   cancelled uploads release the reservation (`development_entitlements`, which
   despite its name is the live usage ledger).
4. A downgrade or failed payment never deletes data. Over-quota accounts keep
   their protected media; new reservations are blocked
   (`EntitlementService.lock`, `lifecycle_refresh_state` in migration 015
   "never create deletion work").
5. The server never deletes originals on the device. "Free up space" is off in
   all hosted environments and only produces proofs; the device does the
   deletion after its own user confirmation.
6. Storage objects are private and versioned; signed URLs are short-lived and
   scoped to one key (and for downloads, one version).
7. Account deletion is explicit, re-authenticated, has a cooling-off period
   (default 7 days, at least 1 day in production), is blocked by legal or
   security holds, and is recorded in append-only tables and an encrypted
   ledger with tombstones that prevent resurrection after a database restore.
8. Production and development are separated by configuration checks (section
   6) and by the `storage_binding` on every asset.

---

## Known gaps before launch

Each item is something observed in the code or repository that is missing,
stubbed, staging-only, or unvalidated.

- No production deployment path for API and worker. `infrastructure/railway/start.mjs`
  `check()` throws "Staging only" unless `APP_ENV=staging`, and requires the
  bucket to differ from `acloud-prod-media`. A production start wrapper and
  production environment template do not exist (`infrastructure/railway/`).
- No public self-registration in any hosted environment. `register()` in
  `apps/api/src/auth/auth.service.ts` throws "Customer onboarding awaits private
  beta approval" whenever `NODE_ENV=production`, and
  `CUSTOMER_REGISTRATION_ENABLED` is forced off by
  `apps/api/src/hardening/config.ts`. Beta mode (the only signup path through
  invites) is refused outside staging (`apps/api/src/beta/config.ts`: "Beta must
  use isolated staging"). A public production onboarding flow has not been
  built.
- Scheduled jobs are off by default. All `durable_schedules` rows are inserted
  with `enabled=false` (`apps/api/migrations/010_production_hardening.sql`,
  `015_data_lifecycle.sql`), and `scripts/run-durable-worker.mjs` says "No
  schedules enabled automatically". There is no migration, script or runbook
  step in code that enables them.
- Worker throughput is very low: `scripts/supervise-worker.mjs` runs one job
  (`--max 1`) per child process, boots a full Nest context each time, and waits
  15 s between runs, so roughly 4 jobs per minute. Email, deletion and export
  latency depend on this.
- External alert delivery is stubbed on `main`: `AlertSink` is bound to
  `PendingAlertSink`, which always throws "External alert integration pending"
  (`apps/api/src/hardening/observability.ts`, `operations.ts`). PR #2 (pending
  merge) adds `ResendAlertSink` selected by `ALERT_EMAIL_TO`.
- Client and server error reporting is stubbed: `ErrorSink` is bound to
  `PendingErrorSink` ("Error vendor pending") in `apps/api/src/beta/module.ts`
  and `apps/api/src/beta/errors.ts`, so `beta_error_outbox` is never delivered.
- Audit forwarding has no off-host destination. Without `AUDIT_ARCHIVE_DIR` the
  sink is `PendingAuditSink` (always fails); with it, records go to encrypted
  files on the Railway `/data` volume (`apps/api/src/beta/archive.ts` says
  "independent storage/IAM/object-lock acceptance is separate").
  `infrastructure/railway/README.md` notes the API and worker volumes are
  separate and "do not establish a shared, independently backed-up deletion
  ledger".
- Client IP is not trusted on `main` (`set('trust proxy',false)` in
  `apps/api/src/main.ts`), so per-IP rate limits behind Railway's proxy apply
  to all users together. Fix pending in PR #2 (`TRUST_PROXY`,
  `CLIENT_IP_FORWARD_SECRET`).
- Database pool is hard-coded to 5 connections per process on `main`
  (`apps/api/src/database.service.ts`); PR #2 (pending merge) makes it
  configurable.
- `AuthRateLimit` and `AdminRateLimit` are in-process memory maps
  (`apps/api/src/auth/rate-limit.ts`, `apps/api/src/admin/guard.ts`); they are
  per instance and reset on restart.
- Account deletion and retention are disabled until a reviewed retention policy
  exists: `ACCOUNT_DELETION_ENABLED` requires `PRIVACY_RETENTION_APPROVED=true`
  (`apps/api/src/hardening/config.ts`); all `retention_policies` rows are
  `legal_approval='PENDING'` and `enabled=false`
  (`apps/api/migrations/015_data_lifecycle.sql`); the Railway README says "Keep
  deletion disabled until recovery and replay are designed and verified".
- "Free up space" cannot run in any hosted environment (`cleanupEnabled()` in
  `apps/api/src/local-storage/service.ts` requires non-production), and
  `BetaPolicy.startup()` refuses `BETA_ALLOW_FREE_UP_SPACE` ("Destructive beta
  feature needs separate enablement approval").
- Restore of complex Photos assets (Live Photo, RAW, edits) is gated by
  `COMPLEX_PHOTOS_RESTORE_ENABLED` and "Complex device acceptance pending"
  (`apps/api/src/restore/service.ts`); the `restore` beta switch is inserted
  blocked (`apps/api/migrations/013_restore.sql`).
- Single-request uploads are capped at 5 MiB (`UPLOAD_MAX_BYTES` maximum in
  `apps/api/src/uploads/input.ts`); everything larger must use multipart, which
  is capped at 10 GiB, default 1 GiB (`MULTIPART_MAX_BYTES`).
- Upload verification downloads the whole object through the API to hash it
  (`verifyObject` in `apps/api/src/uploads/storage.ts`, 15-minute timeout),
  which costs B2 egress and API bandwidth for every upload; capacity under real
  load is unmeasured.
- Physical iPhone PhotoKit upload integration remains UNVALIDATED (AGENTS.md).
  The iOS app cannot be built or tested in Linux CI.
- Staging hostnames and DNS are not confirmed: `infrastructure/railway/README.md`
  says "Proposed useacloud.com staging hostnames still require DNS and origin
  configuration", and "These checks do not establish Railway-hosted acceptance".
- Staff MFA enrolment is out-of-band only (comment in
  `apps/api/src/hardening/staff-mfa.ts`: "Enrollment is controlled
  out-of-band; no unverified browser key registration"); there is no in-product
  enrolment or recovery flow for lost authenticators.
- Database backups exist only for staging (`infrastructure/backup/README.md`,
  `.github/workflows/staging-backups.yml`); the README status says setup "must
  be completed before calling scheduling active". There is no production
  backup job.
- `README.md` and `docs/ARCHITECTURE.md` are stale (they predate Paystack, B2
  and the worker) and should be replaced or pointed at this guide.
