# ACL-005 — Production launch admission

Status: **Approved by the owner on 10 December 2026** ("begin fixing it all").
Implemented on the same branch; see "Implementation notes" at the end.

## Problem

Customers cannot join Acloud outside the private beta, and the private beta can
only run on staging:

- `AuthService.register` rejects every call when `NODE_ENV=production`
  (apps/api/src/auth/auth.service.ts).
- `CUSTOMER_REGISTRATION_ENABLED` is a forbidden flag in staging/production
  (apps/api/src/hardening/config.ts).
- `betaConfiguration` throws "Beta must use isolated staging" when
  `APP_ENV=production` (apps/api/src/beta/config.ts).

The gates, kill switches, invites, notice acknowledgement and admission audit
built for the beta are sound. ACL-005 reuses them for a separate production
environment instead of loosening the staging beta (AGENTS.md rule 22).

## Goals

1. A production deployment (`APP_ENV=production`) that accepts real customers.
2. Open public sign-up from day one (owner decision, 10 December 2026), with
   an emergency `registration` kill switch and an optional account cap.
3. Customers accept the current published privacy notice and terms before any
   backup, with the accepted version recorded.
4. Production stays closed until every required launch gate is PASS for the
   exact production environment and release.
5. No weakening of any existing data-safety rule, staging isolation or test.

## Non-goals

- Apple in-app purchase. Owner decision (10 December 2026): storage is sold
  only on the website through Paystack and the iOS app stays free with no
  payment code (AGENTS.md rule 17).
- Free Up Space / any device-original removal.
- Enabling account deletion or retention execution. This spec only requires
  that the gates for them exist; they open separately once the retention policy
  is approved.
- Migrating staging accounts or media into production. Beta testers re-register.

## Configuration

New variables, read only when `APP_ENV=production`:

| Variable | Values | Meaning |
| --- | --- | --- |
| `LAUNCH_ENABLED` | `true`/`false` (default false) | Master switch. False = API serves health/admin only; sign-up and uploads refused. |
| `LAUNCH_ENVIRONMENT_ID` | UUID | Binds acceptance evidence to this environment (like `BETA_ENVIRONMENT_ID`). |
| `LAUNCH_RELEASE_ID` | UUID | Binds acceptance evidence to this release. |
| `LAUNCH_ADMISSION` | `OPEN` (launch value) or `INVITE` | OPEN lets anyone register. INVITE (kept for emergencies) requires a redeemed invite. |
| `LAUNCH_MAX_ACCOUNTS` | empty (no cap) or 1–10,000,000 | Optional hard cap on non-deleted customer accounts, checked in the registration transaction. Empty at launch. |
| `LAUNCH_NOTICE_VERSION` | `YYYY-MM-DD` | Version of the published privacy notice and terms customers must accept. |
| `LAUNCH_PRIVACY_URL`, `LAUNCH_TERMS_URL` | HTTPS, same origin as `WEB_ORIGIN` | Published notices; validated like `noticeURLs()`. |

Existing limits (`MAX_USER_STORAGE_BYTES`, `MAX_ACTIVE_DEVICES`,
`MAX_DAILY_UPLOAD_BYTES`, etc.) keep their current meaning in production.

Startup must fail when:

- `LAUNCH_ENABLED=true` with any `BETA_*` exposure flag set, a staging bucket or
  database, a non-`LIVE` Paystack environment while billing is on, or a missing
  notice URL/version.
- `STORAGE_ENVIRONMENT` is not `production` or the bucket name matches the
  staging bucket (existing storage-config check, kept).

## Gates

Production reuses `beta_environment`, `beta_acceptance` and
`beta_admission_audit` keyed by `LAUNCH_ENVIRONMENT_ID`/`LAUNCH_RELEASE_ID`.
A new migration renames nothing; it adds a `scope` column (`BETA`/`LAUNCH`,
default `BETA`) so evidence cannot cross between the two.

Required before `LAUNCH_ENABLED` can serve customers:

- Existing mandatory gates: INFRASTRUCTURE, HOSTED_API, HOSTED_DB, EMAIL,
  WORKERS, BACKUP, ALERTS, AUDIT, STAFF_MFA, SECURITY_REVIEW, LEGAL.
