# Web app (apps/web) and staff admin console

The web app is a Next.js 16 / React 19 application. It serves:

- public pages (landing, pricing, status, sign-in and account recovery, beta invitation,
  deletion request status);
- the customer control panel (overview, photos, videos, devices, sessions, account,
  billing);
- the staff operations console under `/admin`;
- a set of server-side proxy routes under `/api/*` that forward browser requests to the
  NestJS API with the session token taken from an HttpOnly cookie.

The browser never talks to the API directly and never sees the API bearer token. It also
never receives a permanent storage URL (AGENTS.md rule 5).

Before changing web code, read `apps/web/AGENTS.md`: this Next.js version has breaking
changes compared with older releases, and the matching docs are in
`node_modules/next/dist/docs/` once dependencies are installed. For example, request
middleware lives in `apps/web/proxy.ts` (exporting `proxy`), and route `params` are
Promises that must be awaited.

Versions: `apps/web/package.json` asks for `next ^16.0.0`; `package-lock.json` pins
16.3.8. PR #2 (pending merge) raises this to `^16.5.1`. `npm run build` for the web
workspace uses `next build --webpack`.

## Directory map

```
apps/web/
  app/                    App Router pages and route handlers
    (control)/            customer pages behind a session (route group, no URL segment)
    admin/                staff console pages
    api/                  proxy route handlers
  components/             React components (most pages are thin wrappers around these)
  lib/                    routing allowlists, response filters, helpers
  proxy.ts                per-request CSP nonce and no-store headers
  next.config.ts          static security headers, production config check
  test/                   unit tests (node --test via tsx)
```

## Route map

### Public pages

| URL | File | What it does |
| --- | --- | --- |
| `/` | `app/page.tsx` | Landing page. Shows "Private beta - By invitation" when `BETA_ENABLED=true` or `NODE_ENV=production`, else "Development preview". |
| `/pricing` | `app/pricing/page.tsx` | `BillingPanel view="pricing"`. Works without a session (reads `/billing/status` and `/billing/plans`). |
| `/status` | `app/status/page.tsx` (+ `loading.tsx`) | Server-side call to the API `/health` via `lib/api-status.ts`; shows Connected or Unavailable. |
| `/login` | `app/login/page.tsx` | `AuthForm mode="login"`. |
| `/register` | `app/register/page.tsx` | Shows "Invitation required" when `BETA_ENABLED=true` or `NODE_ENV=production`; otherwise `AuthForm mode="register"`. |
| `/verify-email` | `app/verify-email/page.tsx` | `AuthForm mode="verify-email"` (token read from the URL fragment, `lib/login-recovery.ts` `accountLinkToken`). |
| `/resend-verification` | `app/resend-verification/page.tsx` | `AuthForm mode="resend-verification"`. |
| `/forgot-password` | `app/forgot-password/page.tsx` | `AuthForm mode="forgot-password"`. |
| `/reset-password` | `app/reset-password/page.tsx` | `AuthForm mode="reset-password"`. |
| `/beta/invite` | `app/beta/invite/page.tsx` | Private beta redemption form. Reads `#token=` from the fragment and clears it from the address bar. |
| `/privacy/request` | `app/privacy/request/page.tsx` | Check or cancel an account deletion request using the request id and private cancellation code. |

### Customer control panel (session required)

`app/(control)/layout.tsx` runs on every customer page. It reads the session cookie, redirects
to `/login?next=<path>` if missing, calls the API `/me`, redirects to login on 401, and
otherwise wraps the page in `CustomerFrame` and a per-account `ThumbnailCacheProvider`. The
allowed `next` values are a fixed list in `lib/login-recovery.ts` (`loginDestination`).

