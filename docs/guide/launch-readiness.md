# Launch readiness: what is not built yet

This page collects every gap found while writing the guides in this folder
(December 2026, against `main` at commit 7164201). Each item cites the file that
shows the gap, and the guide where it is explained in more depth. Items fixed by
the open pull request #2 are marked **(PR #2)**; they still need the listed
settings applied after merge.

Priority key:

- **P0, blocks any public launch.** Without it, customers cannot sign up, pay,
  or be served from production, or data safety is not established.
- **P1, needed before real customer data at scale.** Operations, recovery and
  support capability.
- **P2, quality and polish.** Should be fixed soon after launch.

## P0: blocks launch

### No production environment exists

- The Railway start wrapper refuses to run unless `APP_ENV=staging`,
  `STORAGE_ENVIRONMENT=staging` and the bucket is not `acloud-prod-media`
  (`infrastructure/railway/start.mjs`). `scripts/release-migrate.mjs` is also
  staging only. There is no production Railway or Vercel template, production
  Supabase project, production B2 bucket or production DB roles
  (`infrastructure/release/roles.sql` targets schema `backup_beta`).
  See [deployment.md](deployment.md).
- The same wrapper requires `BETA_ENABLED`, `BILLING_ENABLED`,
  `ACCOUNT_DELETION_*` and `RETENTION_EXECUTION_ENABLED` to be `false`, so even
  staging cannot open the invite beta or payments without a code change.
- Railway-hosted acceptance has never happened, and staging DNS and TLS are not
  configured (`infrastructure/railway/README.md`, `infrastructure/vercel/README.md`).
  The Railway README records 15 migrations applied; the repo has 18.

### Customers cannot sign up

- `AuthService.register` refuses whenever `NODE_ENV=production`
  (`apps/api/src/auth/auth.service.ts`, "Customer onboarding awaits private beta
  approval"). The only account path is a staff invite plus `/beta/redeem`, and
  beta itself is refused outside staging (`apps/api/src/beta/config.ts`).
- The web landing page and `/register` always show "Private beta, by
  invitation" in production (`apps/web/app/page.tsx`,
  `apps/web/app/register/page.tsx`).
- Beta invite codes are copied by hand; there is no invite email
  (`apps/api/src/beta/service.ts`).

### Customers cannot pay

- No migration or script creates `billing_prices` rows, and there are no LIVE
  Paystack plans or keys. `scripts/paystack-test-plans.mjs` accepts test keys
  only. See [billing.md](billing.md).
- Live payment acceptance has not happened; checkout is only reachable through
  beta gates or the 24-hour owner-only test window
  (`infrastructure/railway/owner-payment-test.cjs`).
- No terms of service page exists, though first-period and downgrade behaviour
  must be disclosed before a paid release (`docs/PAYSTACK_SETUP.md`).

### Background work never runs

- Every `durable_schedules` row is seeded `enabled=false`
  (`apps/api/migrations/010_production_hardening.sql`, `015_data_lifecycle.sql`)
  and nothing enables them. Until an operator does, maintenance, stale multipart
  cleanup, verification retry, integrity sampling, billing reconciliation,
  renewals, period rollover, audit forwarding and deletion sweeps do not run.
  See [operations-runbook.md](operations-runbook.md).
- The supervised worker processes about 2 to 4 jobs a minute
  (`scripts/supervise-worker.mjs`: `--max 1`, full Nest boot per job, 15 s sleep).
  All email goes through it.

### iPhone app is not shippable

- Physical iPhone PhotoKit upload integration is **UNVALIDATED** (`AGENTS.md`).
  Device testing so far was an iPad in Debug against staging. No Release build
  has run on any device. See [ios-app.md](ios-app.md).
- No Apple Developer membership, signing identity, App Store Connect record or
  TestFlight upload. Release identity values in
  `apps/ios/Configuration/Beta.xcconfig` are blank; the bundle prefix is the
  placeholder `com.example`.
- `BetaReleaseSafety` requires `BetaEnvironment == "staging"`, so a production
  Release configuration needs a code change
  (`apps/ios/Sources/BetaReleaseSafety.swift`).
- Account links and support emails are hard-coded to staging
  (`apps/ios/Sources/AccountView.swift`).
- Privacy notice is a draft and App Store privacy answers are not submitted
  (`docs/BETA_PRIVACY_NOTICE_DRAFT.md`, `docs/APP_STORE_PRIVACY_CHECKLIST.md`).
  The web app has no privacy policy page.

### Security fixes still open