- Real media: B2, NATIVE_CONNECTOR, IPHONE, DISTRIBUTION.
- When billing is on: PAYSTACK, APPROVED_PRICES, BILLING_REVIEW, WEBHOOK,
  BILLING_WORKER, PAYMENT_SUPPORT — with LIVE keys and LIVE price rows.
- New: SUPPORT (support inbox, privacy-request process and incident runbook
  exist and are staffed), DELETION (hosted account deletion drill passed on a
  disposable production account, deletion ledger independently backed up),
  NDPA (operator registration and DPIA filed; recorded as evidence only).

Gate rows stay append-only and admin-approved with MFA, as today.

## Registration flow

1. `POST /auth/register` in production checks, inside one transaction holding
   the existing policy lock: `LAUNCH_ENABLED`, all gates PASS, the `registration`
   kill switch open, the account count below `LAUNCH_MAX_ACCOUNTS` when one is
   set, and (INVITE mode only) a valid unexpired invite for the same normalized email, which it marks
   REDEEMED.
2. Responses never reveal whether an email has an account or an invite: an
   existing email and a missing invite return the same generic 202 body. A
   closed launch, closed `registration` switch or full cap applies to everyone,
   so it returns 503 "paused".
3. Email verification works exactly as today.
4. Before the first upload, the customer must accept the notice version through
   the existing acknowledgement endpoint, generalized to record
   `(user_id, notice_version, accepted_at)`. A new notice version requires
   re-acceptance before further uploads; existing backups and restores stay
   available meanwhile (never block access to a customer's own data).

## Kill switches

Reuse `beta_switches` names in production: `registration` (new), `uploads`,
`multipart`, `restore`, `worker_*`. Flipping a switch needs admin MFA and is
audited. Closing `registration` never affects existing accounts.

## Deployment and operations changes

- **Deploy wrapper.** `infrastructure/railway/start.mjs` `check()` refuses
  anything except `APP_ENV=staging`. Add a production branch with its own
  checks: production bucket and database bound by explicit expected names,
  LIVE Paystack key only, no `BETA_*` or `OWNER_*` test profiles, migrator role
  separate from runtime roles. Staging checks stay unchanged.
- **Background jobs.** Every row in `durable_schedules` (migrations 010 and
  015) defaults to `enabled=false`: maintenance, billing reconciliation (needed
  for renewals), staff upload jobs, integrity sampling, audit forwarding,
  observability/alerts and the deletion sweep, plus lifecycle retention.
  Production enables them by an audited admin action, in this order:
  observability, audit_forward, maintenance, integrity_sample, staff_uploads,
  billing (once LIVE prices are active). `privacy_deletion` and
  `lifecycle-retention` stay off until the DELETION gate and the approved
  retention policy. The WORKERS gate requires the enabled set and the worker
  heartbeat to be shown healthy.
- **Production backups.** Only staging has a database backup workflow
  (`.github/workflows/staging-backups.yml`). Production needs its own scheduled,
  encrypted backups to a separate bucket with a separate key, plus a recorded
  restore drill, before the BACKUP gate can pass. The deletion ledger and audit
  volumes need independent backups too (DELETION gate).

## Account deletion and re-registration

Paystack identifies customers by email, and `billing_customers.provider_customer_id`
is UNIQUE (migration 007). A deleted account keeps its row, so someone who
deletes their account and signs up again with the same email cannot check out.
Before the DELETION gate passes, deletion must release or re-link the Paystack
customer for a new account without losing the old account's payment evidence
(for example: move the link into retained deletion evidence and free the unique
key). Test: delete, re-register with the same email, complete a TEST checkout,
and confirm the old account's payment records are intact. Flagged by the audit
thread (PR 5).

## iOS app changes

- The app must not show prices, plan names to buy, or links or wording that
  steer customers to purchase on the website (App Review 3.1.1/3.1.3). A
  10 December check found none in apps/ios/Sources.
- `AccountView.swift` hard-codes `https://staging.useacloud.com` for password
  recovery and account deletion. These must come from the Release build
  configuration (the same place as the API origin) so a production build never
  links to staging.
- Release builds point at the production API and storage origins.

## Data safety

- No change to verification: only server-side size + SHA-256 grants PROTECTED.
- Account cap or switch closure never deletes or hides customer data.
- Failed payments follow existing grace rules; no deletion.
- Production and staging never share a database, bucket, Paystack key, email
  sender domain or admin account.

## Tests required (AGENTS.md rule 14)

- Config: each startup failure case above.
- Registration: closed launch, missing gate, closed switch, cap reached (with
  concurrent registrations racing for the last slot), INVITE with wrong/expired/
  revoked/reused invite, OPEN happy path. Responses indistinguishable for
  existing email vs cap vs no invite.
- Notice: upload refused before acceptance; accepted version recorded; new
  version requires re-acceptance but restore still works.
- Evidence scope: BETA gate rows never satisfy LAUNCH and vice versa.
- Staging regression: all existing beta tests unchanged and passing.

## Rollout

1. Owner approves this spec. Launch shape decided: fully open sign-up.
2. Implement behind `LAUNCH_ENABLED=false`; deploy to the new production stack.
3. Record each gate's evidence; run the iPhone and payment acceptance on
   production with owner accounts only.
4. Set `LAUNCH_ADMISSION=OPEN` with no cap and `LAUNCH_ENABLED=true`. Watch
   storage cost, abuse and support load daily in the first weeks; close
   `registration` or set a cap if any of them runs away.

Rollback: set `LAUNCH_ENABLED=false` or close `registration`. Existing accounts
and media are untouched.

## Open questions for the owner

- Per-account free storage (currently 5 GB) and daily upload limit, since open
  sign-up makes free-tier storage the main cost risk.
- Abuse controls for open sign-up (e.g. CAPTCHA or email-domain checks).
- Minimum age and allowed countries for sign-up.
- Production hosting regions (affects NDPA cross-border transfer paperwork).

## Implementation notes

- Config: `apps/api/src/launch/config.ts`. Migration 019 adds evidence scope,
  `notice_acceptances` and `billing_customer_releases`.
- Sign-up records the notice version at registration (`acceptedNoticeVersion`
  in the register body; the website shows a required checkbox). Later versions
  are accepted with `POST /launch/notices/accept`; an in-app re-acceptance
  screen is follow-up work.
- Evidence is recorded with `scripts/beta-acceptance.mjs`, which binds a
  LAUNCH-scoped environment when run with `APP_ENV=production` and accepts the
  SUPPORT, DELETION and NDPA gates.
- Upload limits in production: `MAX_SINGLE_FILE_SIZE`, `MAX_CONCURRENT_UPLOADS`
  and `MAX_DAILY_UPLOAD_BYTES`, plus plan quotas.
- Production iOS builds set `BETA_ENVIRONMENT=production` and `BETA_WEB_BASE_URL`;
  `scripts/beta-release-preflight.mjs` still validates staging betas only, so a
  production archive preflight is follow-up work.
- Production database backups: `.github/workflows/production-backups.yml`.
- Not built here: enabling `durable_schedules` (an operator action), deletion
  ledger volume backups, and the hosted deletion drill.
- Pre-launch owner test (owner decision 2026-12-18): `LAUNCH_PHASE=OWNER_TEST`
  lets the owner test TestFlight builds on production before the device gates
  can exist. It requires `LAUNCH_ADMISSION=INVITE`, `LAUNCH_MAX_ACCOUNTS` of 1-5
  and billing off, and waives `IPHONE`, `DISTRIBUTION`, `APPLE_DEVICE`,
  `BACKUP` and `NATIVE_CONNECTOR` (owner decision, test photos only; both
  required again for PUBLIC),
  `PHOTOKIT_RESTORE`, `LEGAL`, `SUPPORT`, `DELETION` and `NDPA` for startup,
  uploads and the REAL_MEDIA/RESTORE admissions only. All other gates, switches,
  notice acceptance, verification and quotas still apply. Steps:
  `infrastructure/PRODUCTION_SETUP.md`, "Pre-launch owner test".