| URL | Component | Purpose |
| --- | --- | --- |
| `/dashboard` | `ControlPlane view="dashboard"` | Storage and backup summary. |
| `/photos`, `/videos` | `ControlPlane view="photos"` / `"videos"` | Saved media library with private thumbnails (`components/photo-library.tsx`). |
| `/assets/[id]` | `ControlPlane view="asset"` | One item: details, verified preview, original download. |
| `/devices` | `ControlPlane view="devices"` | Registered devices, revoke. |
| `/sessions` | `ControlPlane view="sessions"` | Sessions, revoke one or all. |
| `/account` | `ControlPlane view="account"` | Profile, email verification, beta status and acknowledgements (`BetaAccount`), data export and deletion link (`PrivacyControls`). |
| `/account/delete` | `app/(control)/account/delete/page.tsx` + `AccountDeletion` | Account deletion request. |
| `/billing` | `BillingPanel` | Current plan, upgrade, downgrade, cancel renewal. |
| `/billing/history` | `BillingPanel view="history"` | Transactions. |
| `/billing/success` | `BillingPanel view="success"` | Paystack return page. Only says verification is in progress; grants nothing. |
| `/billing/cancel` | `BillingPanel view="cancel"` | Checkout cancelled message. |

The sidebar (`components/customer-frame.tsx`) links Overview, Photos, Videos, Devices,
Sessions, Account and shows support and privacy email links.

### Staff console (`/admin`)

`app/admin/layout.tsx` only forces dynamic rendering. Each page renders
`AdminShell section=...` (`components/admin-shell.tsx`), which reads the staff cookie,
redirects to `/admin/login` if missing or rejected, loads `/internal/me`, and checks the
section against the role (`staffSections` in `lib/admin.ts`).

| URL | Section | Renders |
| --- | --- | --- |
| `/admin/login` | | `AdminLogin`: email, password, and either a 6-digit authenticator code or an enrolled passkey (WebAuthn). |
| `/admin` | overview | `AdminPanel` |
| `/admin/users`, `/admin/users/[id]` | users / user | `AdminPanel`; account detail with status, quota, session and device revocation. SUPERADMIN also sees `AdminBilling` for the user. |
| `/admin/uploads` | uploads | `AdminPanel`; retry verification or abort expired multipart uploads. |
| `/admin/storage` | storage | `AdminPanel` (API `/internal/storage` returns the same data as overview). |
| `/admin/devices` | devices | `AdminPanel` |
| `/admin/security` | security | `AdminPanel` |
| `/admin/system` | system | `AdminPanel` |
| `/admin/audit` | audit | `AdminPanel` |
| `/admin/admins` | admins | `AdminPanel`; create staff, change role/status, revoke sessions. |
| `/admin/billing` | billing | `AdminBilling` (see [billing.md](billing.md)). |
| `/admin/lifecycle` | lifecycle | `AdminLifecycle` (see [data-lifecycle-and-privacy.md](data-lifecycle-and-privacy.md)). |
| `/admin/beta` | beta | `BetaOperations` (invites, account transitions, kill switches). |

## Proxy routes (`app/api`)

All proxy handlers share these rules:

- Paths are checked against a strict allowlist function in `lib/`; anything else is 404.
  Query strings are only allowed where listed.
- Non-GET requests must have an `Origin` equal to the configured origin
  (`sameOrigin()` in `lib/auth-proxy.ts`; `DEV_WEB_ORIGINS` adds origins only in
  development) and JSON content type. Host and X-Forwarded-Host are never trusted.
- Bodies are size-capped and must parse as a JSON object.
- The upstream call goes to `API_BASE_URL` (default `http://127.0.0.1:3001`) with
  `redirect: 'error'`, `cache: 'no-store'` and a timeout.
- The session token is added as `Authorization: Bearer` from the cookie.
- Upstream 401 clears the cookie.
- Upstream errors are mapped to fixed messages; raw upstream bodies are not passed through
  (except where noted).
- Responses carry `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`.

