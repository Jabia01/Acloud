# Production environment setup

Status: **NOT DEPLOYED.** This is the checklist for building the production
stack. ACL-005 ([spec](../docs/specs/ACL-005_PRODUCTION_LAUNCH.md)) is
implemented: customers stay out until `LAUNCH_ENABLED=true` and every launch
gate has PASS evidence recorded with `scripts/beta-acceptance.mjs`.

Production must share nothing with staging (AGENTS.md rule 22): no database,
bucket, key, sender domain, Paystack key or admin account.

## Accounts and resources

| Resource | Production value | Notes |
| --- | --- | --- |
| Database | New Supabase project (or other managed PostgreSQL 17), `sslmode=verify-full` | Separate runtime, worker and migrator roles from `release/roles.sql` and `release/grants.sql`. Enable point-in-time recovery. |
| Media storage | Dedicated private, versioned B2 bucket (confirm whether the bucket used for the earlier generated-object production check is reused) | Object lock/lifecycle rules must never age out protected customer media. Application key scoped to this bucket only. |
| API + worker | New Railway project, two services, one replica each, `/data` volume each | Start commands as in `railway/README.md`. Region decision pending (NDPA transfers). |
| Web | New Vercel project `acloud-web-production` | Settings from `vercel/production.env.example`. Preview deployments protected. |
| Email | Resend (or SMTP) on a verified sending domain | SPF, DKIM and DMARC published before launch. `ALERT_EMAIL_TO` set to a monitored inbox. |
| Payments | Paystack LIVE business account | LIVE secret key in Railway only. Create LIVE plans with `scripts/paystack-test-plans.mjs` equivalents and matching inactive LIVE price rows. Webhook: `https://api.useacloud.com/billing/webhooks/paystack`. |
| DNS | `useacloud.com`, `api.`, `staff.` | Proposed names; confirm before configuring. |

## Order of work

1. Create the database, run migrations with the migrator role only
   (`node infrastructure/railway/start.mjs migrate`), then review grants.
2. Create the bucket and scoped key; confirm the bucket is private and versioned.
3. Fill `railway/production.environment.example` values in Railway's protected
   variables. Generate fresh secrets (`RATE_LIMIT_KEY_SECRET`,
   `MFA_ENCRYPTION_KEY` as 64 hex chars, `CLIENT_IP_FORWARD_SECRET`,
   `AUDIT_ARCHIVE_KEY`, `LIFECYCLE_LEDGER_KEY`). Never copy a staging secret.
4. Deploy with `LAUNCH_ENABLED=false`. Check `/health`, worker heartbeat and a
   test alert email.
5. Set up production database backups: follow the "Production database"
   section of `backup/README.md` (workflow `production-backups.yml`, separate
   encryption key and bucket), then run and record a restore drill.
6. Back up the `/data/ledger` and `/data/audit` volumes independently; account
   deletion stays off until this exists and a deletion drill passes.
7. Create staff admin accounts with MFA; no shared logins.
7a. Enable background schedules in `durable_schedules` in the order given in
   ACL-005 (all default to off). Renewals do not run until `billing` is on.
8. Record each launch gate's evidence (see ACL-005) before setting
   `LAUNCH_ENABLED=true`.

## Pre-launch owner test (TestFlight on production)

To test TestFlight builds against production before the public launch, use
`LAUNCH_PHASE=OWNER_TEST`. It exists because the `IPHONE`, `DISTRIBUTION` and
`NATIVE_CONNECTOR` gates describe this very test, so they cannot be PASS
beforehand. `BACKUP` is also waived because owner test admits only the owner's
test photos on at most 5 accounts; production database backups and a restore
drill are still required before `LAUNCH_PHASE=PUBLIC`.

1. Record PASS evidence for the gates that still apply: `INFRASTRUCTURE`,
   `HOSTED_API`, `HOSTED_DB`, `EMAIL`, `WORKERS`, `ALERTS`, `AUDIT`,
   `STAFF_MFA`, `SECURITY_REVIEW`, `B2` (and `SECURE_DOWNLOAD` to test
   restore). Use `scripts/beta-acceptance.mjs` from a local machine.
2. On the Railway API and worker set `LAUNCH_PHASE=OWNER_TEST`,
   `LAUNCH_ADMISSION=INVITE`, `LAUNCH_MAX_ACCOUNTS=2` (at most 5),
   `BILLING_ENABLED=false`, a `LAUNCH_NOTICE_VERSION`, then
   `LAUNCH_ENABLED=true`. On Vercel set the same `LAUNCH_ENABLED` and
   `LAUNCH_NOTICE_VERSION` so the sign-up page shows. The API refuses to start
   if any of these are wrong.
3. Invite each tester's email. The staff admin invite form is a private-beta
   tool (it needs `BETA_ALLOW_SUPPORT_TOOLS`, which production forbids), so
   insert the invite from the ops machine with the migrator login: one
   `beta_invites` row (lower-cased email, `status='PENDING'`, random 64-hex
   `token_hash`, `created_by` = a superadmin id, `expires_at` a few days ahead)
   plus a `security_audit` row with action `BETA_INVITE_CREATED`, in one
   transaction. Type the email without quotes; smart quotes become part of the
   address. Then sign up on the website with that email and verify it.
   `SMTP_FROM` must be the bare sender address or `Name <address>`.
4. Install the TestFlight build and sign in. Backups work once the `uploads`
   and `multipart` switches are open; restore also needs `RESTORE_ENABLED=true`.
5. When the iPhone and distribution checks pass, record `IPHONE`,
   `DISTRIBUTION` and `NATIVE_CONNECTOR`. Set up production database backups
   and a restore drill, then record `BACKUP`. For the public launch, record the remaining gates and set
   `LAUNCH_PHASE=PUBLIC` and `LAUNCH_ADMISSION=OPEN`.

Use generated or personal test photos only; no customer data is admitted.

## Not automated yet

CI builds and tests only. Deploys and migrations are manual and need explicit
owner approval each time. A deploy pipeline is follow-up work.
