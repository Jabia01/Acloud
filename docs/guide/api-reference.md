# Acloud API reference

This is the reference for every HTTP endpoint the NestJS API (`apps/api`) exposes,
together with the authentication, proxy, rate-limit and error conventions that
apply to them. It was written from the code on branch `claude/project-thread-wkrhom`.
Where something could not be confirmed from code it is marked **unverified**.

Related guides:

- [Upload and verification flow](upload-and-verification.md): the end-to-end
  backup, verification and restore sequence that uses the upload, manifest and
  restore endpoints below.
- Historical detail (older per-ticket docs, partly stale): [AUTHENTICATION.md](../AUTHENTICATION.md),
  [THREAT_MODEL_AUTH.md](../THREAT_MODEL_AUTH.md), [UPLOAD_LIFECYCLE.md](../UPLOAD_LIFECYCLE.md),
  [OWNER_READ_ONLY_CONSOLE.md](../OWNER_READ_ONLY_CONSOLE.md), [PAYSTACK_SETUP.md](../PAYSTACK_SETUP.md),
  [DATA_LIFECYCLE.md](../DATA_LIFECYCLE.md).

## Contents

1. [Conventions](#1-conventions)
2. [Authentication mechanics](#2-authentication-mechanics)
3. [Request guards and rate limits](#3-request-guards-and-rate-limits)
4. [Endpoint reference](#4-endpoint-reference)
   - [Health](#41-health)
   - [Customer auth, sessions and devices](#42-customer-auth-sessions-and-devices)
   - [Uploads, assets and summaries](#43-uploads-assets-and-summaries)
   - [Media manifests](#44-media-manifests)
   - [Restore, previews and thumbnails](#45-restore-previews-and-thumbnails)
   - [Free up space (local storage)](#46-free-up-space-local-storage)
   - [Billing](#47-billing)
   - [Private beta](#48-private-beta)
   - [Privacy: deletion and export](#49-privacy-deletion-and-export)
   - [Staff console (`/internal`)](#410-staff-console-internal)
   - [Staff billing, beta, lifecycle and operations](#411-staff-billing-beta-lifecycle-and-operations)
5. [Web proxy route map](#5-web-proxy-route-map)
6. [Shared contracts (`packages/shared`)](#6-shared-contracts-packagesshared)
7. [Known gaps before launch](#7-known-gaps-before-launch)

---

## 1. Conventions

### Base URL and routing

- There is **no global route prefix** and no versioning: routes are mounted at
  the root (for example `GET /health`, `POST /uploads`). See `apps/api/src/main.ts`.
- Default port `3001` (`API_PORT`). The web app reaches the API through
  `API_BASE_URL` (default `http://127.0.0.1:3001`), server-to-server only.
- Body parsers: JSON limited to **64 KB**, URL-encoded to 16 KB
  (`apps/api/src/main.ts`). Oversized bodies return `413 {"message":"Request too large"}`.
- The Paystack webhook needs the raw body, so Nest is created with `rawBody: true`.

### Headers the API always sets

Set by middleware in `apps/api/src/main.ts`:

| Header | Value |
| --- | --- |
| `X-Request-ID` | Random UUID per request (correlation id) |
| `X-Environment-Fingerprint` | Value of `BETA_DEPLOYMENT_FINGERPRINT`, if set. The iOS app compares it to its bundled value and refuses to talk to a different environment (`apps/ios/Packages/BackupEngine/Sources/BackupEngine/HTTPMultipartAPI.swift`). |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (production only) |
| `Cache-Control` | `no-store` |
| `Referrer-Policy` | `no-referrer` |
| `X-Content-Type-Options` | `nosniff` |

Most controllers also apply the `AuthNoStore` interceptor (`apps/api/src/auth/safe-errors.ts`),
which re-asserts `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

### CORS

CORS is enabled **only in production** (`configuration.production`), for the single
origin in `WEB_ORIGIN`, without credentials, methods `GET, POST, DELETE`, allowed
headers `Authorization, Content-Type, Idempotency-Key, X-App-Version,
X-Environment-Fingerprint`, `maxAge` 300 s. In practice browsers never call the
API directly: the web app proxies all calls server-side (section 5).

### Error format

All errors pass through the global `SafeErrors` filter (`apps/api/src/auth/safe-errors.ts`):

```json
{ "message": "Upload unavailable" }
```

- 4xx: `message` is the exception's message (written to be safe to show).
- 5xx and any non-HTTP exception: status `503`, message `Service unavailable`.
  Internal details are never returned. 5xx errors are reported to the beta error
  sink (`BetaErrorReporter`).
- `429`: adds `Retry-After: 600`.
- The only structured error is the quota error (`409`):

```json
{
  "message": "Your Acloud storage does not have enough room for this backup. ...",
  "code": "CLOUD_QUOTA_EXCEEDED",
  "requiredBytes": 52428800,
  "availableBytes": 1048576
}
```

### Identifiers and validation style

- IDs in paths are UUIDs. Most handlers validate them with `uuid()` from
  `apps/api/src/auth/input.ts`, which requires a **version 4** UUID
  (`400 Invalid identifier` otherwise).
- Validators are hand-written (no class-validator). They **reject unknown keys**
  in almost every body, so clients must send exactly the documented fields.
- Hashes are lowercase hex SHA-256 (`^[a-f0-9]{64}$`).

### Idempotency keys

| Endpoint group | Header / field | Required |
| --- | --- | --- |
| `POST /uploads` | `Idempotency-Key` header, UUID v4 | Yes |
| Billing mutations (`/billing/checkout`, `/cancel`, `/plan-change`, `/plan-change/undo`) | `Idempotency-Key` header, UUID v4 | Yes |
| Staff mutations under `/internal/*` that go through `AdminService.operate` | `Idempotency-Key` header, UUID v4 | Yes |
| `POST /privacy/deletion` | `idempotencyKey` body field | Optional |
| Lifecycle holds / retry | `idempotencyKey` body field | Optional (holds) / required (retry) |
| `POST /media-manifests/:id/resources/:resource/upload` | The resource UUID is used as the upload idempotency key | Implicit |

Reusing a key with a different request returns `409` (`Idempotency key reused with
different input` / `Operation key reused`).

---

## 2. Authentication mechanics

### 2.1 Auth types used in this document

| Label | Meaning | Enforced by |
| --- | --- | --- |
| **Public** | No credential | none |
| **Session** | `Authorization: Bearer <43-char token>` for a live customer session | `SessionGuard` (`apps/api/src/auth/session.guard.ts`) |
| **Device session** | A Session whose session row is bound to a registered device (`principal.deviceId` not null). Required for manifests, restore, previews, thumbnails, free-up-space | checked inside the services |
| **Staff** | `Authorization: Bearer <43-char token>` for a staff (internal admin) session, plus a role permission | `AdminGuard` + `AdminService.authorize` (`apps/api/src/admin/guard.ts`, `apps/api/src/admin/policy.ts`) |
| **Webhook signature** | `x-paystack-signature` HMAC-SHA512 of the raw body | `PaystackProvider.validateWebhookSignature` (`apps/api/src/billing/provider.ts`) |
| **Capability** | A one-time token in the body (deletion cancellation token, export chunk capability, cleanup proof) | per service |

There is **no "internal shared secret" endpoint** in the API. Background work runs
in the durable worker process (`scripts/run-durable-worker.mjs`), which boots the
Nest application context directly and talks to PostgreSQL; it does not call HTTP
endpoints.

### 2.2 Customer session tokens

From `apps/api/src/auth/auth.service.ts`:

- Token: 32 random bytes, base64url encoded, so always **43 characters**
  (`[A-Za-z0-9_-]{43}`).
- Only the SHA-256 hex digest is stored (`sessions.token_hash`). The raw token is
  returned exactly once, by `POST /auth/login`.
- Lifetime: **30 days** from login (`expires_at = now() + 30 days`). There is no
  sliding renewal; `last_seen_at` is updated at most once a minute.
- Authentication (`AuthService.authenticate`) re-checks on every request that the
  session is not revoked or expired, that its device (if any) is not revoked, and
  that the user row is `status='ACTIVE'` and `privacy_state='ACTIVE'`. It takes a
  `SELECT ... FOR UPDATE` lock on the user row. Most services lock the user again
  and re-check the session inside their own transaction, so a revocation that
  commits first always wins.
- Limits (env, `limitSetting` in `apps/api/src/hardening/config.ts`):
  - `MAX_ACTIVE_SESSIONS` (default 10): login returns `409 Session limit reached...`.
    The web login form then offers `signOutOtherSessions: true`.
  - `MAX_ACCOUNT_DEVICES` (default 20; in beta mode `MAX_ACTIVE_DEVICES`, default 3).
  - `MAX_DEVICE_ACCOUNTS` (default 5): number of accounts one device identifier may join.
- A web login with `device.platform === 'web'` revokes that browser's previous
  sessions (one live session per registered browser). Native device sessions are
  never rotated this way.
- Password hashing: Argon2 (`apps/api/src/auth/password.service.ts`).
- Password reset revokes **all** sessions of the user.

### 2.3 Staff session tokens

From `apps/api/src/admin/service.ts` and `apps/api/src/hardening/staff-mfa.ts`:

- Same 43-char format, hashed in `internal_admin_sessions`, lifetime **15 minutes**.
- The whole staff surface is disabled unless `INTERNAL_ADMIN_ENABLED=true` and either
  `NODE_ENV` is `development`/`test`, or `NODE_ENV=production` with
  `ADMIN_MFA_REQUIRED=true` (`enabled()` in `apps/api/src/admin/policy.ts`).
- MFA is WebAuthn: `POST /internal/auth/challenge` returns a challenge; `POST /internal/login`
  then carries `challengeId` and `assertion`. Origin and RP id come from
  `STAFF_ORIGIN` / `STAFF_RP_ID`. When a staff member has no registered credential,
  login without MFA is refused in production or when `ADMIN_MFA_REQUIRED=true`.
  The body also accepts `otp`; whether OTP is accepted is **unverified** (the visible
  validator path is WebAuthn).
- Roles and permissions (`apps/api/src/admin/policy.ts`):

| Role | Permissions |
| --- | --- |
| `SUPERADMIN` | overview, users, uploads, devices, audit, security, system, sessions, account, quota, admins, retry, abort |
| `SUPPORT` | overview, users, uploads, devices, audit, security, system, sessions, retry |
| `READ_ONLY_OPS` | overview, security, system |

- Staff mutations require a `reason` from `SUPPORT_REQUEST`, `SECURITY_INCIDENT`,
  `DEVELOPMENT_QUOTA`, `STAFF_ACCESS_REVIEW`, and an `Idempotency-Key`. Each is
  written to `internal_admin_audit` with before/after summaries.
- An "owner read-only" mode (`STAFF_OWNER_READ_ONLY_*` env, `apps/api/src/admin/owner-read-only.ts`)
  lets one staff identity use only GET routes under `/internal/` for a bounded time.

### 2.4 How the web app forwards authentication

The browser never sees a bearer token. The Next.js app stores it in an HttpOnly
cookie and calls the API server-to-server.

From `apps/web/lib/auth-proxy.ts`:

| Item | Value |
| --- | --- |
| Customer cookie | `__Host-backup_session` in production, `backup_session` otherwise |
| Staff cookie | `__Host-backup_staff` in production, `backup_staff` otherwise (`apps/web/lib/admin.ts`) |
| Cookie options | `HttpOnly`, `Secure` (production), `SameSite=Strict`, `Path=/`, `Expires` = API session expiry |
| Origin check | `sameOrigin()` requires the request `Origin` header to equal the origin of `WEB_ORIGIN` exactly. `Host` / `X-Forwarded-Host` are never used. In `development` only, extra origins can be listed in `DEV_WEB_ORIGINS` (comma separated). Staff routes compare against `STAFF_ORIGIN`, falling back to `INTERNAL_WEB_ORIGIN`, then `WEB_ORIGIN`. |
| Mutations | Every non-GET proxy call requires a passing Origin check **and** `Content-Type: application/json`, otherwise `403 Request rejected`. |
| Login | `publicLogin()` validates the upstream response, sets the cookie from `sessionToken`, and returns only `{user:{id,email,emailVerified,status},sessionId,expiresAt}` to the browser. |
| Logout / 401 | A successful logout, or any `401` from a private upstream call, clears the cookie. |
| Upstream fetch | `cache: 'no-store'`, `redirect: 'error'`, timeout 10 s (20 s for billing). |

Each proxy route only forwards an **allowlist** of paths (section 5). Unknown paths
return `404` from the web app without reaching the API.

Client IP: on the current branch the API sets Express `trust proxy` to `false`, so
`request.ip` is the socket peer. For browser traffic this is the Vercel server, not
the customer, so per-IP limits group all web users together (see Known gaps).

**(added by PR #2, pending merge)**: `TRUST_PROXY` (`false` or a hop count `1`-`3`;
`true` is refused at startup) controls Express `trust proxy`. `CLIENT_IP_FORWARD_SECRET`
(32+ characters, shared by Railway and Vercel) lets the web app send a signed
`X-Acloud-Client-IP: <ip>;<unix-seconds>;<hex HMAC-SHA256(secret, ip + "\n" + timestamp)>`
header on calls to the API origin only (`apps/web/lib/client-ip.ts`). The API accepts it
only if the HMAC matches and the timestamp is within 60 s; unsigned or invalid values
are ignored (`apps/api/src/hardening/client-ip.ts`). All IP-based limiters then use
`clientIp(request)`.

### 2.5 How the iOS app authenticates

The iOS app calls the API directly with `Authorization: Bearer`, stores the token in
its token store, and on backup calls also sends (`apps/ios/Packages/BackupEngine/Sources/BackupEngine/HTTPMultipartAPI.swift`):

- `X-App-Version`: `CFBundleShortVersionString` (`x.y.z`), checked against
  `BETA_MIN_APP_VERSION` on upload routes when beta is enabled.
- `X-Environment-Fingerprint`: bundled `BetaDeploymentFingerprint`. In production with
  beta enabled the API requires it to equal `BETA_DEPLOYMENT_FINGERPRINT` on upload routes.
- `Idempotency-Key` on `POST /uploads`.

---

## 3. Request guards and rate limits

Guards run in this order: global guards (`ProductionRateGuard`, `BetaRequestGuard`),
then controller/route guards.

### 3.1 `ProductionRateGuard` (global)

`apps/api/src/hardening/limiter.ts`, registered as `APP_GUARD` in `apps/api/src/hardening/module.ts`.

- Key: `<ControllerClass>.<handler>` plus `:ip`, `:account` (body `email`) or
  `:session` (Authorization header). Keys are HMAC-SHA256'd with `RATE_LIMIT_KEY_SECRET`
  (random per process if unset).
- Store: PostgreSQL table `distributed_limits` when `RATE_LIMIT_BACKEND=postgres`
  (required in production, enforced at startup), otherwise in-memory. Postgres store is
  capped at `RATE_LIMIT_MAX_KEYS` (default 100000); when full, new keys are refused.
- "Auth" actions are handlers whose name matches `login|register|forgot|reset|resend|challenge|redeem`,
  plus `PrivacyController.request|export|cancel`.

| Bucket | Production default | Non-production | Window | Env override |
| --- | --- | --- | --- | --- |
| Per IP, auth action | 30 | 5000 | 600 s | `AUTH_IP_LIMIT` |
| Per IP, other mutation | 120 | 5000 | 60 s | `MUTATION_IP_LIMIT` |
| Per IP, read | 600 | 5000 | 60 s | `READ_IP_LIMIT` |
| Per body email | 15 | 5000 | 600 s | none |
| Per Authorization header, mutation | 60 | 5000 | 60 s | none |
| Per Authorization header, read | 300 | 5000 | 60 s | none |

On limit: `429 Too many requests`. If the store fails: `503 Request protection unavailable`
(fails closed). Each event is recorded in `metric_events` as `RATE_LIMITED` or
`PROTECTION_UNAVAILABLE`.

### 3.2 `BetaRequestGuard` (global)

`apps/api/src/beta/module.ts`. Path-based gating that depends on `BETA_ENABLED`
(`betaConfiguration()` in `apps/api/src/beta/config.ts`) and the `beta_switches` table.

When beta is **enabled**:

- `POST /auth/register` is always `403 Invitation required` (accounts come from `POST /beta/redeem`).
- `/internal/*` in production requires the `STAFF_MFA` acceptance gate.
- Kill switches (`beta_switches.blocked`, `503 Operation temporarily paused`):
  `registration` (`/beta/redeem`), `checkout` (billing checkout and plan change),
  `account_deletion` (`/privacy/deletion`), `privacy_export` (`/privacy/export`),
  `admin_mutation` (any `POST /internal/*` except login, challenge, logout, `beta/switch`),
  `free_up_space`, `downloads` (`POST /assets/:id/download`), `uploads`, `multipart`.
- Billing mutations also need `BETA_ALLOW_PAYMENTS` and the `PAYMENTS` admission.
- `/storage/free-up-space/*` also needs `BETA_ALLOW_FREE_UP_SPACE`.
- Upload routes (`POST /uploads`, `/uploads/:id/start`, `/uploads/:id/multipart`,
  `/uploads/:id/parts/:n/authorize`) require, in production, a matching
  `X-Environment-Fingerprint`; a supported `X-App-Version`; a valid live session; and
  `BetaPolicy.upload` (account `ACTIVE_BETA`, acknowledgements, `BETA_ALLOW_REAL_MEDIA`,
  `BETA_ALLOW_B2`, acceptance gates, `REAL_MEDIA` admission).

When beta is **disabled** and `NODE_ENV=production` with `APP_ENV=staging`:

- `POST /uploads*` is refused (`Beta backup disabled`) unless the owner device test is
  configured (`OWNER_DEVICE_TEST_*`, `apps/api/src/beta/owner-test.ts`).
- Billing checkout / plan-change are refused unless the owner payment test is active
  (`infrastructure/railway/owner-payment-test.cjs`). `/storage/free-up-space` is refused.
- `/internal/*` requires the `STAFF_MFA` gate.

### 3.3 Route-level limiters

| Guard | File | Scope | Limits |
| --- | --- | --- | --- |
| `AuthRateLimit` | `apps/api/src/auth/rate-limit.ts` | `/auth/register`, `/auth/login`, `/auth/email/*`, `/auth/password/*` | In-memory, 10-minute window. Per IP: 30 (login) / 10 (others). Per normalized email (SHA-256): 15 (login) / 5 (others). Map capped at 10000 keys, then fails closed with 429. Logs `CUSTOMER_RATE_LIMIT` to `operational_security_events`. |
| `AdminRateLimit` | `apps/api/src/admin/guard.ts` | Staff routes | In-memory, 60 s window. Per IP and category: login 10, others 120. Per identity: login 5 (per email), mutate 10, lookup 20 (`/users` paths), read 60 (per staff id). Logs `ADMIN_RATE_LIMIT`. |
| `BillingRateLimit` | `apps/api/src/billing/controller.ts` | Billing mutations | In-memory, 10 per user per 60 s. |
| Thumbnail budget | `apps/api/src/restore/service.ts` | `POST /restore/assets/:id/thumbnail` | 32 MiB total thumbnail bytes per account and 600 creations per hour, else `429 Thumbnail budget reached`. |
| Restore telemetry | `apps/api/src/restore/service.ts` | `POST /restore/events` | 120 per user per minute. |
| Beta feedback | `apps/api/src/beta/service.ts` | `POST /beta/feedback` | 5 per user per day (`409 Feedback daily limit`). |

In-memory limiters are per process. With more than one API replica they do not share
state; the Postgres-backed `ProductionRateGuard` does.

---

## 4. Endpoint reference

Auth column uses the labels from section 2.1. "Body" lists the only accepted keys.

### 4.1 Health

`apps/api/src/health.controller.ts`

| Method | Path | Auth | Response |
| --- | --- | --- | --- |
| GET | `/health` | Public | `200 {"status":"ok","checks":{"api":"up","database":"up"}}` or `503` with `status:"degraded"`, `database:"down"`. Type `HealthResponse` from `@backup/shared`. |

Only the database is checked; object storage health is checked at production startup
(`main.ts` refuses to start if the DB or storage is unreachable or bucket versioning is off).

### 4.2 Customer auth, sessions and devices

`apps/api/src/auth/auth.controller.ts`, validation in `apps/api/src/auth/input.ts`.

| Method | Path | Auth | Body | Success | Notable errors |
| --- | --- | --- | --- | --- | --- |
| POST | `/auth/register` | Public, `AuthRateLimit` | `email`, `password` | `202 {"message":"If eligible, an email has been sent."}` (same response for existing emails) | `401 Customer onboarding awaits private beta approval` whenever `NODE_ENV=production` or beta is enabled. Beta guard returns `403 Invitation required` when beta enabled. So **self-registration is development-only**. |
| POST | `/auth/login` | Public, `AuthRateLimit` | `email`, `password`, optional `device`, optional `signOutOtherSessions` (boolean) | `200 {sessionToken, sessionId, expiresAt, user:{id,email,emailVerified,status}}` | `401 Invalid credentials` (any input error, wrong password, inactive user, device problem); `409 Session limit reached...` |
| POST | `/auth/logout` | Session | none | `200 {"message":"Session revoked."}` | 401 |
| POST | `/auth/email/verify` | Public, `AuthRateLimit` | `token` (43-char) | `200 {"message":"Email verified."}` | `400 Invalid or expired token` |
| POST | `/auth/email/resend` | Public, `AuthRateLimit` | `email` | `202` generic message | none (no account oracle) |
| POST | `/auth/password/forgot` | Public, `AuthRateLimit` | `email` | `202` generic message | none |
| POST | `/auth/password/reset` | Public, `AuthRateLimit` | `token`, `password` | `200 {"message":"Password reset. Sign in again."}`; revokes all sessions | `400 Invalid or expired token` |
| GET | `/me` | Session | none | `{id,email,emailVerified,status}` | 401 |
| GET | `/sessions` | Session | none | Array (max 100) of `{id,deviceId,createdAt,lastSeenAt,expiresAt,current}` | 401 |
| DELETE | `/sessions` | Session | none | `{"message":"Other sessions revoked."}` | 401 |
| DELETE | `/sessions/:id` | Session | none | `{"message":"Session revoked."}` (same for unknown ids) | `400 Invalid identifier` |
| GET | `/devices` | Session | none | Array (max 100) of `{id,displayName,platform,appVersion,osVersion,lastSeenAt,createdAt}` | 401 |
| POST | `/devices` | Session | device object (below) | `200 {id}`; binds the current session to the device | `400 Device registration unavailable` / `Device limit reached` / `Device relationship requires review` |
| DELETE | `/devices/:id` | Session | none | `{"message":"Device revoked."}`; revokes the device's sessions | 400 |

Field rules:

| Field | Rule |
| --- | --- |
| `email` | ASCII, at most 254 chars, local part at most 64, standard label rules. Normalized to lower case for identity; no dot/plus rewriting. |
| `password` | 12-1024 Unicode characters and at most 4096 UTF-8 bytes. Never trimmed or normalized. |
| `token` | `^[A-Za-z0-9_-]{43}$`. Verify tokens last 24 h; reset tokens 30 min. Issuing a new one invalidates older unused ones. |
| `device` | `{identifier (1-128), displayName (1-100), platform: "ios"|"web"|"other", appVersion (<=40, nullable), osVersion (<=80, nullable)}`. No control characters. An existing device identifier with a different platform, or a revoked device, is refused. |

Email delivery: in production, token emails are queued in the same transaction via the
durable email queue (`apps/api/src/hardening/email.ts`) and sent by the worker; in
development they go through the dev mailer (Mailpit).

### 4.3 Uploads, assets and summaries

`apps/api/src/uploads/upload.controller.ts`, `upload.service.ts`, `input.ts`.
All routes: **Session** (`SessionGuard` at controller level). The full flow and
state machine are in [upload-and-verification.md](upload-and-verification.md).

| Method | Path | Body / query | Success response | Notable errors |
| --- | --- | --- | --- | --- |
| POST | `/uploads` | Header `Idempotency-Key` (UUID v4). Body: `media_type` (`image`/`video`/`test`), `expected_size_bytes` (int > 0), `checksum_sha256` (hex), optional `device_id` (UUID or null), optional `multipart` (bool), optional `library_id` (UUID) | `200` upload object plus `authorization`. Single-part: `{method:"PUT",url,headers,expiresAt}`. Multipart or already-final: `authorization: null` | `400 Invalid upload request` (unknown key, size above `UPLOAD_MAX_BYTES` or `MULTIPART_MAX_BYTES`); `401 Verified account required` (production, unverified email or `abuse_review`); `404 Device unavailable`; `409` idempotency conflict, `Upload queue limit reached` (`MAX_PENDING_UPLOADS`, default 1000), `Multipart concurrency limit reached` (`MAX_PARALLEL_MULTIPART`, default 10), `CLOUD_QUOTA_EXCEEDED`, beta caps; `403` provider / beta gates; `410 Upload expired`; `503 Storage unavailable` |
| GET | `/uploads/:id` | none | upload object | `404 Upload unavailable` |
| POST | `/uploads/:id/start` | none | upload object. Moves `QUEUED`/`FAILED` to `UPLOADING` (records transfer intent) | 404 |
| POST | `/uploads/:id/complete` | empty or `{}` only | upload object after server-side verification (`PROTECTED`, `FAILED`, `VERIFYING` if another verifier holds the lease, or `EXPIRED`) | `400 Completion accepts no client protection metadata`; `409 Multipart completion required` |
| DELETE | `/uploads/:id` | none | upload object, status `CANCELLED` | `409 Protected assets cannot be cancelled` |
| POST | `/uploads/:id/multipart` | none | upload object; creates the storage multipart upload once | `409 Multipart required`; `410 Upload unavailable` (expired/cancelled) |
| GET | `/uploads/:id/parts` | none | `{completed:boolean, parts:[{partNumber,sizeBytes}]}` reconciled against storage | `409 Storage part mismatch` |
| POST | `/uploads/:id/parts/:number/authorize` | `:number` 1-9999 in path. Body: `size_bytes`, `checksum_sha256` | `{method:"PUT",url,headers,expiresAt}` | `400 Invalid part` / `Invalid part size`; `409 Part identity changed` / `Transfer unavailable`; `410 Upload expired` |
| POST | `/uploads/:id/complete-multipart` | empty or `{}` only | upload object, status `UPLOADED` with storage version pinned | `409 Parts incomplete` / `Multipart not started`; `503 Storage unavailable` |
| GET | `/assets` | query `mediaType` (`image`/`video`/`test`), `limit` (1-100, default 30), `cursor` (opaque base64url) | `{items:[...], nextCursor}`. Item: `{id,mediaType,status,sizeBytes,thumbnailKey,protectedAt,captureDate:null,durationSeconds:null,device:{id,displayName}|null}`. Only `PROTECTED`, not privacy-deleted; for manifest items only the display resource (edited render first, then primary). | `400 Invalid filters` / `Invalid page size` / `Invalid cursor` |
| GET | `/assets/:id` | none | `{id,mediaType,status,sizeBytes,protectedAt,createdAt,captureDate:null,durationSeconds:null,device}` | `404 Asset unavailable` |
| GET | `/assets/:id/integrity` | none | `{id,status:"PROTECTED",mediaType,sizeBytes,checksum,verificationId}` from the latest successful verification | `404 Verified asset unavailable` |
| POST | `/assets/:id/download` | empty or no body | `{method:"GET",url,expiresAt}`: presigned GET pinned to the verified storage version, TTL `DOWNLOAD_TTL_SECONDS` (max 60). Filename `photo-<id>.<ext>` / `video-<id>.<ext>` / `file-<id>.bin` | `409 Asset is not protected`; `503` downloads switch |
| GET | `/storage/summary` | none | `{quotaBytes,protectedBytes,reservedBytes,remainingBytes,overQuota,assetCount,photoCount,videoCount}` | `503 Storage summary unavailable` if the ledger disagrees with the asset/upload tables |
| GET | `/backup/summary` | none | `{protectedAssetCount,lastProtectedAt,activeUploads,reservedUploads,failedUploads,staleUploads,activeDeviceCount}` | 503 as above |

Upload object (`safeUpload`):

```json
{
  "id": "uuid", "assetId": "uuid",
  "status": "QUEUED|UPLOADING|UPLOADED|VERIFYING|PROTECTED|FAILED|CANCELLED|EXPIRED",
  "expiresAt": "ISO-8601", "errorCode": "SIZE_MISMATCH|CHECKSUM_MISMATCH|OBJECT_MISSING|STORAGE_UNAVAILABLE|IMMUTABILITY_UNAVAILABLE|UPLOAD_EXPIRED|null",
  "transferMode": "single|multipart", "partSizeBytes": 8388608
}
```

Device binding: if an upload's asset has a `device_id`, only a session bound to that
same device can read, start, complete or cancel it (others get `404`). Multipart
uploads default `device_id` to the session's device.

### 4.4 Media manifests

`apps/api/src/media-manifests/module.ts`, `service.ts`, `input.ts`. All routes:
**Session**; write routes need a **Device session** whose device matches the manifest.
A manifest describes one Photos library item made of several resources (for example a
Live Photo's still and paired video). See [upload-and-verification.md](upload-and-verification.md#4-media-manifests-multi-resource-items).

| Method | Path | Body | Success | Notable errors |
| --- | --- | --- | --- | --- |
| POST | `/media-manifests` | Manifest (below) | `201 {id}`; idempotent for an identical re-post | `403 Device session required` / `Source device mismatch`; `409 Manifest ID reused` / `Manifest limit` (1,000,000 per user); `400` validation messages |
| GET | `/media-manifests` | query `limit` (1-100, default 50), `cursor` (manifest UUID) | `{items:[{id,kind,mediaType,protection,resourceCount,requiredCount,protectedCount,protectedBytes}],nextCursor}` | 400 |
| GET | `/media-manifests/for-asset/:id` | none | Full projection of the manifest that owns this asset, or `null` | 400 |
| GET | `/media-manifests/:id` | none | Full projection (below) | 404 |
| GET | `/media-manifests/:id/status` | none | Same as above | 404 |
| POST | `/media-manifests/:id/source-changed` | `sourceFingerprint` | `201 {state:"SOURCE_CHANGED"}` or `{state:"FULLY_PROTECTED"}` if already complete | `400 Changed source evidence required`; 403 |
| POST | `/media-manifests/:id/resources/:resource/capture` | `sourceFingerprint`, `expectedSize` (1 B - 10 GiB), `expectedSha256` | `201 {recorded:true}` (write-once) | `409 Source changed` / `Resource changed; recapture manifest` / `Manifest source unavailable` |
| POST | `/media-manifests/:id/resources/:resource/upload` | `sourceFingerprint` | `201` upload object (always multipart, idempotency key = resource id) | `409 Resource capture required` / `Resource binding conflict`; all `POST /uploads` errors |
| POST | `/media-manifests/:id/resources/:resource/download` | none | `200 {method:"GET",url,expiresAt}` | `409 Verified resource unavailable` |
| POST | `/media-manifests/:id/resources/:resource/restore-authorization` | `manifestFingerprint`, `cloudVersionId` | `200 {evidence, authorization}` (see restore) | `409 Current complete resource proof required` |
| POST | `/media-manifests/:id/restore-plan` | `manifestFingerprint`, `choice` (`ALL`/`ORIGINAL`/`EDITED`) | `200 {manifest, choice, resources:[{...resource, evidence}]}` | `409 Complete current manifest required` / `Complete restore choice required` / `Manifest changed`; `403 Restore acceptance pending` / `Complex device acceptance pending` |

Note: the routes without `@HttpCode` (create, source-changed, capture, upload) return
`201`, which is the NestJS default for POST.

Manifest body (`manifestInput`):

| Field | Rule |
| --- | --- |
| `id`, `deviceId`, `libraryId`, `sourceToken` | UUID v4. `deviceId` must equal the session's device. |
| `sourceFingerprint` | SHA-256 hex computed by the client from local source evidence |
| `manifestVersion` | `1` |
| `mediaType` | `image` or `video` |
| `kind` | `ORDINARY`, `LIVE_PHOTO`, `RAW`, `RAW_JPEG`, `EDITED`, `COMPLEX` |
| `policy` | `PRESERVE_ALL_AVAILABLE` |
| `creationTime`, `modificationTime` | ISO date string or `null` |
| `pixelWidth`, `pixelHeight` | 1-100000 |
| `durationSeconds` | `null` or 0 to < 864000 |
| `resources` | 1 to `MEDIA_MANIFEST_MAX_RESOURCES` (max and default 16) of `{id, role, resourceType, uti}`. `resourceType` is the PhotoKit `PHAssetResourceType` raw value; role must match it (for example type 1 -> `PRIMARY_STILL`/`JPEG_COMPANION`, 2 -> `PRIMARY_VIDEO`, 9 -> `PAIRED_VIDEO`, 19 -> `DERIVED_PREVIEW`, unknown -> `UNKNOWN_REQUIRED`). Kind-specific rules apply (Live Photo needs exactly one still and one paired video, etc.). |

Projection (`get`): `{id, manifestVersion, kind, mediaType, policy, legacy, protection,
resourceCount, requiredCount, protectedCount, protectedBytes, sourceFingerprint,
sourceChanged, reviewRequired, integrityDegraded, manifestFingerprint,
photosRestore: "DEVICE_ACCEPTANCE_PENDING"|"UNSUPPORTED", cleanupEligible:false,
resources:[{id, ordinal, role, resourceType, uti, required, resourceClass, expectedSize,
expectedSha256, assetId, cloudVersionId, status}]}`. `protection` comes from the
`media_manifest_summary` view (`apps/api/migrations/014_media_manifests.sql`):
`SOURCE_CHANGED`, `UNSUPPORTED`, `INCOMPLETE`, `FULLY_PROTECTED`, `PARTIALLY_PROTECTED`,
`NOT_PROTECTED`. `manifestFingerprint` is a SHA-256 over the whole projection and is
used as an optimistic-concurrency token by restore.

### 4.5 Restore, previews and thumbnails

`apps/api/src/restore/module.ts`, `service.ts`, `preview-policy.ts`,
`thumbnail-policy.ts`, `thumbnail-access.ts`. All routes: **Session**; all except
`GET /restore/status` and `POST /restore/events` require a **Device session**
(`403 Device session required`).

Gating (`RestoreService.gate`) for full-resolution restore: `RESTORE_ENABLED=true`, the
`restore` switch row exists and is not blocked, the `downloads` switch is open, beta is
enabled, and the `RESTORE` admission is accepted. Otherwise `403 Restore disabled` /
`Restore acceptance pending` or `503 Restore paused`. Two test-only bypasses exist:
`DEVELOPMENT_RESTORE_TEST_ASSET_ID` (development + MinIO + beta off) and the owner
device test.

Previews use the same gate. Thumbnails use `thumbnailAccess`: `THUMBNAILS_ENABLED`
(`false` -> `503 Thumbnails paused`), and in production beta must be enabled with the
account active and `REAL_MEDIA` admission accepted.

`cloudVersionId` is `sha256(JSON[storage_provider, storage_binding, storage_object_key,
storage_version_id])` (`apps/api/src/restore/saved-version.ts`). It identifies the exact
stored version without revealing the object key.

| Method | Path | Body | Success | Notable errors |
| --- | --- | --- | --- | --- |
| GET | `/restore/status` | none | `{RESTORE_BETA_ACCEPTED:boolean}` plus test-only fields (`OWNER_DEVICE_TEST`, `OWNER_DEVICE_TEST_ASSET_IDS`, `DEVELOPMENT_RESTORE_TEST_ASSET_ID`) | 401 |
| GET | `/restore/assets/:id` | none | Evidence `{id, cloudVersionId, mediaType, expectedSize, expectedSha256, resourcePolicy:"SINGLE_PROTECTED_RESOURCE"}` | `409 Protected resource required` / `Verified evidence required` / `Use complete manifest restore` / `Current complete preservation required` |
| POST | `/restore/assets/:id/authorize` | `cloudVersionId` (exactly one key) | `{evidence, authorization:{method:"GET",url,expiresAt}}`; re-HEADs the object first | `400 Pinned version required`; `409 Protected version changed` / `Protected object unavailable` |
| POST | `/restore/assets/:id/recheck` | `cloudVersionId` | Evidence (confirms nothing changed after the client saved the file) | `409 Protected version changed` |
| GET | `/restore/assets/:id/preview` | none | Evidence with `resourcePolicy:"VERIFIED_PREVIEW_RESOURCE"`. Only image/video, at most 32 MiB, display resource of a complete current manifest | `409 Preview type or size unavailable` etc. |
| POST | `/restore/assets/:id/preview/authorize` | `cloudVersionId` | `{evidence, authorization}` | as above |
| POST | `/restore/assets/:id/preview/recheck` | `cloudVersionId` | Evidence | as above |
| GET | `/restore/assets/:id/thumbnail-evidence` | none | Preview evidence (size cap raised to 10 GiB) | as above |
| GET | `/restore/assets/:id/thumbnail` | none | `{assetId, cloudVersionId, sourceSha256, thumbnailSha256, mimeType:"image/jpeg", width, height, dataBase64}` | `404 Thumbnail unavailable` |
| POST | `/restore/assets/:id/thumbnail` | `cloudVersionId`, `sourceSha256`, `dataBase64` (exactly these keys) | `{stored:true}` (write-once per asset) | `400 Small metadata-free JPEG required`; `403 Source device required`; `409 Saved version changed`; `429 Thumbnail budget reached` |
| POST | `/restore/events` | `code` (`REQUESTED`, `DOWNLOAD_OK`, `DOWNLOAD_FAILED`, `CHECKSUM_FAILED`, `SAVE_FAILED`, `COMPLETED`, `CLEANUP_FAILED`), `retryCount` (0-100), optional `durationMs` (0-86400000) | `202 {recorded:true}` | `429 Restore telemetry rate limited` |

Thumbnail rules: baseline/progressive JPEG only, at most 40 KiB and 240x240 px, no
EXIF/XMP/IPTC/comment segments; only the device that created the asset may write it.

### 4.6 Free up space (local storage)

`apps/api/src/local-storage/module.ts`, `service.ts`. All routes: **Device session**
from an `ios` device. Feature is enabled only when `NODE_ENV !== 'production'`,
`ENABLE_FREE_UP_SPACE=true` and `DISPOSABLE_CLEANUP_CONTEXT=true` (`cleanupEnabled()`).
In production it is always `403 Local cleanup is disabled`. The server never deletes
anything on the phone; it only issues a short-lived proof that the iOS app may use to
ask the user to remove local originals.

| Method | Path | Body | Success | Notable errors |
| --- | --- | --- | --- | --- |
| GET | `/storage/free-up-space/policy` | none | `{enabled, developmentOnly:true, planCode, batchLimit:10, proofTTLSeconds:60, deviceId}` | 401 |
| POST | `/storage/free-up-space/eligibility` | `assetIds` (1-10 UUIDs, no duplicates), `libraryId` | `{enabled, items:[{assetId, reason}]}`; reasons `UNAVAILABLE`, `SOURCE_MISMATCH`, `NOT_PROTECTED`, `INTEGRITY_UNCERTAIN`, `FEATURE_DISABLED`, `RECHECK_REQUIRED` | 400 |
| POST | `/storage/free-up-space/prepare` | same | `{proofId, token, userId, deviceId, libraryId, expiresAt, resources:[{assetId,sizeBytes,checksum,mediaType,status}]}`. Re-verifies every object (full SHA-256 re-read); proof lives 60 s | `403`; `409 Another review is active` / `Protection changed` / `Complete manifest and fidelity acceptance required`; `400 Review a smaller batch` (> 512 MiB); `503 Cloud protection could not be revalidated` |
| POST | `/storage/free-up-space/consume` | `token` | `{proofId, userId, deviceId, libraryId, assetIds, expiresAt (+15 s), approved:true}`. Re-verifies again | `409 Proof unavailable` / `Proof stale` / `Proof used` |
| POST | `/storage/free-up-space/confirm-result` | `proofId`, `result` (`REMOVED`, `CANCELLED`, `FAILED`, `RECONCILE_REQUIRED`) | `{recorded:true, clientReported:true}` | `409 Report unavailable` / `Report already recorded` |

### 4.7 Billing

`apps/api/src/billing/controller.ts`, `service.ts`, `provider.ts`, `entitlement.ts`.
Billing is covered in more depth by the billing guide; this section lists the contract.

| Method | Path | Auth | Body / headers | Success | Notable errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/billing/status` | Public | none | `paymentConfiguration()` status plus `checkoutEnabled`, `message` | none |
| GET | `/billing/plans` | Public | none | Array of `{code, displayName, quotaBytes, prices:[{interval, currency, amountMinor, environment}]}`. Prices for `LIVE` only when `NODE_ENV=production` and `APP_ENV!=='staging'`, else `TEST` | none |
| GET | `/billing/subscription` | Session | none | Entitlement `{planCode, planName, source, quotaBytes, protectedBytes, reservedBytes, remainingBytes, overQuota, manualExpiresAt, subscription:{status, billingInterval, periodEnd, cancelAtPeriodEnd, gracePeriodEnd, scheduledEffectiveAt, scheduledPrepaid, scheduledPlan, renewalSetup} | null}` | 401 |
| GET | `/billing/history` | Session | query `limit`, `cursor` | `{items:[{id, amountMinor, currency, status, paidAt, createdAt}], nextCursor}` | 400 |
| POST | `/billing/checkout` | Session, `BillingRateLimit` | `Idempotency-Key`; body `planCode`, `interval` (`MONTHLY`/`ANNUAL`) | `200 {checkoutUrl}` (must be `https://checkout.paystack.com/...`) | `503 Billing unavailable`; `400 Invalid plan selection` / `Pricing unavailable`; `409 Finish or reconcile the pending checkout` / `Use Schedule downgrade...` / `A plan change is already scheduled` |
| POST | `/billing/cancel` | Session, `BillingRateLimit` | `Idempotency-Key`; body `{}` | `200 {message}` (cancels renewal; no data deleted) | `409 No active subscription` |
| POST | `/billing/plan-change` | Session, `BillingRateLimit` | `Idempotency-Key`; `planCode`, `interval` | `200 {message, effectiveAt}`; schedules a downgrade at period end | `409` usage does not fit / not renewing; `400 Choose a smaller paid plan` |
| POST | `/billing/plan-change/undo` | Session, `BillingRateLimit` | `Idempotency-Key`; `{}` | `200 {message}` | `409 No scheduled downgrade` |
| POST | `/billing/webhooks/paystack` | Webhook signature | Raw Paystack JSON (max 256 KiB), header `x-paystack-signature` (128 hex) | `200 {received:true}` | `401 Invalid webhook`; `400 Invalid event` |

Webhook processing is idempotent: the event key is `<event>:<sha of raw body>` stored in
`billing_webhook_events`; duplicates return `{received:true}` without reprocessing. Handled
events: `charge.success` (verifies with Paystack before settling), `invoice.update`,
`invoice.payment_failed`, `subscription.disable`, `subscription.not_renew`. Entitlement
changes only come from verified server-side events and reconciliation, never from the client.

### 4.8 Private beta

`apps/api/src/beta/module.ts`, `service.ts`.

| Method | Path | Auth | Body | Success | Notable errors |
| --- | --- | --- | --- | --- | --- |
| POST | `/beta/redeem` | Public (rate-limited as auth) | `email`, `password`, `capability` (43-char invite token) | `202` generic message. Creates the user in `INVITED` state and emails a verification link if the invite matches | `403 Private beta unavailable`; `503` registration switch |
| POST | `/beta/errors` | Session (beta account) | arbitrary small object; stored with `code:"CLIENT_CRASH"`, `service:"web"` | `202` | 403 |
| GET | `/beta/admission` | Session, `ACTIVE_BETA` | none | `{RESTORE_BETA_ACCEPTED, REAL_MEDIA_BETA_ACCEPTED, PAYMENTS_BETA_ACCEPTED, FREE_UP_SPACE_BETA_ACCEPTED, ...}`; real media is also false if storage unhealthy or the account is full | `403 Beta account approval required` |
| GET | `/beta/status` | Session | none | `{state, emailVerified, acknowledged, notices:{privacy,terms}|null}` | 401 |
| POST | `/beta/acknowledge` | Session | `privacy: true`, `terms: true` | `201 {state}` | `400 Explicit acknowledgments required`; `409 Verification required` |
| POST | `/beta/feedback` | Session, beta account | `category` (`BACKUP`/`RESTORE`/`ACCOUNT`/`OTHER`), `message` (<= 2000, no URLs/tokens/object keys), optional `appVersion` (<= 32) | `202 {id}` | `400 Remove secrets, links and media details`; `409 Feedback daily limit` |

### 4.9 Privacy: deletion and export

`apps/api/src/hardening/operations.ts` (`PrivacyController`), `hardening/privacy.ts`,
`lifecycle/service.ts`, `lifecycle/exports.ts`.

| Method | Path | Auth | Body | Success | Notable errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/privacy/deletion/availability` | Session | none | `{enabled, cooldownSeconds}`. Enabled only if `ACCOUNT_DELETION_ENABLED=true`, lifecycle execution is on, production approval is present, and the `account_deletion` and `worker_privacy` switches are open | 401 |
| POST | `/privacy/deletion` | Session | `password`, `confirmation: "DELETE MY ACCOUNT"`, optional `idempotencyKey` | `202 {requestId, state:"COOLDOWN", notBefore, cancellationToken}`. Disables the account, revokes all sessions, cancels renewal, enqueues `ACCOUNT_DELETE` | `403 Deletion policy pending`; `401 Reauthentication required`; `400 Explicit confirmation required` |
| POST | `/privacy/deletion/cancel` | Capability | `requestId`, `cancellationToken`, optional `password`, `confirmation` | `200 {state:"CANCELLED", message}` | `401 Request unavailable`; `409 Cancellation window closed` / `Account requires support review` |
| POST | `/privacy/deletion/status` | Capability | `requestId`, `cancellationToken` | `200 {requestId, state, notBefore, startedAt, completedAt}`; `state` may be `PAUSED` or `REQUIRES_SUPPORT` | 401 |
| POST | `/privacy/export` | Session | `password` | `202 {exportId, state:"PENDING"}` | `401 Reauthentication required`; `409 Export already pending` (3 active max) |
| GET | `/privacy/exports` | Session | none | `{items:[{exportId, state, createdAt, expiresAt}]}` (20 latest) | 401 |
| GET | `/privacy/exports/:id` | Session | none | `{state, manifest, data}` | `404 Export unavailable`; `409 Export integrity unavailable` |
| GET | `/privacy/exports/:id/manifest` | Session | none | `{state:"READY", manifest}` | 404 |
| POST | `/privacy/exports/:id/chunks/:sequence/authorize` | Session | none | `{capability, expiresAt, sha256, itemCount, sequence}` | 403 |
| POST | `/privacy/exports/:id/chunks/:sequence/download` | Session | `capability` | `{schemaVersion:2, category, sequence, sha256, ndjson}` | `409 Export integrity unavailable` |

Exports are encrypted account **metadata** in NDJSON chunks (key `PRIVACY_EXPORT_KEY`),
not media. Original files are downloaded through the asset download endpoints.

### 4.10 Staff console (`/internal`)

`apps/api/src/admin/controller.ts`, `service.ts`, `guard.ts`, `policy.ts`. All routes:
`AdminRateLimit`; all except `login` and `auth/challenge` require **Staff**. Mutations
need `Idempotency-Key` and a `reason` (section 2.3). Permission in brackets.

| Method | Path | Body / query | Response / effect |
| --- | --- | --- | --- |
| POST | `/internal/login` | `email`, `password`, `challengeId`, `assertion` (WebAuthn), optional `otp` | `{sessionToken, expiresAt, sessionId, admin}` (15 min) |
| POST | `/internal/auth/challenge` | `email`, `password` | WebAuthn request options `{allowCredentials, challengeId, challenge, rpId, userVerification:"required", timeout:120000}` |
| GET | `/internal/me` | none | Staff profile [overview] |
| POST | `/internal/logout` | none | Revokes staff session |
| GET | `/internal/overview` | none | Aggregate counts incl. active/stale/abandoned multipart [overview] |
| GET | `/internal/storage` | none | Same handler as overview [overview] |
| GET | `/internal/system` | none | System/health info [system] |
| GET | `/internal/security` | none | Security event summary [security] |
| GET | `/internal/users` | `email` or `userId` (one only), `limit`, `cursor`. `SUPPORT` must give an exact lookup | Paged users [users] |
| GET | `/internal/users/:id` | none | One account [users] |
| POST | `/internal/users/:id/status` | `reason`, `status` (`ACTIVE`/`DISABLED`) | Refuses when privacy lifecycle is not `ACTIVE` [account] |
| POST | `/internal/users/:id/quota` | `reason`, `quotaBytes` (0 - 10 TiB), optional `expiresAt` | Manual entitlement override; refuses below protected + reserved bytes [quota] |
| POST | `/internal/users/:id/sessions/revoke` | `reason` | Revoke all customer sessions [sessions] |
| POST | `/internal/users/:id/:kind/:target/revoke` | `reason`; `kind` = `sessions` or `devices` | Revoke one session or device [sessions] |
| GET | `/internal/uploads` | `userId`, `limit`, `cursor` (`SUPPORT` must give `userId`) | Upload sessions [uploads] |
| POST | `/internal/uploads/:id/retry` | `reason` | Queues an audited verification retry (`internal_upload_jobs`, kind `VERIFY`) [retry] |
| POST | `/internal/uploads/:id/abort` | `reason` | Queues an audited abort of an expired incomplete multipart upload [abort] |
| GET | `/internal/devices` | `userId`, `limit`, `cursor` | Devices [devices] |
| GET | `/internal/audit` | `limit`, `cursor` | Staff audit log [audit] |
| GET | `/internal/admins` | `limit`, `cursor` | Staff list [admins] |
| POST | `/internal/admins` | `reason`, `email`, `password`, `role` | Create staff [admins] |
| POST | `/internal/admins/:id` | `reason`, any of `role`, `status`, `revokeSessions:true` | Change staff; self-changes and removing the last active `SUPERADMIN` are refused [admins] |

### 4.11 Staff billing, beta, lifecycle and operations

| Method | Path | Guards | Body | Effect |
| --- | --- | --- | --- | --- |
| GET | `/internal/billing` | Staff [admins], `AdminRateLimit` | none | Billing metrics, distribution, revenue, estimates, storage cost estimate |
| GET | `/internal/billing/accounts` | Staff [admins] | `state` (`PAST_DUE`/`GRACE_PERIOD`/`OVER_QUOTA`), `limit`, `cursor` | Paged accounts |
| GET | `/internal/billing/users/:id` | Staff [admins] | none | Entitlement, subscription, customer reference, last 20 transactions |
| POST | `/internal/billing/users/:id/reconcile` | Staff [admins] | `Idempotency-Key`, `reason` | Audited, then reconciles the user with Paystack |
| GET | `/internal/beta/dashboard` | Staff [users], role `SUPERADMIN` or `SUPPORT`, `BETA_ALLOW_SUPPORT_TOOLS=true`; production also needs the `STAFF_MFA` gate | none | Beta state counts, worker heartbeat, switches, usage, gates |
| GET | `/internal/beta/invites` | same | none | Latest 100 invites |
| POST | `/internal/beta/invites` | same | `email`, `reason:"SUPPORT_REQUEST"` | `{id, capability, expiresInDays:7}`. Limited by `BETA_MAX_USERS` |
| POST | `/internal/beta/invites/:id/revoke` | same | none | `{status:"REVOKED"}` |
| POST | `/internal/beta/accounts/:id` | same | `state` (`ACTIVE_BETA`/`SUSPENDED_BETA`/`EXITED_BETA`), `reason` (`SUPPORT_REQUEST`/`SECURITY_INCIDENT`) | `{state, mediaPreserved:true}` |
| POST | `/internal/beta/switch` | Staff with the `admins` permission (so `SUPERADMIN` only), `BETA_ALLOW_SUPPORT_TOOLS` | `name`, `blocked` (bool), `reason:"SECURITY_INCIDENT"` | Flips a kill switch |
| GET | `/internal/operations/metrics` | Staff [system] | none | Observability metrics |
| GET | `/internal/operations/jobs` | Staff [system] | none | `durable_jobs` counts by kind and state |
| GET | `/internal/lifecycle/metrics` | Staff, `AdminRateLimit` | none | Lifecycle aggregate |
| GET | `/internal/lifecycle/accounts/:user` | Staff [users] | none | Lifecycle state, last 5 deletion requests, holds, manifest item counts |
| POST | `/internal/lifecycle/accounts/:user/retry` | Staff [account] | `requestId`, `reasonCode:"INCIDENT_RESPONSE"`, `idempotencyKey` | Re-queues a scoped deletion retry |
| POST | `/internal/lifecycle/accounts/:user/holds` | Staff [account] | Place: `kind` (`LEGAL_HOLD`/`SECURITY_HOLD`), `reasonCode` (`LEGAL_REVIEW`/`SECURITY_REVIEW`/`INCIDENT_RESPONSE`), optional `idempotencyKey`. Release: `release:true`, `holdId`, `reasonCode` | `{holdId, kind}` or `{released:true}` |
| POST | `/internal/lifecycle/retention/preview` | Staff [account, exclusive] | none | Dry-run retention report |

The `/internal/beta/*` and `/internal/operations/*` controllers use `AdminGuard` but not
`AdminRateLimit`; only the global `ProductionRateGuard` limits them.

---

## 5. Web proxy route map

Browsers only call the Next.js routes in `apps/web/app/api/`. Each route forwards a fixed
allowlist to the API with the bearer from the cookie.

| Web route | Forwards to | Allowlist source | Notes |
| --- | --- | --- | --- |
| `/api/auth/[...segments]` | `/auth/register`, `/auth/login`, `/auth/logout`, `/auth/email/verify`, `/auth/email/resend`, `/auth/password/forgot`, `/auth/password/reset`, `GET /me`, `GET /sessions`, `GET /devices`, `DELETE /sessions`, `DELETE /sessions/:id`, `DELETE /devices/:id` | `apps/web/app/api/auth/[...segments]/route.ts` | Body max 16 KiB. Sets/clears the session cookie. The web login form registers a `platform:"web"` device (`apps/web/components/auth-form.tsx`). |
| `/api/control/[...segments]` | `GET /assets`, `/storage/summary`, `/backup/summary`, `/assets/:id`, `/media-manifests` (list), `/media-manifests/:id`, `/media-manifests/for-asset/:id`; `POST /assets/:id/download`, `POST /media-manifests/:id/resources/:rid/download` | `apps/web/lib/control.ts` (`controlRoute`) | POST bodies must be exactly `{}`; errors are replaced with generic messages. |
| `/api/billing/[...segments]` | `GET /billing/plans|status|subscription|history`; `POST /billing/checkout|cancel|plan-change|plan-change/undo` | `apps/web/lib/billing.ts` | Requires `Idempotency-Key` UUID v4 on POST; body max 2 KiB; checkout URL re-validated as Paystack HTTPS. |
| `/api/beta/[...segments]` | `POST /beta/redeem|acknowledge|feedback|errors`, `GET /beta/status` | `apps/web/lib/beta.ts` | Response fields are re-projected by `publicBetaResponse`. |
| `/api/privacy/[...segments]` | All `/privacy/*` routes in 4.9 | `apps/web/lib/privacy.ts` | Deletion cancel/status are sent **without** the bearer (capability only). A successful deletion request clears the cookie. |
| `/api/internal/[...segments]` | Staff routes in 4.10-4.11 | `apps/web/lib/admin.ts` (`adminRoute`) | Uses the staff cookie and `STAFF_ORIGIN`. Requires `Idempotency-Key` on POST except login/challenge/logout. |
| `GET /api/media-download/assets/:id` and `/api/media-download/manifests/:m/resources/:r` | `POST /assets/:id/download` or `POST /media-manifests/:m/resources/:r/download` | `apps/web/lib/media-download.ts` | Navigation request checked by `downloadNavigationAllowed`; responds `303` to the presigned storage URL so bytes go straight from storage to the browser. |
| `POST /api/media-preview/:id` | `GET /restore/assets/:id/preview`, `POST .../preview/authorize`, `POST .../preview/recheck` | `apps/web/lib/media-preview.ts` | Server fetches the bytes (max 32 MiB), checks size and SHA-256, rechecks the version, then returns them. Max 2 concurrent per instance. Storage URL must match `PREVIEW_STORAGE_ORIGIN`. |
| `POST /api/media-thumbnail/:id` | `GET /restore/assets/:id/thumbnail` | `apps/web/lib/media-thumbnail.ts` | Verifies JPEG markers, size and SHA-256 before returning `image/jpeg`. |

---

## 6. Shared contracts (`packages/shared`)

`packages/shared/src/index.ts` (package name `@backup/shared`, built with
`npm run build --workspace @backup/shared`) contains only:

| Export | Purpose |
| --- | --- |
| `HealthResponse`, `isHealthy(value)` | Response type of `GET /health` and a runtime check used by the web client. |
| `AssetStatus` | `QUEUED`, `UPLOADING`, `UPLOADED`, `VERIFYING`, `PROTECTED`, `FAILED`, `CANCELLED`, `EXPIRED`. |
| `AssetResponse` | `{id, mediaType, status, sizeBytes}`. |
| `CreateUploadRequest` | `{media_type, expected_size_bytes, checksum_sha256, device_id?}`. Does not include `multipart` or `library_id`, which the API accepts. |
| `isProtectedAsset(value)` | UI predicate only. The comment states it is never authority to grant protection. |

All other request/response shapes are defined inline in the API services and duplicated
in the web (`apps/web/lib/*.ts`) and iOS (`apps/ios/Packages/*`) clients. There is no
generated OpenAPI schema.

---

## 7. Known gaps before launch

- **Customer self-registration is not available in production.** `AuthService.register`
  throws `401 Customer onboarding awaits private beta approval` whenever `NODE_ENV=production`
  or beta is enabled; the only production account creation path is staff invite plus
  `POST /beta/redeem` (`apps/api/src/auth/auth.service.ts`, `apps/api/src/beta/module.ts`).
  A public launch needs an approved registration path.
- **Per-IP rate limits see the Vercel server, not the customer.** `trust proxy` is `false` and
  the web proxy does not forward the client IP, so all browser users share one IP bucket
  (`apps/api/src/main.ts`, `apps/api/src/auth/rate-limit.ts`, `apps/api/src/hardening/limiter.ts`).
  Fix is in PR #2 (`TRUST_PROXY`, `CLIENT_IP_FORWARD_SECRET`), pending merge; both env vars
  must then be set on Railway and Vercel.
- **In-memory limiters do not scale across replicas.** `AuthRateLimit`, `AdminRateLimit` and
  `BillingRateLimit` keep per-process maps (`apps/api/src/auth/rate-limit.ts`,
  `apps/api/src/admin/guard.ts`, `apps/api/src/billing/controller.ts`).
- **`/internal/beta/*` and `/internal/operations/*` lack `AdminRateLimit`**, unlike the other
  staff controllers (`apps/api/src/beta/module.ts`, `apps/api/src/hardening/operations.ts`).
- **Restore, previews and thumbnails in production depend on beta mode.** `RestoreService.gate`
  throws `Restore acceptance pending` unless beta is enabled, and `thumbnailAccess` throws
  `Thumbnail acceptance pending` in production without beta (`apps/api/src/restore/service.ts`,
  `apps/api/src/restore/thumbnail-access.ts`). A general-availability mode does not exist yet.
- **`RESTORE_ENABLED` and `COMPLEX_PHOTOS_RESTORE_ENABLED` default to `false`** in
  `.env.example` and `infrastructure/railway/environment.example`; complex (Live Photo, RAW,
  edited) restore needs format-fidelity acceptance gates that are recorded per release
  (`apps/api/src/restore/service.ts`, `complexAcceptance`). Manifest projections report
  `photosRestore: "DEVICE_ACCEPTANCE_PENDING"` (`apps/api/src/media-manifests/service.ts`).
- **Free up space is development-only**: `cleanupEnabled()` returns false whenever
  `NODE_ENV=production` (`apps/api/src/local-storage/service.ts`).
- **Account deletion depends on approval flags** (`ACCOUNT_DELETION_ENABLED`,
  `PRIVACY_RETENTION_APPROVED`, `ACCOUNT_DELETION_EXECUTION_ENABLED`); deletion is reported
  as "policy pending" otherwise (`apps/api/src/lifecycle/service.ts`, `apps/api/src/hardening/privacy.ts`).
- **No machine-readable API contract.** `packages/shared` covers only health and the asset
  status types; `CreateUploadRequest` is out of date (missing `multipart`, `library_id`).
  There is no OpenAPI document (`packages/shared/src/index.ts`).
- **Shape inconsistencies**: some POST routes return `201` (manifest create, capture, upload,
  source-changed; `POST /beta/acknowledge`; `/internal/beta/*`; lifecycle staff POSTs)
  because they lack `@HttpCode` (`apps/api/src/media-manifests/module.ts`, `apps/api/src/beta/module.ts`,
  `apps/api/src/hardening/operations.ts`). Clients must accept any 2xx.
- **Staff MFA**: production requires WebAuthn credentials per staff member; the `otp`
  field is accepted by the login validator but OTP verification was not confirmed
  (**unverified**, `apps/api/src/admin/service.ts`, `apps/api/src/hardening/staff-mfa.ts`).
- **Owner/test-only code paths remain in production code**: owner device test
  (`OWNER_DEVICE_TEST_*`, `apps/api/src/beta/owner-test.ts`), owner payment test
  (`infrastructure/railway/owner-payment-test.cjs`), owner read-only staff mode
  (`apps/api/src/admin/owner-read-only.ts`), `DEVELOPMENT_RESTORE_TEST_ASSET_ID`
  (`apps/api/src/restore/service.ts`). They are env-gated but must be confirmed off for launch.
- **Health check covers only the database**, not object storage or the worker
  (`apps/api/src/health.controller.ts`).