| Route | Methods | Allowlist / filter | Forwards to (API) | Notes |
| --- | --- | --- | --- | --- |
| `/api/auth/[...segments]` | GET, POST, DELETE | fixed map in the route file | `register`, `login`, `logout` → `/auth/*`; `email/verify`, `email/resend`, `password/forgot`, `password/reset` → `/auth/...`; `me` → `/me`; `sessions`, `devices` → `/sessions`, `/devices`; `DELETE sessions`, `sessions/:id`, `devices/:id` | Body max 16 KB. On login, `publicLogin()` validates the response, stores the token in the session cookie and returns only `user`, `sessionId`, `expiresAt`. Upstream bodies are otherwise returned as is. |
| `/api/control/[...segments]` | GET, POST | `controlRoute()` in `lib/control.ts` | `GET /assets` (`mediaType`, `limit`, `cursor`), `/storage/summary`, `/backup/summary`, `/assets/:id`, `/media-manifests` (`limit`, `cursor`), `/media-manifests/:id`, `/media-manifests/for-asset/:id`; `POST /assets/:id/download`, `/media-manifests/:m/resources/:r/download` | POST body must be `{}`; the proxy sends `{}` upstream. |
| `/api/billing/[...segments]` | GET, POST | `billingRoute()` in `lib/billing.ts` | `GET /billing/plans`, `/status`, `/subscription`, `/history`; `POST /billing/checkout`, `/cancel`, `/plan-change`, `/plan-change/undo` | `plans` and `status` work without a session. POST needs a UUIDv4 `Idempotency-Key`, body max 2 KB. Six specific downgrade messages pass through; checkout URL must pass `safePaymentUrl()` (only `https://checkout.paystack.com`). |
| `/api/privacy/[...segments]` | GET, POST | `privacyRoute()` in `lib/privacy.ts` | `GET /privacy/deletion/availability`, `/privacy/exports`, `/privacy/exports/:id`, `/privacy/exports/:id/manifest`; `POST /privacy/deletion`, `/deletion/cancel`, `/deletion/status`, `/export`, `/exports/:id/chunks/:n/authorize`, `/exports/:id/chunks/:n/download` | `deletion/cancel` and `deletion/status` are public (no bearer sent). Responses are re-shaped by `publicPrivacyResult()`. A successful deletion request clears the session cookie. 401 clears the cookie only for plain GETs (`privacyFailureClearsSession`), so a wrong password does not sign the user out. |
| `/api/beta/[...segments]` | GET, POST | `betaRoute()` in `lib/beta.ts` | `POST /beta/redeem`, `/acknowledge`, `/feedback`, `/errors`; `GET /beta/status` | `redeem` is public. Responses are re-shaped by `publicBetaResponse()`; redeem always returns the same generic message. Body max 8 KB. |
| `/api/internal/[...segments]` | GET, POST | `adminRoute()` in `lib/admin.ts` | `/internal/*` (see below) | Uses the staff cookie. POST origin must equal `STAFF_ORIGIN` (falls back to `INTERNAL_WEB_ORIGIN`, then `WEB_ORIGIN`). Every POST except `login`, `auth/challenge`, `logout` needs a UUIDv4 `Idempotency-Key`. Login response is validated by `publicStaffLogin()` and the token stored in the staff cookie. |
| `/api/media-download/[...segments]` | GET | `upstreamDownloadPath()` in `lib/media-download.ts` | `POST /assets/:id/download` or `/media-manifests/:m/resources/:r/download` | Browser navigation endpoint. Refuses cross-site navigations (`Sec-Fetch-Site`/`Referer`). Gets a fresh short-lived grant, checks it targets `PREVIEW_STORAGE_ORIGIN` (default the B2 `eu-central-003` S3 endpoint) with a TTL of at most 61 s, and answers `303` to it. File bytes go straight from storage to the browser. Errors return a small fixed HTML page with its own strict CSP. |
| `/api/media-preview/[id]` | POST | id must be a UUID, body `{}` | `/restore/assets/:id/preview`, `/preview/authorize`, `/preview/recheck` (`lib/media-preview.ts`) | Fetches a verified display resource (max 32 MB) from private storage, checks size, SHA-256 and file signature (JPEG, PNG, GIF, WebP, AVIF, MP4, QuickTime), and returns the bytes. At most 2 concurrent previews per server process; `maxDuration` 60 s. |
| `/api/media-thumbnail/[id]` | POST | body must be exactly `{}` | `GET /restore/assets/:id/thumbnail` (`lib/media-thumbnail.ts`) | Validates a JPEG of at most 240x240 px and 40 KB with matching SHA-256, returns `image/jpeg`. |

