# Configuration reference

This is the complete reference for every environment variable the Acloud code
reads, plus the iOS build settings that hold configuration. Every entry was
found by searching `process.env` and the validation helpers in `apps/api/src`,
`apps/web`, `scripts`, `infrastructure` and `.github`, and by reading these
template files:

- `.env.example` (local development)
- `infrastructure/railway/environment.example` (Railway staging API and worker)
- `infrastructure/vercel/staging.env.example` (Vercel staging website)

Variables added by the open pull request #2 are marked **(added by PR #2,
pending merge)**. They have no effect on `main` until that PR merges.

Never put real values in this file, in Git, or in chat. Set secrets only as
protected variables in Railway, Vercel or GitHub environments.

## Contents

- [How configuration is validated](#how-configuration-is-validated)
- [Conventions used in the tables](#conventions-used-in-the-tables)
- [Runtime and environment identity](#runtime-and-environment-identity)
- [Database](#database)
- [Origins, transport and cookies](#origins-transport-and-cookies)
- [Object storage (MinIO and Backblaze B2)](#object-storage-minio-and-backblaze-b2)
- [Upload, download and quota limits](#upload-download-and-quota-limits)
- [Rate limiting and resource limits](#rate-limiting-and-resource-limits)
- [Staff console and MFA](#staff-console-and-mfa)
- [Email](#email)
- [Alerts and audit](#alerts-and-audit)
- [Billing (Paystack)](#billing-paystack)
- [Private beta](#private-beta)
- [Owner-only test profiles](#owner-only-test-profiles)
- [Restore, thumbnails and media manifests](#restore-thumbnails-and-media-manifests)
- [Data lifecycle, deletion and privacy export](#data-lifecycle-deletion-and-privacy-export)
- [Destructive device cleanup](#destructive-device-cleanup)
- [Forbidden-in-production flags](#forbidden-in-production-flags)
- [Railway wrapper variables](#railway-wrapper-variables)
- [Website-only variables](#website-only-variables)
- [Local development and tooling](#local-development-and-tooling)
- [Staging database backup job](#staging-database-backup-job)
- [iOS release and preflight](#ios-release-and-preflight)
- [Variables in templates that no code reads](#variables-in-templates-that-no-code-reads)
- [iOS build settings](#ios-build-settings)
- [Minimum staging variable sets](#minimum-staging-variable-sets)
- [Known gaps before launch](#known-gaps-before-launch)

## How configuration is validated

Configuration is checked at process start. A failure stops the process. To
avoid leaking secrets, the message is suppressed, and the API logs only the
code `API_STARTUP_FAILED`.

| Validator | File | Runs in | What it enforces |
| --- | --- | --- | --- |
| `validateConfiguration()` | `apps/api/src/hardening/config.ts` | API (`apps/api/src/main.ts`), worker (`scripts/run-durable-worker.mjs`), Railway wrapper (`infrastructure/railway/start.mjs`) | Always runs `betaConfiguration`, `ownerPaymentTestConfiguration` and `ownerReadOnlyConfiguration`. In `staging` or `production` mode it also checks the production rules listed under each variable below. |
| `lifecyclePolicy()` | `apps/api/src/lifecycle/policy.ts` | API, worker, Railway wrapper | Lifecycle booleans and numbers, encryption key formats, and the deletion ledger requirement |
| `storageConfig()` | `apps/api/src/uploads/storage-config.ts` | API and worker (storage provider), and inside `validateConfiguration` | Provider, environment, endpoint, bucket and credentials |
| `betaConfiguration()` | `apps/api/src/beta/config.ts` | Inside `validateConfiguration`, plus beta policy at startup | Beta booleans and caps, and isolation rules when beta is enabled |
| `paymentConfiguration()` | `apps/api/src/billing/configuration.ts` | Billing at request time | Whether checkout is enabled. It does not throw; it reports "unavailable". |
| `validateWebConfiguration()` | `apps/web/lib/production-config.ts`, called from `apps/web/next.config.ts` | Web `next build` and `next start` | HTTPS origins, secure flags, forbidden flags |
| `check()` and `prepare()` | `infrastructure/railway/start.mjs` | Railway API, worker and migrate roles | Staging-only guard, Supabase host, bucket binding, closed feature flags, CA certificate, `/data` volume |
| `limitSetting()` | `apps/api/src/hardening/config.ts` | When the limit is used | Integer between 1 and the given maximum |

**Mode.** `APP_ENV` (or, if unset, `NODE_ENV`, or else `development`) must be
one of `development`, `test`, `staging` or `production`. If
`NODE_ENV=production`, the mode must be `staging` or `production`, and a
`staging` or `production` mode requires `NODE_ENV=production`. Throughout this
document, "production mode" means `APP_ENV` is `staging` or `production`.
Staging is validated exactly like production.

**Secret strength rule.** For variables marked "strong secret", production mode
calls `required()`: the value must be present, at least 16 characters, and must
not contain `placeholder`, `change_me`, `example`, `local_dev` or `test_secret`
(case-insensitive).

**Booleans.** Many parsers accept only the exact strings `true` and `false`.
Anything else (`1`, `yes`, `TRUE`) either throws or counts as false, depending
on the parser. Always use lower-case `true` and `false`.

## Conventions used in the tables

- **Read by.** `API` is the NestJS server, `Worker` is the durable worker
  (the same code, started by `scripts/run-durable-worker.mjs`), `Web` is the
  Next.js server, `Wrapper` is `infrastructure/railway/start.mjs`, and
  `Scripts` names a file in `scripts/`.
- **Required.** `Dev` is local development, `Stg/Prod` is production mode.
  "Railway" means the Railway wrapper requires it.
- **Secret.** "Yes" means store it only as a protected secret. "No" means it is
  configuration, but still do not publish internal hostnames unnecessarily.

## Runtime and environment identity

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | API, Worker, Web, Wrapper, Scripts | Stg/Prod: `production` | `development` (API logic) | See Mode above. The Railway runtime image sets `ENV NODE_ENV=production` (`infrastructure/railway/Dockerfile`). Many features switch on `NODE_ENV==='production'`, for example the durable email queue, Postgres rate limiting, `__Host-` cookie names and HSTS. | No |
| `APP_ENV` | API, Worker, Web, Wrapper, Scripts | Stg/Prod: `staging` or `production`. Railway: `staging`. Web: `staging` or `production` (defaults to `production` in the web validator). | falls back to `NODE_ENV` | Must be a known mode. The Railway wrapper and `release-migrate.mjs` accept only `staging`. | No |
| `API_PORT` | API (`main.ts`), Compose | No | `3001` | Integer 1-65535. On Railway the wrapper sets it from `PORT`. | No |
| `PORT` | Wrapper | Railway API role | (Railway assigns it) | Integer 1-65535. Copied into `API_PORT`. | No |

## Database

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `DATABASE_URL` | API, Worker, Wrapper, `scripts/migrate.mjs`, `release-migrate.mjs`, `beta-acceptance.mjs`, `staff-authenticator.mjs`, `list-abandoned-uploads.mjs`, `validate-auth-live.mjs` | Always | none (`DatabaseService` throws) | Stg/Prod: strong secret; the URL must contain a password and `sslmode=verify-full`. Railway: the host must end with `.supabase.co` or `.supabase.com`, and the database name must equal `BETA_DATABASE_NAME`. Migrate role: the user name must equal `BETA_MIGRATION_ROLE`. The connection's `options` query parameter is part of the beta resource hash (`resourceHash` in `apps/api/src/beta/config.ts`). It is presumably used to set `search_path` to the `backup_beta` schema (unverified for hosted staging; the tests use `options=-c search_path=...`). | **Yes** |
| `DATABASE_CA_FILE` | API, Worker, `migrate.mjs`, `release-migrate.mjs`, `beta-acceptance.mjs`, `staff-authenticator.mjs` | Stg/Prod | none | Path to a PEM CA. When set, `sslmode` is removed from the URL and the connection uses `rejectUnauthorized: true` with this CA. On Railway the wrapper writes it to `/tmp/backup-railway-config/database-ca.pem` (mode 0600) and sets this variable itself. | No (public certificate) |
| `DATABASE_CA_PEM` | Wrapper | Railway (this or the next one) | none | Must contain `-----BEGIN CERTIFICATE-----` and parse as X.509. Deleted from the environment after it is written to a file. | No |
| `DATABASE_CA_PEM_BASE64` | Wrapper | Railway (alternative) | none | Base64 of the PEM. Same checks. | No |
| `DATABASE_POOL_MAX` **(added by PR #2, pending merge)** | API, Worker | No | `10` (on `main` the pool size is hard-coded to 5) | Integer 1-50. Keep (number of API and worker processes) x (pool size) below the Supabase pooler connection limit. PR #2 also sets `idle_in_transaction_session_timeout` to 60 s on the pool. | No |
| `BETA_DATABASE_NAME` | API (beta config), Wrapper, `release-migrate.mjs` | Railway; Stg when beta is enabled | none | Must equal the database name in `DATABASE_URL`. | No |
| `BETA_MIGRATION_ROLE` | Wrapper (migrate role), `release-migrate.mjs` | Railway migrate job | none | Must equal the decoded user name in `DATABASE_URL`. Never set it on the API or worker services. | No |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Docker Compose `db` service, CI | Dev | `backup_dev` / `local_dev_only_change_me` / `backup_dev` | Compose refuses to start without them. Local only. | Local only |

Fixed pool settings (`apps/api/src/database.service.ts`): connection timeout
2 s, query and statement timeout 2 s, idle timeout 10 s.

## Origins, transport and cookies

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `WEB_ORIGIN` | API (CORS, email links, Paystack callback, beta notice URLs), Web (same-origin checks, download navigation), `validate-auth-live.mjs` | Stg/Prod (API and Web) | Web falls back to `http://localhost:3000` | Must be an HTTPS origin with no credentials, path, query or fragment, and not `localhost` or `*.invalid`. API CORS allows only this origin, with `credentials: false`. The Paystack `callback_url` is `<WEB_ORIGIN>/billing/success`. | No |
| `STAFF_ORIGIN` | API (staff passkey verification), Web (staff route same-origin check) | Stg/Prod (API and Web) | none | Same HTTPS origin rules. Its host name must equal `STAFF_RP_ID`. | No |
| `STAFF_RP_ID` | API (`apps/api/src/hardening/staff-mfa.ts`) | Stg/Prod | none | Must equal the host name of `STAFF_ORIGIN` (WebAuthn relying party ID). | No |
| `API_PUBLIC_ORIGIN` | API (validation, beta deployment fingerprint, owner-test binding) | Stg/Prod | none | HTTPS origin rules. | No |
| `API_BASE_URL` | Web (every server-side proxy route, `/status`), `validate-auth-live.mjs`, `validate-upload-live.mjs` | Web Stg/Prod | `http://127.0.0.1:3001` | Web production: HTTPS, root path, no credentials, not `localhost`. Server-only. **Never** prefix it with `NEXT_PUBLIC_`. | No |
| `CORS_ORIGINS` | API validation | Stg/Prod | none | Must exactly equal the normalised `WEB_ORIGIN`. It is only validated; CORS itself uses `WEB_ORIGIN`. | No |
| `TRUST_PROXY` | API | Stg/Prod | `false` | On `main`, must be exactly `false` in production mode, and Express `trust proxy` is hard-coded off. **PR #2 (pending merge):** must be set; accepts `false` or a hop count `1`, `2` or `3`; `true` is refused. Express uses the value. Recommended for Railway after PR #2: `1`, once you have confirmed Railway's edge is a single hop. | No |
| `CLIENT_IP_FORWARD_SECRET` **(added by PR #2, pending merge)** | API, Web | Optional. Needed for per-customer IP rate limits. | unset (forwarding off) | At least 32 characters and none of the placeholder words. The same value goes on Railway (API and worker) and Vercel. The web app sends `X-Acloud-Client-IP: <ip>;<unix seconds>;<HMAC-SHA256 hex>` only to the API origin. The API accepts it only with a valid signature and at most 60 s of clock skew; otherwise it uses the socket address. | **Yes** |
| `SECURE_COOKIES` | API validation, Web validation | Stg/Prod: `true` | `false` locally | Must be `true` in production mode. Cookie security also follows `NODE_ENV` (`apps/web/lib/auth-proxy.ts`). | No |
| `SENSITIVE_LOGGING` | API validation | No | unset | Must not be `true` in production mode. No code path enables extra logging with it. | No |
| `WEB_BASE_URL` | API development mailer, `validate-auth-live.mjs`, Compose | Dev | `http://localhost:3000` | Origin used in development email links only. | No |
| `DEV_WEB_ORIGINS` | Web (`apps/web/lib/auth-proxy.ts`) | No | empty | Comma-separated extra origins accepted for mutations, only when `NODE_ENV=development`. Use it to test from a LAN device. | No |
| `INTERNAL_WEB_ORIGIN` | Web (staff proxy route) | No | falls back to `WEB_ORIGIN` | Used for the staff same-origin check only when `STAFF_ORIGIN` is unset. | No |

## Object storage (MinIO and Backblaze B2)

The provider is chosen by `STORAGE_PROVIDER` (`apps/api/src/uploads/storage-config.ts`).
With `NODE_ENV=production` the provider must be `backblaze_b2`, and
`STORAGE_ENVIRONMENT` must equal `staging` when `APP_ENV=staging`, otherwise
`production`. Outside production, `STORAGE_ENVIRONMENT` must not be `staging`
or `production`.

The storage binding hash (`storageBinding`) covers provider, environment,
endpoint and bucket, but **not** credentials. You can therefore rotate keys
without invalidating existing assets, but changing the bucket or endpoint makes
existing assets unreadable (`assertBinding`).

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `STORAGE_PROVIDER` | API, Worker, Wrapper | Stg/Prod: `backblaze_b2` | `minio` (non-production) | `minio` or `backblaze_b2` | No |
| `STORAGE_ENVIRONMENT` | API, Worker, Wrapper | Stg/Prod: equal to the mode | `NODE_ENV` | `development`, `test`, `staging` or `production` | No |
| `B2_S3_ENDPOINT` | API, Worker | B2 | none | Must be exactly `https://s3.<B2_REGION>.backblazeb2.com`, with no port, path or credentials. Also used in the owner-test binding. | No |
| `B2_REGION` | API, Worker | B2 | none | Lower-case letters, digits and hyphens. Must match the endpoint. | No |
| `B2_BUCKET_NAME` | API, Worker, Wrapper | B2 | none | 3-63 characters `[-a-zA-Z0-9.]`. Railway: must equal `BETA_EXPECTED_BUCKET` and must not be `acloud-prod-media`. | No |
| `B2_KEY_ID` | API, Worker | B2 | none | Stg/Prod: strong secret. | **Yes** |
| `B2_APPLICATION_KEY` | API, Worker | B2 | none | Stg/Prod: strong secret. | **Yes** |
| `BETA_EXPECTED_BUCKET` | API (beta, owner-test), Wrapper | Railway | none | Must equal `B2_BUCKET_NAME`. A deliberate second statement of the bucket to prevent pointing staging at the wrong one. | No |
| `S3_ENDPOINT` | API (MinIO), `setup-storage-env.mjs`, `validate-upload-live.mjs`, Compose | Dev | none | Host must be `localhost`, `127.0.0.1` or `storage`. | No |
| `S3_PUBLIC_ENDPOINT` | API (MinIO) | No | `S3_ENDPOINT` | Endpoint used for presigned URLs. Local hosts, or `*.local` outside production. | No |
| `S3_REGION` | API (MinIO) | No | `us-east-1` | | No |
| `S3_BUCKET` | API (MinIO), storage init | Dev | `backup-dev-objects` | Bucket name rules as above. | No |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | API (MinIO), storage init, `validate-upload-live.mjs` | Dev | generated by `storage:configure` | Local application user | Local secret |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` | Compose `storage` and `storage-init`, `setup-storage-env.mjs`, `validate-upload-live.mjs` | Dev | generated | MinIO admin. Never used by the API. | Local secret |
| `ALLOW_LIVE_STORAGE_TESTS` | API storage config | No | `false` | Must be `false` (or unset) in Stg/Prod. With B2 outside staging or production it must be `true`, together with `STORAGE_ENVIRONMENT=test` and `EXPECTED_TEST_BUCKET` equal to `B2_BUCKET_NAME`. | No |
| `EXPECTED_TEST_BUCKET` | API storage config | Live B2 tests only | none | Must equal `B2_BUCKET_NAME`. | No |
| `PREVIEW_STORAGE_ORIGIN` | Web (media preview and original download routes) | Stg/Prod web, if the bucket is not in the default region | `https://s3.eu-central-003.backblazeb2.com` | Origin that signed storage URLs from the API must match before the web follows or redirects to them (`apps/web/lib/media-download.ts`). Must match `B2_S3_ENDPOINT`. Not in `staging.env.example`. | No |

## Upload, download and quota limits

All are parsed by `setting()` in `apps/api/src/uploads/input.ts` (a positive
safe integer no greater than the maximum) or by `cap()` in
`apps/api/src/beta/config.ts`.

| Variable | Read by | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `UPLOAD_MAX_BYTES` | API | 5,242,880 (5 MiB) | 1 to 5 MiB | Largest single-PUT upload |
| `MULTIPART_MAX_BYTES` | API | 1 GiB | up to 10 GiB | Largest multipart upload |
| `MULTIPART_PART_BYTES` | API | 8 MiB | 5 MiB to 64 MiB | Part size |
| `MULTIPART_SESSION_SECONDS` | API | 604,800 (7 days) | up to 7 days | Lifetime of a multipart session |
| `UPLOAD_TTL_SECONDS` | API | 300 | up to 300 | Lifetime of a presigned PUT (`AGENTS.md` rule 7) |
| `DOWNLOAD_TTL_SECONDS` | API | 60 | up to 60 | Lifetime of a presigned GET |
| `FREE_DEV_QUOTA_BYTES` | API | 20,971,520 (20 MiB) | any positive safe integer | Default development entitlement |
| `MAX_USER_STORAGE_BYTES` | API (beta) | 5,000,000,000 | up to 1 TB | Per-user beta storage cap |
| `MAX_ACTIVE_DEVICES` | API (beta) | 3 | 1-20 | Device cap while beta is enabled |
| `MAX_CONCURRENT_UPLOADS` | API (beta) | 3 | 1-100 | |
| `MAX_SINGLE_FILE_SIZE` | API (beta) | 1,073,741,824 | up to 10 GiB | |
| `MAX_DAILY_UPLOAD_BYTES` | API (beta) | 5,000,000,000 | up to 1 TB | |
| `MEDIA_MANIFEST_MAX_RESOURCES` | API (`apps/api/src/media-manifests/input.ts`) | 16 | 1-16 | Resources per media manifest (for example Live Photo pairs or RAW+JPEG) |

None of these are secret. Quotas are enforced server-side (`AGENTS.md` rule 8).

## Rate limiting and resource limits

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `RATE_LIMIT_BACKEND` | API, Worker | Stg/Prod: `postgres` | in-memory if not `postgres` | `apps/api/src/hardening/module.ts` throws in production unless it is `postgres`. | No |
| `RATE_LIMIT_KEY_SECRET` | API, Worker | Stg/Prod (strong secret) | a random value per process | HMAC key for rate-limit bucket keys. Rotating it simply resets the buckets. | **Yes** |
| `RATE_LIMIT_MAX_KEYS` | API | No | 100,000 | 1 to 1,000,000. Cap on rows in `distributed_limits`. | No |
| `AUTH_IP_LIMIT` | API (`ProductionRateGuard`) | No | 30 per 10 min in production, 5000 otherwise | 1-100,000. Not in any template. | No |
| `MUTATION_IP_LIMIT` | API | No | 120 per min in production | 1-100,000. Not in any template. | No |
| `READ_IP_LIMIT` | API | No | 600 per min in production | 1-100,000. Not in any template. | No |
| `MAX_ACTIVE_SESSIONS` | API (auth) | No | 10 | 1-1000 | No |
| `MAX_ACCOUNT_DEVICES` | API (auth, when beta is off) | No | 20 | 1-1000 | No |
| `MAX_DEVICE_ACCOUNTS` | API (auth) | No | 5 | 1-100 | No |
| `MAX_PENDING_UPLOADS` | API (uploads) | No | 1000 | 1-10,000 | No |
| `MAX_PARALLEL_MULTIPART` | API (uploads) | No | 10 | 1-100 | No |

Per-account (15 per 10 min) and per-session limits are hard-coded in
`apps/api/src/hardening/limiter.ts`.

Important: on `main` the API sees the web server's address, not the customer's,
because Express `trust proxy` is off and the web calls the API server-to-server.
Every customer therefore shares one per-IP bucket. PR #2 fixes this with
`TRUST_PROXY` and `CLIENT_IP_FORWARD_SECRET`.

## Staff console and MFA

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `INTERNAL_ADMIN_ENABLED` | API (`apps/api/src/admin/policy.ts`) | Optional | `false` | Staff endpoints work only if `true` **and** either `NODE_ENV` is `development` or `test`, or `NODE_ENV=production` with `ADMIN_MFA_REQUIRED=true`. | No |
| `ADMIN_MFA_REQUIRED` | API, Web validation | Stg/Prod: `true` | `false` | Must be `true` in production mode (API and web). | No |
| `MFA_ENCRYPTION_KEY` | API, Worker | Stg/Prod | none | Exactly 64 lower-case hex characters (32 bytes) and a strong secret. Encrypts staff MFA material (`staff-mfa.ts`) **and** queued email payloads (`apps/api/src/hardening/email.ts`), and is the non-production fallback for `PRIVACY_EXPORT_KEY`. The API and worker must share it. See the rotation warning in the operations runbook. | **Yes** |
| `ALLOW_ADMIN_BOOTSTRAP` | API and Web validation | Stg/Prod: unset or `false` | unset | Forbidden flag. No code implements bootstrap. | No |
| `STAFF_OWNER_READ_ONLY_ENABLED` | API (`apps/api/src/admin/owner-read-only.ts`) | No | `false` | If `true`: requires `NODE_ENV=production`, `APP_ENV=staging`, `BETA_ENABLED=false`, `INTERNAL_ADMIN_ENABLED=true` and `ADMIN_MFA_REQUIRED=true`. | No |
| `STAFF_OWNER_READ_ONLY_ADMIN_ID` | API | If the above is on | none | UUID of the one staff account allowed read-only access | No |
| `STAFF_OWNER_READ_ONLY_EXPIRES_AT` | API | If the above is on | none | ISO-8601 UTC (`...Z`), at most 30 days ahead. Once expired, access is denied without crashing the API. | No |

## Email

Account email in production goes through an encrypted durable queue
(`DurableEmailQueue`) and is delivered by the **worker** (`EMAIL` job). In
development the API sends directly to Mailpit.

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `EMAIL_PROVIDER` | API, Worker | Stg/Prod: `resend` or `smtp` | `local` behaviour | Production mode refuses any other value. | No |
| `RESEND_API_KEY` | API, Worker (`ResendAccountMailer`); PR #2 alert sink | Stg/Prod if `resend` | none | Strong secret matching `^re_[A-Za-z0-9_-]+$`. | **Yes** |
| `SMTP_FROM` | API, Worker | Stg/Prod | none | Required with either provider. No CR or LF. The sender address (Resend uses `Account Service <SMTP_FROM>`). | No |
| `SMTP_HOST` | API, Worker | Stg/Prod if `smtp` | none | | No |
| `SMTP_PORT` | API, Worker | No | `465` | Only 465 (implicit TLS) or 587 (STARTTLS required). | No |
| `SMTP_USER` | API, Worker | If `smtp` | none | No CR or LF | No |
| `SMTP_PASSWORD` | API, Worker | If `smtp` | none | Strong secret | **Yes** |
| `SMTP_TLS` | API, Worker | If `smtp`: `true` | `false` | Must be `true` for SMTP. Certificates are always verified. | No |
| `DEV_MAIL_ENABLED` | API dev mailer, Compose | Dev | `true` in `.env.example` | Forbidden flag in production mode | No |
| `DEV_SMTP_HOST` | API dev mailer, Compose | Dev | `127.0.0.1` | Must be `127.0.0.1`, `localhost` or `mail` | No |

Note: `infrastructure/railway/environment.example` sets `EMAIL_PROVIDER=smtp`,
while PR #2 states that staging already uses `resend` for account mail. Both
are supported. Confirm which is configured in Railway.

## Alerts and audit

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `ALERT_EMAIL_TO` **(added by PR #2, pending merge)** | API, Worker (`alertSinkFromEnvironment`) | No, but needed for alert delivery | unset: alerts are stored in `alert_events` and never delivered | Must be a valid email address. Requires `EMAIL_PROVIDER=resend` and uses `RESEND_API_KEY` and `SMTP_FROM`. Only the last 24 hours of pending alerts are flushed. | No |
| `AUDIT_ARCHIVE_DIR` | API, Worker (`apps/api/src/hardening/operations.ts`) | Effectively required on Railway (the wrapper sets `/data/audit`) | unset: the audit sink stays "pending" | Absolute path, not `/`. The directory and month sub-directories must have no group or other permissions. | No |
| `AUDIT_ARCHIVE_KEY` | API, Worker (`apps/api/src/beta/archive.ts`) | **Required whenever `AUDIT_ARCHIVE_DIR` is set**, which includes every Railway API and worker | none | 64 lower-case hex. Without it, `EncryptedAuditExport` throws during module start-up. | **Yes** |

## Billing (Paystack)

Payment status always comes from verified server-side events (`AGENTS.md`
rules 9-11). The webhook signature is checked with HMAC-SHA512 using
`PAYSTACK_SECRET_KEY` (`apps/api/src/billing/provider.ts`). There is no
separate webhook secret.

| Variable | Read by | Required | Default | Validation | Secret |
| --- | --- | --- | --- | --- | --- |
| `BILLING_ENABLED` | API, Worker, Wrapper | No | `false` | Checkout is enabled only if `true` and the key matches the environment. The Railway wrapper requires `false` unless the owner payment test profile is valid. | No |
| `PAYSTACK_SECRET_KEY` | API, Worker | If billing is enabled | none | Strong secret. `staging`/TEST: `sk_test_...`. `production`/LIVE: `sk_live_...`. | **Yes** |
| `PAYSTACK_ENVIRONMENT` | API | If billing is enabled | derived | Must be `TEST` for staging and `LIVE` for production. `paymentConfiguration()` derives LIVE only for `NODE_ENV=production` with `APP_ENV` other than `staging`. | No |
| `STORAGE_ESTIMATE_USD_PER_TB_MONTH` | API (`apps/api/src/billing/storage-cost.ts`) | No | `6.95` | Over 0 and at most 1000. Planning estimate only. | No |
| `UNPAID_STORAGE_BUDGET_USD_MONTH` | API | No | `50` | Over 0 and at most 1,000,000. Triggers the `UNPAID_STORAGE_BUDGET` alert. It never authorises deletion. | No |
| `MOCK_BILLING_ENABLED` | API and Web validation | Stg/Prod: unset or `false` | unset | Forbidden flag. No mock billing code exists. | No |

Additional gating in `paymentConfiguration()`: on staging (`NODE_ENV=production`,
`APP_ENV=staging`), checkout also requires `BETA_ENABLED=true` and
`BETA_ALLOW_PAYMENTS=true`, unless the owner payment test is active. It also
stays closed while `OWNER_DEVICE_TEST_ENABLED=true` without an active payment
test.

## Private beta

Parsed by `betaConfiguration()` in `apps/api/src/beta/config.ts`. Booleans must
be exactly `true` or `false`.

| Variable | Read by | Default | Validation and effect | Secret |
| --- | --- | --- | --- | --- |
| `BETA_ENABLED` | API, Worker, Wrapper, Web (`app/page.tsx`, `app/register/page.tsx`) | `false` | When `true`: `BETA_INVITE_REQUIRED` must be true; `BETA_ENVIRONMENT_ID` and `BETA_RELEASE_ID` must be UUID v4; with `NODE_ENV=production` the mode must be `staging`, and `BETA_DATABASE_NAME`, `BETA_EXPECTED_BUCKET` and `STORAGE_ENVIRONMENT=staging` must match. At startup the API also checks notice URLs, the deployment fingerprint and all required acceptance gates (`BetaPolicy.startup`). **The Railway wrapper currently refuses `BETA_ENABLED` other than `false`.** | No |
| `BETA_INVITE_REQUIRED` | API | `true` | Must stay `true` when beta is enabled. | No |
| `BETA_ALLOW_REAL_MEDIA` | API, Wrapper | `false` | Requires beta enabled and `BETA_ALLOW_B2=true`. Adds gates `B2`, `NATIVE_CONNECTOR`, `IPHONE`, `DISTRIBUTION`. | No |
| `BETA_ALLOW_PAYMENTS` | API, Wrapper | `false` | Requires a TEST Paystack key. Adds gates `PAYSTACK`, `APPROVED_PRICES`, `BILLING_REVIEW`, `WEBHOOK`, `BILLING_WORKER`, `PAYMENT_SUPPORT`. | No |
| `BETA_ALLOW_FREE_UP_SPACE` | API, Wrapper | `false` | The API refuses to start if this is enabled ("needs separate enablement approval"). | No |
| `BETA_ALLOW_B2` | API, Wrapper | `false` | Requires `STORAGE_PROVIDER=backblaze_b2`. Adds gate `B2`. | No |
| `BETA_ALLOW_SUPPORT_TOOLS` | API, Wrapper | `false` | Requires beta enabled. | No |
| `BETA_ENVIRONMENT_ID`, `BETA_RELEASE_ID` | API | none | UUID v4. They bind acceptance evidence rows (`beta_acceptance`). | No |
| `BETA_MAX_USERS` | API | 25 | 1-1000 | No |
| `BETA_MAX_STORAGE_BYTES` | API | 125,000,000,000 | up to 10 TB | No |
| `BETA_MIN_APP_VERSION` | API | unset | `x.y.z` (each part 1-3 digits). Older apps are refused. | No |
| `BETA_PRIVACY_NOTICE_URL`, `BETA_TERMS_URL` | API | none | Required when beta is enabled in production. HTTPS on the same origin as `WEB_ORIGIN`. | No |
| `BETA_DEPLOYMENT_FINGERPRINT` | API (`main.ts` sends it as the `X-Environment-Fingerprint` header; `BetaPolicy`), iOS build, preflight | none | When beta is enabled in production it must equal `deploymentFingerprint()`: SHA-256 of the app environment, environment and release IDs, API and web origins, resource hash, bucket and storage environment. | No |

Mandatory acceptance gates whenever beta is on (`mandatoryGates`):
`INFRASTRUCTURE`, `HOSTED_API`, `HOSTED_DB`, `EMAIL`, `WORKERS`, `BACKUP`,
`ALERTS`, `AUDIT`, `STAFF_MFA`, `SECURITY_REVIEW`, `LEGAL`.

## Owner-only test profiles

These profiles let the owner exercise staging with one account and one device
for a bounded window, while every broad feature flag stays off. They are not
customer features.

| Variable | Read by | Validation | Secret |
| --- | --- | --- | --- |
| `OWNER_DEVICE_TEST_ENABLED` | API, `prepare-owner-device-test.mjs` | `true` or `false`. If `true`: `NODE_ENV=production`, `APP_ENV=staging`, B2 staging, every beta, registration, billing (unless the payment test is on), cleanup, deletion, retention and restore flag exactly `false`, `NODE_TLS_REJECT_UNAUTHORIZED` not `0`, bucket not `acloud-prod-media` and equal to `BETA_EXPECTED_BUCKET`, HTTPS `API_PUBLIC_ORIGIN` and `B2_S3_ENDPOINT`. | No |
| `OWNER_DEVICE_TEST_ACCOUNT_ID`, `OWNER_DEVICE_TEST_DEVICE_ID` | API | UUIDs of the owner's account and device | No |
| `OWNER_DEVICE_TEST_STARTS_AT`, `OWNER_DEVICE_TEST_EXPIRES_AT` | API | Parsable dates, end after start. At most 24 h (`smoke`) or 31 days (`project`). | No |
| `OWNER_DEVICE_TEST_PROFILE` | API | `smoke` (default: 2 files, 64 MiB) or `project` (100 files, 1 GiB) | No |
| `OWNER_DEVICE_TEST_RESOURCE_HASH` | API | Must equal `ownerTestBinding()`, a hash of the resource hash, `API_PUBLIC_ORIGIN` and `B2_S3_ENDPOINT`. Generate it with `scripts/prepare-owner-device-test.mjs`. | No |
| `OWNER_PAYMENT_TEST_ENABLED` | API, Wrapper (`infrastructure/railway/owner-payment-test.cjs`) | If `true`: also requires `OWNER_DEVICE_TEST_ENABLED=true`, `BILLING_ENABLED=true`, `PAYSTACK_ENVIRONMENT=TEST`, an `sk_test_` key of 12 or more characters, and every other broad flag `false`. Failures report fixed codes `PAYMENT_TEST_*`. | No |
| `OWNER_PAYMENT_TEST_ACCOUNT_ID` | API | Must equal `OWNER_DEVICE_TEST_ACCOUNT_ID` | No |
| `OWNER_PAYMENT_TEST_RESOURCE_HASH` | API | Must equal `OWNER_DEVICE_TEST_RESOURCE_HASH` | No |
| `OWNER_PAYMENT_TEST_STARTS_AT`, `OWNER_PAYMENT_TEST_EXPIRES_AT` | API | At most 24 h, and inside the device-test window | No |
| `NODE_TLS_REJECT_UNAUTHORIZED` | Wrapper, owner tests | Must never be `0`. The Railway wrapper refuses to start if it is. | No |

## Restore, thumbnails and media manifests

| Variable | Read by | Default | Effect | Secret |
| --- | --- | --- | --- | --- |
| `RESTORE_ENABLED` | API (`apps/api/src/restore/service.ts`, `beta/service.ts`) | `false` | Server-authorised restore. The owner-test profiles require `false`. The `restore` kill switch row is inserted blocked by `013_restore.sql`. | No |
| `COMPLEX_PHOTOS_RESTORE_ENABLED` | API | `false` | Restoring Live Photos, RAW and edited assets. Also requires beta admission and fidelity gates. | No |
| `THUMBNAILS_ENABLED` | API (`apps/api/src/restore/thumbnail-access.ts`) | enabled when unset | Must be `true` or `false`. `false` pauses saved thumbnails (HTTP 503) separately from originals. | No |
| `DEVELOPMENT_RESTORE_TEST_ASSET_ID` | API, iOS `HealthClient` reads it from `/restore/status` | unset | A UUID that enables single-asset restore only when `NODE_ENV=development`, not B2, and beta is off. | No |

## Data lifecycle, deletion and privacy export

Parsed by `lifecyclePolicy()` (`apps/api/src/lifecycle/policy.ts`) and checked
in `validateConfiguration()`.

| Variable | Read by | Default | Validation and effect | Secret |
| --- | --- | --- | --- | --- |
| `ACCOUNT_DELETION_ENABLED` | API, Worker, Wrapper | `false` | Customer-facing deletion requests. Production mode requires `PRIVACY_RETENTION_APPROVED=true`. Railway requires `false`. | No |
| `ACCOUNT_DELETION_EXECUTION_ENABLED` | API, Worker, Wrapper | `false` | Actually deleting objects. Requires `LIFECYCLE_LEDGER_DIR` and a 64-hex `LIFECYCLE_LEDGER_KEY`. In production it also requires `PRIVACY_RETENTION_APPROVED=true`. Railway requires `false`. | No |
| `RETENTION_EXECUTION_ENABLED` | API, Worker, Wrapper | `false` | Retention job deletes instead of previewing. Production requires approval. Railway requires `false`. | No |
| `PRIVACY_RETENTION_APPROVED` | API, Worker | `false` | Records that a reviewed retention policy exists. | No |
| `DELETION_COOLDOWN_SECONDS` | API, Worker | 604,800 (7 days) | 0-30 days (at least 1 day when `NODE_ENV=production`). | No |
| `LIFECYCLE_BATCH_SIZE` | API, Worker | 50 | 1-100 | No |
| `LIFECYCLE_RETRY_LIMIT` | API, Worker | 8 | 1-20 | No |
| `LIFECYCLE_LEDGER_DIR` | API, Worker, `run-durable-worker.mjs`, Wrapper | unset; on Railway the wrapper sets `/data/ledger` | Absolute path. If set (or in production mode), API and worker replay deletion tombstones from it at startup. The directory must have no group or other permissions. | No |
| `LIFECYCLE_LEDGER_KEY` | API, Worker | none | 64 hex. **Required at startup whenever the ledger directory is set or the process runs in production mode**, because `replayTombstones()` reads the ledger (`apps/api/src/lifecycle/ledger.ts`). This includes every Railway service. | **Yes** |
| `LIFECYCLE_IDENTITY_HMAC_KEY` | API, Worker | unset | If set, 64 hex. HMAC of the email stored with deletion tombstones. | **Yes** |
| `PRIVACY_EXPORT_KEY` | API, Worker (`apps/api/src/lifecycle/exports.ts`) | falls back to `MFA_ENCRYPTION_KEY` outside production | 64 hex. Required in production for privacy exports. | **Yes** |
| `PRIVACY_EXPORT_BATCH_SIZE` | API, Worker | 250 | 1-500 | No |
| `PRIVACY_EXPORT_RETENTION_HOURS` | API, Worker | 24 | 1-168 | No |

## Destructive device cleanup

"Free up space" deletes originals from the iPhone. It is permanently disabled
in production (`AGENTS.md` rule 3).

| Variable | Read by | Default | Effect |
| --- | --- | --- | --- |
| `ENABLE_FREE_UP_SPACE` | API (`apps/api/src/local-storage/service.ts`), Wrapper, API and Web validation | `false` | Works only when `NODE_ENV` is not `production` **and** `DISPOSABLE_CLEANUP_CONTEXT=true`. Forbidden flag in production. |
| `DISPOSABLE_CLEANUP_CONTEXT` | Same | `false` | Asserts that the device is disposable test hardware. Forbidden in production. |

## Forbidden-in-production flags

In production mode the API refuses to start if any of these is set to anything
other than `false` (it may also be unset): `ENABLE_FREE_UP_SPACE`,
`DISPOSABLE_CLEANUP_CONTEXT`, `DEV_MAIL_ENABLED`, `DEV_PHOTOKIT_ENABLED`,
`B2_LIVE_TEST_ENABLED`, `ALLOW_ADMIN_BOOTSTRAP`, `MOCK_BILLING_ENABLED`,
`DEBUG_ENDPOINTS_ENABLED`, `ALLOW_LIVE_STORAGE_TESTS`,
`CUSTOMER_REGISTRATION_ENABLED`.

The web build and server refuse `ENABLE_FREE_UP_SPACE`,
`DISPOSABLE_CLEANUP_CONTEXT`, `ALLOW_ADMIN_BOOTSTRAP`, `DEBUG_ENDPOINTS_ENABLED`,
`MOCK_BILLING_ENABLED`, `ALLOW_LIVE_STORAGE_TESTS` and `DEV_PHOTOKIT_ENABLED`.

`DEV_PHOTOKIT_ENABLED`, `B2_LIVE_TEST_ENABLED`, `MOCK_BILLING_ENABLED`,
`DEBUG_ENDPOINTS_ENABLED` and `ALLOW_ADMIN_BOOTSTRAP` exist only as forbidden
flags. No code turns on a feature with them.

Note that `CUSTOMER_REGISTRATION_ENABLED` is in this list, so open public
registration cannot be turned on in production mode at all. Customer onboarding
in production also throws in `apps/api/src/auth/auth.service.ts`
("Customer onboarding awaits private beta approval"); with `NODE_ENV=production`,
accounts arrive only through beta invitations.

## Railway wrapper variables

`infrastructure/railway/start.mjs` adds these rules on top of the API rules:

- It requires `NODE_ENV=production`, `APP_ENV=staging`,
  `STORAGE_ENVIRONMENT=staging` and `STORAGE_PROVIDER=backblaze_b2`.
- `B2_BUCKET_NAME` must be set, must equal `BETA_EXPECTED_BUCKET`, and must not
  be `acloud-prod-media`.
- The `DATABASE_URL` host must be Supabase, its database must equal
  `BETA_DATABASE_NAME`, and it must use `sslmode=verify-full`.
- These must be **explicitly** `false` (unset fails): `CUSTOMER_REGISTRATION_ENABLED`,
  `BETA_ENABLED`, `BETA_ALLOW_REAL_MEDIA`, `BETA_ALLOW_PAYMENTS`, `BETA_ALLOW_B2`,
  `BETA_ALLOW_FREE_UP_SPACE`, `BETA_ALLOW_SUPPORT_TOOLS`, `BILLING_ENABLED`
  (except during a valid owner payment test), `ENABLE_FREE_UP_SPACE`,
  `ACCOUNT_DELETION_ENABLED`, `ACCOUNT_DELETION_EXECUTION_ENABLED` and
  `RETENTION_EXECUTION_ENABLED`.
- `NODE_TLS_REJECT_UNAUTHORIZED` must not be `0`.
- It needs `DATABASE_CA_PEM` or `DATABASE_CA_PEM_BASE64`.
- For the `api` and `worker` roles, `RAILWAY_VOLUME_MOUNT_PATH` must be `/data`.
  The wrapper creates `/data/ledger` and `/data/audit` with mode 0700 and
  overrides `LIFECYCLE_LEDGER_DIR` and `AUDIT_ARCHIVE_DIR`.
- For the `migrate` role, the user in `DATABASE_URL` must be `BETA_MIGRATION_ROLE`.

| Variable | Read by | Note |
| --- | --- | --- |
| `RAILWAY_VOLUME_MOUNT_PATH` | Wrapper | Set by Railway when a volume is attached. Must be `/data`. |
| `NODE_IMAGE` | `infrastructure/railway/Dockerfile` (build arg) | Must end in `@sha256:<64 hex>`. The default is a pinned `node:24-bookworm-slim` digest. |

## Website-only variables

The Vercel project needs only non-secret settings, plus the shared client IP
secret once PR #2 merges. Do not give Vercel database, B2, SMTP, MFA, ledger or
Paystack credentials (`infrastructure/vercel/README.md`).

| Variable | Validation in production web build/server |
| --- | --- |
| `APP_ENV` | `staging` or `production` (default `production`) |
| `WEB_ORIGIN`, `STAFF_ORIGIN`, `API_BASE_URL` | Required. HTTPS, root path only, no credentials, query or fragment, not `localhost`. |
| `SECURE_COOKIES`, `ADMIN_MFA_REQUIRED` | Must be `true` |
| `BETA_ENABLED` | Read by `app/page.tsx` and `app/register/page.tsx`. Registration always shows "Invitation required" when `NODE_ENV=production` regardless. |
| `PREVIEW_STORAGE_ORIGIN` | Optional. Defaults to the eu-central-003 B2 endpoint. |
| `INTERNAL_WEB_ORIGIN`, `DEV_WEB_ORIGINS` | See above |
| `CLIENT_IP_FORWARD_SECRET` | **(added by PR #2, pending merge)** Same value as Railway |
| `NEXT_TELEMETRY_DISABLED` | Read by Next.js itself, not by Acloud code. `1` in the staging template. |

`staging.env.example` also lists API-side flags (`CUSTOMER_REGISTRATION_ENABLED`,
`INTERNAL_ADMIN_ENABLED`, `BILLING_ENABLED` and similar). The website code does
not read most of them. They are harmless, but keep them `false` because the
web validator rejects several of them.

## Local development and tooling

| Variable | Read by | Note |
| --- | --- | --- |
| `PATH` | `scripts/security-scan.mjs`, backup tooling (indirectly) | Standard |
| `DOCKER_BIN` | `infrastructure/backup/database.mjs`, `restore.mjs` | Docker CLI path. Default `docker`. |
| `GITHUB_RUN_ID` | `infrastructure/backup/alert-test.mjs` | Included in the test alert |

## Staging database backup job

Set as GitHub environment secrets or variables on the `staging-backups`
environment (`.github/workflows/staging-backups.yml`). Read by
`infrastructure/backup/run.mjs`, which removes them from `process.env` straight
after reading.

| Variable | Kind | Content | Secret |
| --- | --- | --- | --- |
| `BACKUP_SOURCE_JSON` | secret | JSON with `project`, `schema`, `host`, `port`, `database`, `user`, `password`, `ca` (`infrastructure/backup/database.mjs`). The values are pinned in code: schema `backup_beta`, database `postgres`, port 5432, user `backup_beta_backup`, a specific Supabase pooler host and project. | **Yes** |
| `BACKUP_B2_JSON` | secret | JSON with `keyId`, `applicationKey`, `bucketId`, `bucketName`. The key must be scoped to the bucket `acloud-staging-db-backups` with prefix `database/` and the capabilities `listBuckets`, `readBuckets`, `listFiles`, `readFiles` and `writeFiles` (`validateScope` in `policy.mjs`). | **Yes** |
| `BACKUP_ENCRYPTION_KEY` | secret | 64 hex characters. The owner's backup encryption key. Keep an offline copy. | **Yes** |
| `BACKUP_ALERT_RESEND_KEY` | secret | Resend sending key | **Yes** |
| `BACKUP_ALERT_FROM` | variable | Verified sender address | No |
| `BACKUP_ALERT_TO` | hard-coded in the workflow | The owner-approved privacy mailbox | No |
| `BACKUP_FORCE_RESTORE` | workflow input | `true` forces the isolated restore drill | No |
| `BACKUP_MODE` | workflow input | `daily`, `monitor`, `restore` or `alert-test` (passed as an argument) | No |

## iOS release and preflight

Read by `scripts/beta-release-preflight.mjs` (macOS) and substituted into the
Release build by `apps/ios/Configuration/Beta.xcconfig`.

| Variable | Validation |
| --- | --- |
| `BETA_ENVIRONMENT` | Must be `staging` (preflight). The xcconfig sets `staging`. |
| `BETA_DEPLOYMENT_FINGERPRINT` | 64 hex. Must equal the server's fingerprint. |
| `BETA_BUNDLE_IDENTIFIER` | Reverse-DNS with at least three parts, not ending `.dev` |
| `BETA_DEVELOPMENT_TEAM` | 10 upper-case alphanumeric characters (Apple Team ID) |
| `BETA_API_BASE_URL`, `BETA_STORAGE_ORIGIN` | HTTPS, not `localhost`, `127.0.0.1` or `*.invalid`, no credentials, query or fragment |
| `BETA_ARCHIVE_PATH` | Path to the signed `.xcarchive` |

## Variables in templates that no code reads

| Variable | Where it appears | Status |
| --- | --- | --- |
| `PRODUCT_NAME` | `.env.example`, `staging.env.example` | No TypeScript code reads it (the README calls it "website display branding"). In iOS, `PRODUCT_NAME` is an unrelated Xcode build setting. |
| `B2_BUCKET_ID` | `infrastructure/railway/environment.example` | Not read by the API. The backup job takes its own `bucketId` from `BACKUP_B2_JSON`. |

## iOS build settings

The iOS app holds no secrets or storage credentials (`AGENTS.md` rule 6). Its
configuration lives in `apps/ios/project.yml` (XcodeGen) and
`apps/ios/Configuration/`.

| Setting | Debug (`project.yml`) | Release (`Beta.xcconfig` and `Info-Beta.plist`) | Info.plist key |
| --- | --- | --- | --- |
| `API_BASE_URL` | `https://api-staging.useacloud.com` | `$(BETA_API_BASE_URL)` | `APIBaseURL` |
| `STORAGE_ORIGIN` | `https://s3.eu-central-003.backblazeb2.com` | `$(BETA_STORAGE_ORIGIN)` | `StorageOrigin` |
| `PRODUCT_BUNDLE_IDENTIFIER` | `com.example.backupclient.dev` | `$(BETA_BUNDLE_IDENTIFIER)` | `CFBundleIdentifier` |
| `DEVELOPMENT_TEAM` | (automatic signing) | `$(BETA_DEVELOPMENT_TEAM)` | |
| `PRODUCT_DISPLAY_NAME` | `Acloud` | | `CFBundleDisplayName` |
| `BETA_DEPLOYMENT_FINGERPRINT` | | (blank in the xcconfig; supply it at build time) | `BetaDeploymentFingerprint` |
| `BETA_ENVIRONMENT` | | `staging` | `BetaEnvironment` |
| Background uploads | `BackgroundUploadsEnabled: true` | `BACKGROUND_UPLOADS_ENABLED = YES` | `BackgroundUploadsEnabled` |
| Free up space | `EnableFreeUpSpace: false` | `ENABLE_FREE_UP_SPACE = NO` | `EnableFreeUpSpace` (preflight requires `false`) |
| Disposable cleanup | `DisposableCleanupContext: false` | `NO` | `DisposableCleanupContext` (preflight requires `false`) |
| Local networking | `NSAllowsLocalNetworking: true` | `false` | `NSAppTransportSecurity` |
| Development flags | `DevelopmentSinglePhotoRestore`, `DevelopmentSinglePhotoBackup`, `DevelopmentComplexMediaBackup` all `true` | not present | |
| Version | `MARKETING_VERSION 0.1.0` | `0.1.0`, build 12 | |

The Release Info.plist sets `BetaRelease = true`. Per `.gitignore`, the
generated `apps/ios/Configuration/Info.plist` and `BackupClient.xcodeproj` are
not committed.

## Minimum staging variable sets

These are derived from the validators above. Values are placeholders.

**Railway API and worker (both):** `NODE_ENV=production`, `APP_ENV=staging`,
`DATABASE_URL` (runtime or worker role, `sslmode=verify-full`),
`DATABASE_CA_PEM`, `BETA_DATABASE_NAME`, `STORAGE_PROVIDER=backblaze_b2`,
`STORAGE_ENVIRONMENT=staging`, `B2_S3_ENDPOINT`, `B2_REGION`, `B2_BUCKET_NAME`,
`BETA_EXPECTED_BUCKET`, `B2_KEY_ID`, `B2_APPLICATION_KEY`, `API_PUBLIC_ORIGIN`,
`WEB_ORIGIN`, `CORS_ORIGINS` (equal to `WEB_ORIGIN`), `STAFF_ORIGIN`,
`STAFF_RP_ID`, `TRUST_PROXY`, `SECURE_COOKIES=true`, `RATE_LIMIT_BACKEND=postgres`,
`RATE_LIMIT_KEY_SECRET`, `ADMIN_MFA_REQUIRED=true`, `MFA_ENCRYPTION_KEY`,
`EMAIL_PROVIDER` with `RESEND_API_KEY` or the SMTP set, `SMTP_FROM`,
`AUDIT_ARCHIVE_KEY`, `LIFECYCLE_LEDGER_KEY`, every closed flag explicitly
`false`, plus `PORT` for the API (Railway supplies it). After PR #2, add
`CLIENT_IP_FORWARD_SECRET` and `ALERT_EMAIL_TO`, and optionally
`DATABASE_POOL_MAX`.

**Railway migrate job:** the same base, plus a `DATABASE_URL` that uses the
migrator login, and `BETA_MIGRATION_ROLE`.

**Vercel:** `APP_ENV=staging`, `WEB_ORIGIN`, `STAFF_ORIGIN`, `API_BASE_URL`,
`SECURE_COOKIES=true`, `ADMIN_MFA_REQUIRED=true`, the forbidden flags `false`,
and optionally `PREVIEW_STORAGE_ORIGIN`. After PR #2, add
`CLIENT_IP_FORWARD_SECRET`.

## Known gaps before launch

- **There is no production configuration path.** `infrastructure/railway/start.mjs`
  accepts only `APP_ENV=staging`, `scripts/release-migrate.mjs` accepts only
  staging, and there is no production `environment.example` or Vercel
  production template.
- **The Railway wrapper hard-closes beta, billing and deletion.** It requires
  `BETA_ENABLED`, `BETA_ALLOW_*`, `BILLING_ENABLED` and the deletion flags to be
  exactly `false` (`infrastructure/railway/start.mjs`). Opening the invite-only
  beta or payments on Railway needs a code change to the wrapper.
- **Alerts are never delivered on `main`.** `AlertSink` is bound to
  `PendingAlertSink`, which always throws
  (`apps/api/src/hardening/operations.ts`, `observability.ts`).
  `ALERT_EMAIL_TO` from PR #2 is needed.
- **Client error reports are never delivered.** `ErrorSink` is bound to
  `PendingErrorSink` (`apps/api/src/beta/module.ts`). There is no error-tracking
  vendor variable.
- **Customers share one rate-limit bucket on `main`.** Per-IP limits cannot tell
  customers apart (`TRUST_PROXY` must be `false`, and `trust proxy` is
  hard-coded off in `apps/api/src/main.ts`). Fixed by PR #2 (`TRUST_PROXY`,
  `CLIENT_IP_FORWARD_SECRET`).
- **The database pool is hard-coded to 5 connections** with no
  idle-in-transaction timeout (`apps/api/src/database.service.ts`). Fixed by
  PR #2 (`DATABASE_POOL_MAX`).
- **Undocumented required secrets.** `AUDIT_ARCHIVE_KEY` and
  `LIFECYCLE_LEDGER_KEY` are effectively required on Railway (the wrapper sets
  the directories), but `infrastructure/railway/environment.example` does not
  flag them as required for startup. Verify they are set.
- **`MFA_ENCRYPTION_KEY` has two jobs and no rotation tooling.** It encrypts
  both staff MFA secrets and queued emails (`apps/api/src/hardening/email.ts`,
  `staff-mfa.ts`), and nothing supports rotating it.
- **The email provider in the template may not match staging.**
  `environment.example` uses `EMAIL_PROVIDER=smtp`, but PR #2 says Resend is in
  use. Confirm which is configured.
- **Some variables have no template entry.** `PREVIEW_STORAGE_ORIGIN`,
  `AUTH_IP_LIMIT`, `MUTATION_IP_LIMIT`, `READ_IP_LIMIT` and
  `OWNER_DEVICE_TEST_*` appear in none of the env templates.
- **Unused template variables.** `PRODUCT_NAME` and `B2_BUCKET_ID` are in the
  templates but not read by any code.
- **The iOS Debug bundle ID is a placeholder** (`com.example.backupclient.dev`
  in `apps/ios/project.yml`), and the Release identifiers in `Beta.xcconfig` are
  blank.
- **Physical iPhone PhotoKit upload integration is UNVALIDATED** (`AGENTS.md`),
  so the `IPHONE`, `NATIVE_CONNECTOR` and `DISTRIBUTION` beta gates cannot pass yet.
- **Several features are switched off by default** pending reviews: restore
  (`RESTORE_ENABLED`), complex restore, account deletion execution and retention
  execution all wait on separate acceptance (`.env.example` comments,
  `apps/api/src/restore/service.ts`, `apps/api/src/lifecycle/policy.ts`).