- **(PR #2)** Next.js 16.3.8 has published advisories, including an
  unauthenticated RCE in `/_next/image`.
- **(PR #2)** Express `trust proxy` is off and the web proxy does not forward
  the client IP, so all customers share one rate-limit bucket. After merge set
  `TRUST_PROXY` and a shared `CLIENT_IP_FORWARD_SECRET` on Railway and Vercel.
- **(PR #2)** DB pool hard-coded to 5 and slow B2 calls held under user row locks.
  After merge size `DATABASE_POOL_MAX` against the Supabase pooler limit.

### No alerting or monitoring

- **(PR #2)** `PendingAlertSink` always fails, so integrity, outage and dead-job
  alerts are never delivered (`apps/api/src/hardening/observability.ts`). After
  merge set `ALERT_EMAIL_TO`.
- `PendingErrorSink` ("Error vendor pending") means client and worker error
  reports are never delivered (`apps/api/src/beta/errors.ts`).
- No uptime monitor, log shipping, metrics dashboard or dead-man check for the
  worker. `/health` checks only the database
  (`apps/api/src/health.controller.ts`).

### No production backup

- Only the staging database is backed up, and that schedule's activation is
  unconfirmed (`infrastructure/backup/README.md`). Hosted restore is unscripted
  and untested. Backups do not cover the Railway `/data` volumes holding the
  deletion ledger and audit archive. No B2 media replication or Object Lock.

## P1: before real data at scale

### Data lifecycle

- Account deletion is off by default and needs `ACCOUNT_DELETION_ENABLED`,
  `PRIVACY_RETENTION_APPROVED` and `ACCOUNT_DELETION_EXECUTION_ENABLED`; every
  `retention_policies` row is legal-approval PENDING
  (`apps/api/migrations/015_data_lifecycle.sql`). App Store rules require
  in-app account deletion. See [data-lifecycle-and-privacy.md](data-lifecycle-and-privacy.md).
- The deletion ledger and audit archive live on local Railway volumes, not
  independently backed-up storage (`apps/api/src/lifecycle/ledger.ts`,
  `apps/api/src/beta/archive.ts`). `AUDIT_ARCHIVE_KEY` and
  `LIFECYCLE_LEDGER_KEY` are required at start-up but not flagged in
  `infrastructure/railway/environment.example`.
- No staff tooling for review cases (deletion REVIEW manifests,
  `CANCELED_RENEWAL_REVIEW`, `STALE_PAYMENT_RETAINED`), no refund endpoint, and
  refund/dispute webhooks are not handled (`apps/api/src/billing/service.ts`).

### Billing behaviour

- A scheduled downgrade is not enforced on uploads, so a customer can be over
  quota when it takes effect (`apps/api/src/uploads/upload.service.ts`).
- In beta mode `MAX_USER_STORAGE_BYTES` (5 GB) caps every user, including the
  paid 32 GB plan (`apps/api/src/beta/policy.ts`).
- No receipt, failed-payment, grace-period or cancellation emails
  (`apps/api/src/hardening/email.ts`).
- Renewal `charge.success` webhooks are ignored; renewals rely on
  `invoice.update` or reconciliation. Upgrades are not prorated. Tax/VAT and
  invoicing are not modelled.

### Storage and uploads

- Verification re-downloads every object through the API (B2 egress and API
  bandwidth on every upload) with a 15-minute timeout; multi-GiB behaviour is
  untested (`apps/api/src/uploads/storage.ts`).
- Multipart default ceiling is 1 GiB, so long iPhone videos are rejected
  (`apps/api/src/uploads/input.ts`).
- Integrity sampling checks one asset of 32 MiB or less per hour; videos are
  never re-verified.
- Some orphaned objects are never cleaned up and no bucket lifecycle rule for
  incomplete multipart uploads is defined. Expired reservations are released
  only when the same user uploads again.
- No B2 bucket setup script or documented key capabilities.

### Restore and product scope

- Restore, previews and thumbnails work in production only with beta mode on;
  `RESTORE_ENABLED` and `COMPLEX_PHOTOS_RESTORE_ENABLED` default to false
  (`apps/api/src/restore/service.ts`).
- iOS backup is manual, up to 10 items per batch, Wi-Fi only. No automatic or
  whole-library backup, no push notifications or background task scheduling.
  Restores progress only while the Saved tab is open. RAW and edited videos are
  excluded.
- Free Up Space is disabled everywhere, and the Storage screen and backup
  engine disagree on queue paths in Release (`apps/ios/Sources/StorageView.swift`
  vs `BackupQueueView.swift`). Must be fixed before cleanup is enabled.

### Staff operations

- No code path creates the first SUPERADMIN; staff MFA enrolment is offline and
  needs two SUPERADMINs (`apps/api/src/admin/service.ts`,
  `scripts/staff-authenticator.mjs`).
- Kill switches need `BETA_ALLOW_SUPPORT_TOOLS`, which the Railway wrapper
  forbids, so emergency changes need direct SQL.
- Dead jobs cannot be requeued and record only `JOB_FAILED` or
  `LEASE_EXHAUSTED` (`apps/api/src/hardening/jobs.ts`).
- No key rotation tooling for `MFA_ENCRYPTION_KEY`, `LIFECYCLE_LEDGER_KEY`,
  `AUDIT_ARCHIVE_KEY` or `PRIVACY_EXPORT_KEY`.
- Auth, admin and billing rate limits are in-memory per process.
- Resend domain setup (SPF, DKIM, DMARC) is undocumented.

## P2: quality and polish

- No OpenAPI or machine-readable API contract; `packages/shared` is thin and
  partly out of date.
- Five API test files run nowhere (Jest matches only `*.spec.ts`), and
  `infrastructure/railway/start.test.mjs` and the Swift policy tests in
  `scripts/test/` are not in CI. No web end-to-end tests. CI skips the
  LocalStorageManagement and simulator Swift tests.
- `GET /assets` returns `captureDate` and `durationSeconds` as `null`.
- Several POST routes return 201 instead of 200.
- iOS login sends a fixed `appVersion "0.1.0"` and `displayName "iPhone"`.
- `SECURE_COOKIES` is validated but unused; env templates list some variables no
  code reads and miss some that code does read. See
  [configuration.md](configuration.md).
- `grants.sql` predates migrations 013-018, and the worker DB role is not
  created in the repo.
- Swift 5 language mode; Swift 6 migration not done.
- Support is mailto links only.