### Internal (staff) proxy allowlist

`adminRoute()` allows exactly:

- GET: `me`, `overview`, `storage`, `system`, `security`, `users` (`email`, `userId`,
  `limit`, `cursor`), `uploads` and `devices` (`userId`, `limit`, `cursor`), `audit`, `admins`,
  `billing` (`limit`, `cursor`), `billing/accounts` (`state`, `limit`, `cursor`),
  `billing/users/:id`, `users/:id`, `operations/metrics`, `operations/jobs`,
  `lifecycle/metrics`, `lifecycle/accounts/:id`, `beta/dashboard`, `beta/invites`.
- POST: `login`, `auth/challenge`, `logout`, `admins`, `admins/:id`, `users/:id/status`,
  `users/:id/quota`, `users/:id/sessions/revoke`, `users/:id/sessions/:sid/revoke`,
  `users/:id/devices/:did/revoke`, `uploads/:id/retry`, `uploads/:id/abort`,
  `billing/users/:id/reconcile`, `lifecycle/retention/preview`,
  `lifecycle/accounts/:id/holds`, `lifecycle/accounts/:id/retry`, `beta/invites`,
  `beta/invites/:id/revoke`, `beta/accounts/:id`, `beta/switch`.

`operations/metrics` and `operations/jobs` are allowed by the proxy but no component calls
them (verified by search).

## lib/ modules

| Module | Purpose |
| --- | --- |
| `auth-proxy.ts` | Session cookie name and options, `sameOrigin()`, `publicLogin()` response filter. |
| `admin.ts` | Staff cookie name, roles, `adminRoute()` allowlist, `publicStaffLogin()`, role-to-section map, owner read-only section filter, `staffCanMutate()`, approved reasons list. |
| `api-status.ts` | Health check used by `/status`. |
| `approved-prices.ts` | Owner-approved NGN display catalogue. |
| `billing.ts` | `billingRoute()`, `safePaymentUrl()`, money and byte formatting, `displayPlans()`, `planPrice()`. |
| `beta.ts` | `betaRoute()`, `publicBetaResponse()`. |
| `control.ts` | Types for assets/devices/sessions, `controlRoute()`, `safeDownload()` grant check, `controlRequest()` browser helper, `emptyAuthorizationBody()`. |
| `privacy.ts` | `privacyRoute()`, `publicPrivacyResult()`, `privacyFailureClearsSession()`. |
| `deletion.ts` | Labels and date formatting for deletion states and cooling-off. |
| `export-download.ts` | Browser-side verification of export manifests and chunks (hashes, counts, categories). |
| `browser-save.ts` | Triggers a file save from a Blob without claiming it completed. |
| `library-snapshot.ts` | In-memory cache (30 min, max 300 items) of the first photos/videos page. |
| `login-recovery.ts` | Allowed post-login destinations, browser device id in `localStorage` (`backup_device_id`), token from URL fragment, sign-in path helper. |
| `media-download.ts` | Original-download path mapping, navigation check, grant fetch and storage-origin check. |
| `media-preview.ts` | Verified preview loader (proof, authorize, fetch, recheck, hash and signature checks). |
| `media-thumbnail.ts` | Saved thumbnail loader and validation. |
| `thumbnail-cache.ts` | Per-account in-memory thumbnail cache (max 128 entries / 5 MB, limited concurrency, retry backoff). No disk persistence. |
| `production-config.ts` | `validateWebConfiguration()` (below). |
| `security.ts` | `securityPolicy()` CSP builder. |
| `client-ip.ts` | Added by PR #2 (pending merge); see below. |

## Cookies and sessions

| Cookie | Name in production | Name elsewhere | Set by |
| --- | --- | --- | --- |
| Customer session | `__Host-backup_session` | `backup_session` | `/api/auth/login` |
| Staff session | `__Host-backup_staff` | `backup_staff` | `/api/internal/login` |

Both use `cookieOptions()`: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure` when
`NODE_ENV=production`, and an expiry equal to the API session expiry. The `__Host-` prefix
means the cookie is bound to the exact host and cannot be set by a subdomain. The cookie value
is the opaque 43-character API session token; the browser cannot read it.

Customer session lifetime and rotation are set by the API (see the auth code). Staff sessions
are 15 minutes, expire after 5 minutes idle, and in production need an MFA verification in the
last 5 minutes for exclusive (mutating) operations (`AdminService.authorize()` and `login()` in
`apps/api/src/admin/service.ts`).

The staff console is meant to be served on its own origin (`STAFF_ORIGIN`, for example
`staff-staging.<domain>` in `infrastructure/vercel/staging.env.example`). Staff POSTs are only
accepted from that origin, and the staff cookie is host-only, so it is never sent to the
customer host. The `/admin` pages are still part of the same deployment and are reachable on
the customer host, where they show the login form but cannot complete a sign-in.

## Security headers and CSP

Static headers from `next.config.ts` on every path:

| Header | Value |
| --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (production only) |
| `Referrer-Policy` | `no-referrer` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` |

`poweredByHeader` is off and incoming request logging is disabled.

Per-request headers from `proxy.ts` (all paths except `_next/static`, `_next/image`,
`favicon.ico`):

- a fresh nonce, passed to the app as `x-nonce`;
- `x-login-return` set to the path, used by the control layout to build the login redirect;
- `Content-Security-Policy` from `securityPolicy()` in `lib/security.ts`:

```
default-src 'self'; script-src 'self' 'nonce-<nonce>' 'strict-dynamic' ['unsafe-eval' outside production];
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self';
connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

- `Cache-Control: private, no-store`.

`connect-src 'self'` works because the browser only talks to the web origin; media bytes for
previews and thumbnails come through the proxies, and original downloads are top-level
navigations (a 303 redirect), which CSP `connect-src` does not govern.

PR #2 (pending merge) adds `images: { unoptimized: true }` to `next.config.ts`, which removes
the `/_next/image` optimizer endpoint (the app does not use `next/image`).

## Production configuration check

`next.config.ts` calls `validateWebConfiguration()` (`lib/production-config.ts`) during
`next build` and `next start`. It fails the build or start unless:

- `APP_ENV` is `staging` or `production` (an unset value is treated as `production`);
- `WEB_ORIGIN`, `STAFF_ORIGIN` and `API_BASE_URL` are set, HTTPS, not localhost, and have no
  credentials, path, query or fragment;
- `SECURE_COOKIES=true` and `ADMIN_MFA_REQUIRED=true`;
- `ENABLE_FREE_UP_SPACE`, `DISPOSABLE_CLEANUP_CONTEXT`, `ALLOW_ADMIN_BOOTSTRAP`,
  `DEBUG_ENDPOINTS_ENABLED`, `MOCK_BILLING_ENABLED`, `ALLOW_LIVE_STORAGE_TESTS` and
  `DEV_PHOTOKIT_ENABLED` are unset or `false`.

In development (`next dev`) the root `.env` is loaded with `process.loadEnvFile`.

Web environment variables:

| Variable | Used for |
| --- | --- |
| `API_BASE_URL` | All upstream API calls (server side only). |
| `WEB_ORIGIN` | Same-origin check for customer POSTs and download navigation. |
| `STAFF_ORIGIN` | Same-origin check for staff POSTs. `INTERNAL_WEB_ORIGIN` is an optional fallback. |
| `PREVIEW_STORAGE_ORIGIN` | Allowed origin for storage grants used by preview and download. |
| `APP_ENV`, `SECURE_COOKIES`, `ADMIN_MFA_REQUIRED` | Production config check. |
| `BETA_ENABLED` | Landing page label and `/register` behaviour. |
| `DEV_WEB_ORIGINS` | Extra allowed origins in development only. |
| `CLIENT_IP_FORWARD_SECRET` | PR #2 (pending merge). |

Vercel settings are listed in `infrastructure/vercel/staging.env.example` and
`infrastructure/vercel/README.md`. Only non-secret settings belong in Vercel today; PR #2
adds the shared `CLIENT_IP_FORWARD_SECRET` as a Vercel secret.

## Client IP forwarding (added by PR #2, pending merge)

Without this change the API sees every web request as coming from the Vercel server, so
per-IP rate limits apply to everyone together. PR #2 adds `apps/web/lib/client-ip.ts`:

- `requestClientIp()` takes the first address from `x-real-ip` or `x-forwarded-for` (set by
  Vercel).
- `clientIpHeaders()` signs it: header `X-Acloud-Client-IP: <ip>;<unix seconds>;<HMAC-SHA256
  hex of "ip\ntimestamp">` using `CLIENT_IP_FORWARD_SECRET` (32+ characters, same value on
  Railway and Vercel). Without the secret nothing is sent.
- `apiFetcher()` wraps `fetch` and adds the header only for requests to the `API_BASE_URL`
  origin, never to storage.

Every proxy route and the server-side `/me` calls switch to `apiFetcher(request.headers)`.
On the API side the PR adds `TRUST_PROXY` (`false` or a hop count 1-3; `true` is refused) and
verifies the signed header.

## Staff admin console

### Enabling it

`enabled()` in `apps/api/src/admin/policy.ts`: staff endpoints exist only when
`INTERNAL_ADMIN_ENABLED=true` and either `NODE_ENV` is `development`/`test`, or
`NODE_ENV=production` with `ADMIN_MFA_REQUIRED=true`. API start-up in staging/production also
requires `ADMIN_MFA_REQUIRED=true`, `MFA_ENCRYPTION_KEY` (64 hex chars), `STAFF_ORIGIN` and a
`STAFF_RP_ID` equal to the staff origin's hostname (`apps/api/src/hardening/config.ts`).

On staging with beta mode off, the beta guard additionally requires the `STAFF_MFA` acceptance
gate for every `/internal/*` request, unless the owner read-only console is configured
(`apps/api/src/beta/module.ts`). In beta mode the same gate applies in production runtime, and
staff POSTs (other than login/logout/switch) need the `admin_mutation` switch open.

### Roles and permissions

From `apps/api/src/admin/policy.ts`:

| Permission | SUPERADMIN | SUPPORT | READ_ONLY_OPS |
| --- | :-: | :-: | :-: |
| overview, security, system | yes | yes | yes |
| users, uploads, devices, audit, sessions, retry | yes | yes | no |
| account, quota, admins, abort | yes | no | no |

Console sections per role (`adminSections` in `apps/web/lib/admin.ts`):

| Role | Sections |
| --- | --- |
| SUPERADMIN | lifecycle, beta, overview, users, uploads, storage, devices, security, system, audit, admins, billing |
| SUPPORT | lifecycle, beta, overview, users, uploads, storage, devices, security, system, audit |
| READ_ONLY_OPS | lifecycle, overview, storage, security, system |

The UI filter is a convenience; the API checks every request (`AdminService.authorize()` runs
`permit(role, permission)`).

Every staff mutation goes through `AdminService.operate()`:

- requires an approved reason: `SUPPORT_REQUEST`, `SECURITY_INCIDENT`, `DEVELOPMENT_QUOTA`
  or `STAFF_ACCESS_REVIEW`;
- requires a UUID `Idempotency-Key`; a replay with a different request hash is rejected;
- takes an exclusive lock and re-authorizes;
- writes `internal_admin_audit` with before/after summaries (mirrored to `security_audit`);
- records `ADMIN_PERMISSION_DENIED` security events on refusal.

Rules worth knowing: staff cannot change their own access; the last active SUPERADMIN cannot
be demoted or disabled; changing a staff member revokes their sessions; account status changes
are refused while a privacy lifecycle is in progress; manual quota cannot be set below current
usage or above 10 TiB.

`AdminRateLimit` (`apps/api/src/admin/guard.ts`) limits per IP and per identity: login 10/min
per IP and 5/min per email; otherwise 120/min per IP and per admin 10 mutations, 20 user
lookups or 60 reads per minute. It is in-memory per process and records
`ADMIN_RATE_LIMIT` events.

### Staff MFA

`apps/api/src/hardening/staff-mfa.ts`:

- **TOTP**: 6 digits, 30 s step, one step of drift either way. Secrets are stored encrypted
  (AES-256-GCM with `MFA_ENCRYPTION_KEY`, the admin id as associated data). A used step is
  remembered (`last_step`) so a code cannot be replayed.
- **Passkeys**: ES256 (P-256) only. `POST /internal/auth/challenge` (after a correct password)
  returns a 2 minute challenge, the allowed credential ids and `STAFF_RP_ID`. The verifier
  checks type `webauthn.get`, origin equals `STAFF_ORIGIN`, not cross-origin, the challenge
  hash, the RP id hash, user-present and user-verified flags, a strictly increasing sign
  counter, and the signature.
- If an admin has no credentials, login fails in production or when `ADMIN_MFA_REQUIRED=true`.
- There is no browser enrollment endpoint.

Enrollment, revocation and recovery are done offline with `scripts/staff-authenticator.mjs`
by an operator with direct database access:

```sh
node scripts/staff-authenticator.mjs --request-stdin --apply < request.json
```

The JSON must contain `adminId`, `operatorId`, `approverId` (two different active
SUPERADMINs), `approvalTicket` (UUID), `action` (`ENROLL`, `REVOKE` or `RECOVER`) and, for
enrollment, either `kind: "TOTP"` with `secretHex` and a current `confirmationCode`, or
`kind: "PASSKEY"` with `credentialKey`, an EC P-256 public JWK and
`registrationEvidenceApproved: true`. `REVOKE` and `RECOVER` revoke all existing credentials.
All of the admin's sessions are revoked and a `security_audit` row is written. In production
the script requires `sslmode=verify-full` and `DATABASE_CA_FILE`. It needs the API built
(`apps/api/dist`).

### Owner read-only console

`apps/api/src/admin/owner-read-only.ts` lets the initial owner look at the console on staging
before the `STAFF_MFA` gate has been accepted. Historical detail:
[docs/OWNER_READ_ONLY_CONSOLE.md](../OWNER_READ_ONLY_CONSOLE.md).

- Enabled by `STAFF_OWNER_READ_ONLY_ENABLED=true`; refuses to start unless
  `NODE_ENV=production`, `APP_ENV=staging`, `BETA_ENABLED=false`,
  `INTERNAL_ADMIN_ENABLED=true`, `ADMIN_MFA_REQUIRED=true`, a UUIDv4
  `STAFF_OWNER_READ_ONLY_ADMIN_ID` and a UTC `STAFF_OWNER_READ_ONLY_EXPIRES_AT` no more than 30
  days ahead.
- Only that admin, only as an active SUPERADMIN with an unrevoked credential, may sign in
  (password plus MFA still required).
- Only these requests are allowed: `GET /internal/me`, `overview`, `storage`, `system`,
  `security`, `users`, `users/:id`, `uploads`, `devices`, `audit`, plus login, challenge and
  logout. Everything else is "Owner console is read-only", enforced both in the global guard
  and in `AdminService.authorize()`.
- After expiry, staff access is denied but the API still starts.
- The web console hides other sections and mutation controls (`staffSections`,
  `staffCanMutate` in `lib/admin.ts`).

## Tests

`apps/web/test/*.test.ts(x)` run with `npm test --workspace @backup/web` (tsx + node test
runner). They cover the proxies and allowlists (`auth-proxy`, `control`, `admin`, `beta`,
`billing`, `privacy`), media download/preview/thumbnail validation, export verification,
thumbnail cache, login recovery, owner read-only UI, account deletion and recovery UI, and
`deployment-config.test.ts` for the production config check.

## Known gaps before launch

- **The public site is still in private-beta mode.** In production the landing page always
  says "Private beta - By invitation" and `/register` always says "Invitation required", so
  there is no public sign-up path, while API beta mode is refused in `APP_ENV=production`
  (`apps/web/app/page.tsx`, `apps/web/app/register/page.tsx`, `apps/api/src/beta/config.ts`).
- **No privacy policy or terms pages.** The web app has no `/privacy` or `/terms` page; beta
  notices are external URLs from config, and the notice text is still a draft
  (`apps/web/app`, `apps/api/src/beta/config.ts`, `docs/BETA_PRIVACY_NOTICE_DRAFT.md`).
- **Staff console on staging depends on an acceptance record or the owner preview.** Without
  a PASS `STAFF_MFA` gate in `beta_acceptance`, all `/internal/*` requests on staging are
  refused except the time-limited owner read-only mode (`apps/api/src/beta/module.ts`,
  `apps/api/src/admin/owner-read-only.ts`). The staging Vercel example has
  `INTERNAL_ADMIN_ENABLED=false` (`infrastructure/vercel/staging.env.example`).
- **First SUPERADMIN bootstrap is undocumented in code.** Staff can only be created by an
  existing SUPERADMIN, `ALLOW_ADMIN_BOOTSTRAP` must be false and is not read anywhere else, and
  MFA enrollment needs two distinct active SUPERADMINs; the initial rows must be inserted by an
  operator (procedure unverified) (`apps/api/src/admin/service.ts` `createAdmin()`,
  `scripts/staff-authenticator.mjs`).
- **Passkey enrollment is manual.** No WebAuthn registration flow exists; operators must
  verify attestation out of band (`apps/api/src/hardening/staff-mfa.ts`,
  `scripts/staff-authenticator.mjs`).
- **Rate limits are per process.** Billing, admin and media-preview concurrency limits are
  in-memory; Vercel and multiple API instances do not share them
  (`apps/api/src/admin/guard.ts`, `apps/web/app/api/media-preview/[id]/route.ts`).
- **Per-IP API rate limiting sees only the Vercel server** until PR #2 is merged and
  `CLIENT_IP_FORWARD_SECRET`/`TRUST_PROXY` are configured on both sides (PR #2,
  `apps/api/src/main.ts` sets `trust proxy` to false today).
- **Next.js upgrade and image optimizer removal are pending** in PR #2 (lock file pins
  16.3.8) (`package-lock.json`, `apps/web/next.config.ts`).
- **Operations metrics and job views are not in the UI.** The proxy allows
  `operations/metrics` and `operations/jobs` but no component uses them
  (`apps/web/lib/admin.ts`, `apps/web/components`).
- **`/internal/storage` is a placeholder** returning the same data as overview
  (`apps/api/src/admin/controller.ts`).
- **Support contact is plain email** (`mailto:` links in `apps/web/components/brand.tsx` and
  `customer-frame.tsx`); there is no in-app support or ticketing.
- **`SECURE_COOKIES` is validated but not used** to set the cookie flag; `Secure` follows
  `NODE_ENV` only (`apps/web/lib/production-config.ts`, `apps/web/lib/auth-proxy.ts`).
- **Default `PREVIEW_STORAGE_ORIGIN` is hard-coded** to one B2 region; production must set it
  explicitly if the bucket region differs
  (`apps/web/app/api/media-download/[...segments]/route.ts`,
  `apps/web/app/api/media-preview/[id]/route.ts`).
