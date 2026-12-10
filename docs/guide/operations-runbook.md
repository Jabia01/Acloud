# Operations runbook

How to watch, supervise and recover a running Acloud environment. Everything
here comes from the code. Where the code leaves something manual or missing,
this guide says so. Configuration names are explained in
`docs/guide/configuration.md`, and the deployment layout in
`docs/guide/deployment.md`.

Historical detail: `infrastructure/backup/README.md`,
`infrastructure/railway/README.md`, `docs/DATA_LIFECYCLE.md`,
`docs/OWNER_READ_ONLY_CONSOLE.md`, `docs/UPLOAD_LIFECYCLE.md`.

## Contents

- [Data-safety guardrails for operators](#data-safety-guardrails-for-operators)
- [Health checks](#health-checks)
- [Logging](#logging)
- [Metrics](#metrics)
- [Alerts](#alerts)
- [Audit trail](#audit-trail)
- [The durable worker](#the-durable-worker)
- [Kill switches](#kill-switches)
- [Staging database backups and restore](#staging-database-backups-and-restore)
- [Abandoned upload review](#abandoned-upload-review)
- [Incident runbooks](#incident-runbooks)
- [Known gaps before launch](#known-gaps-before-launch)

## Data-safety guardrails for operators

These rules from `AGENTS.md` apply to every operational action, including
incident response. When speed and safety conflict, choose safety.

1. **Customer data protection comes before restoring a feature.** It is better
   to keep uploads blocked than to risk losing data.
2. **Never mark an asset `PROTECTED` by hand.** Only the server-side
   verification (object exists, exact size, SHA-256) may do that. `UPLOADED`
   does not mean protected.
3. **Never delete an original from a user's device**, and never enable
   `ENABLE_FREE_UP_SPACE` or `DISPOSABLE_CLEANUP_CONTEXT` outside disposable
   test hardware. Production refuses both flags.
4. **Storage stays private.** Never make the bucket public, never add a public
   ACL, and never add a permissive CORS rule. The API refuses to run if the
   bucket ACL is not owner-only.
5. **Never share permanent object URLs.** Presigned URLs expire after at most
   300 s (PUT) and 60 s (GET).
6. **Never put storage credentials in the iOS app.**
7. **Keep upload grants short-lived and scoped.** Do not raise
   `UPLOAD_TTL_SECONDS` above 300 or `DOWNLOAD_TTL_SECONDS` above 60; the code
   rejects larger values anyway.
8. **Quotas are enforced server-side.** Change them only through the staff
   console (`POST /internal/users/:id/quota`), which is audited.
9. **Never trust payment status from a client**, and never edit entitlements to
   "fix" a payment. Reconcile from Paystack instead.
10. **Entitlement changes come from verified Paystack events or reconciliation.**
11. **Webhook processing is idempotent.** Replaying an event is safe; editing
    `billing_webhook_events` is not.
12. **A failed or lapsed subscription never triggers deletion.** Grace and
    over-quota states restrict uploads only.
13. **Never paste secrets into Git, tickets, chat or logs.** Rotate any secret
    that leaks (see below).
14. **Security-sensitive fixes need automated tests** before they are deployed.
15. **Schema changes go through numbered migrations**, never ad hoc DDL.
16. **Destructive migrations need written documentation and a recovery plan.**
17. **No payment code in the iOS app.**
18. **Clients must tolerate flaky networks.** Do not "fix" upload incidents by
    removing resumability or verification.
19. **Preserve original quality and metadata.** Never re-encode stored objects.
20. **Destructive customer-data operations need explicit authorisation and must
    be audited.** Deletion execution and retention execution are off
    (`ACCOUNT_DELETION_EXECUTION_ENABLED=false`, `RETENTION_EXECUTION_ENABLED=false`)
    and the Railway wrapper refuses to start with them on.
21. **Logs never contain photos, credentials, keys or sensitive content.** The
    logger only allows a fixed set of fields (see [Logging](#logging)). Do not
    add ad hoc `console.log` calls during an incident.
22. **Keep production and development separate.** Never point a local tool or
    test at a hosted database or bucket. The integration tests and live
    validators assert local hosts.

Also from `AGENTS.md`: losing access to the Photos library, or removing an item
from it, must never authorise deleting a server backup.

## Health checks

| Check | What it tells you | Source |
| --- | --- | --- |
| `GET /health` on the API | 200 with `{"status":"ok","checks":{"api":"up","database":"up"}}`, or 503 with `"degraded"` and `"database":"down"`. It checks **only** that PostgreSQL answers `SELECT 1`. It does not check storage, the worker, email or migrations. | `apps/api/src/health.controller.ts` |
| API startup | In production mode the API refuses to start if PostgreSQL is unreachable or storage is unhealthy (bucket ACL not owner-only, or versioning not `Enabled`). A crash loop on deploy usually means one of these, or a configuration error. | `apps/api/src/main.ts` |
| Website `/status` | Server-side call to the API `/health`; shows Connected or Unavailable. | `apps/web/app/status/page.tsx` |
| Worker heartbeat | Each worker child upserts `beta_worker_heartbeat(worker_id, state, last_seen_at)` at start and every 30 s, and sets `STOPPED` on exit. The beta dashboard (`GET /internal/beta/dashboard`) reports `workers.recent` (seen within 5 min) and `workers.live` (`RUNNING` within 2 min), but only when beta support tools are enabled; otherwise query the table directly. | `scripts/run-durable-worker.mjs`, `apps/api/src/beta/service.ts` |
| Response fingerprint | If `BETA_DEPLOYMENT_FINGERPRINT` is set, every API response carries `X-Environment-Fingerprint`. It lets you confirm which deployment answered. | `apps/api/src/main.ts` |

Configure the Railway health check on `/health`. Because the worker has no HTTP
endpoint, watch its heartbeat instead (see [The durable worker](#the-durable-worker)).

## Logging

All application logs are single-line JSON on stdout, written by `logEvent()` in
`apps/api/src/hardening/logging.ts`. The logger keeps only these fields and
drops everything else, including exception objects:

| Field | Values |
| --- | --- |
| `timestamp` | ISO-8601 |
| `code` | `^[A-Z][A-Z0-9_]{0,63}$`, otherwise `UNKNOWN_EVENT` |
| `severity` | `INFO`, `WARNING` or `ERROR` |
| `service` | `api`, `worker`, `audit` or `email` |
| `correlationId` | UUID. For HTTP requests it equals the `X-Request-ID` response header. |
| `count`, `durationMs` | non-negative integers (optional) |

Codes you will see:

| Code | Meaning |
| --- | --- |
| `API_STARTED` | The API is listening. |
| `API_STARTUP_FAILED` (ERROR) | Configuration or dependency check failed. Details are suppressed on purpose; check variables against `configuration.md`, database reachability and bucket ACL/versioning. |
| `REQUEST_OK` / `REQUEST_FAILED` (WARNING) | One line per request, with `durationMs` (`apps/api/src/hardening/metrics-interceptor.ts`) |
| `LOGIN_OK` / `LOGIN_FAILED` | Customer or staff `login` handler result |
| `BILLING_WEBHOOK_OK` / `BILLING_WEBHOOK_FAILED` | Paystack webhook result |
| `VERIFICATION_LATENCY` | An upload `complete` call, with its duration |

Other output:

- The Railway wrapper prints "Railway staging configuration refused;
  credentials suppressed" (sometimes with a `PAYMENT_TEST_*` code) when its
  checks fail.
- Each worker child prints `{"processed":N,"failed":M}`, or "Durable worker
  unavailable; job state retained and sensitive details withheld."
- Migrations print "Migrations complete: N applied." or
  `{"applied":N,"result":"PASS"}`, or a suppressed failure message.

Every request outcome is also stored as a row in `metric_events(code,
duration_ms)` for the metrics queries below.

There is no log shipping or log-based alerting configuration in the
repository. Railway's own log viewer is the only log destination.

## Metrics

Metrics are computed on demand from PostgreSQL. There is no Prometheus or
external metrics exporter.

| Endpoint (staff only) | Through the website | Permission | Returns |
| --- | --- | --- | --- |
| `GET /internal/operations/metrics` | `/api/internal/operations/metrics` | `system` | About 50 counters from `ObservabilityService.metrics()` (`apps/api/src/hardening/observability.ts`) |
| `GET /internal/operations/jobs` | `/api/internal/operations/jobs` | `system` | `durable_jobs` grouped by `kind` and `state`, with max attempts |
| `GET /internal/lifecycle/metrics` | `/api/internal/lifecycle/metrics` | `overview` | Deletion and lifecycle aggregates |
| `GET /internal/beta/dashboard` | `/api/internal/beta/dashboard` | `users`, role SUPERADMIN or SUPPORT, **and** `BETA_ALLOW_SUPPORT_TOOLS=true` (which requires beta enabled) | Accounts by beta state, worker heartbeat, kill switches, usage, acceptance gates. Unavailable on today's closed staging. |
| `GET /internal/system`, `/internal/overview`, `/internal/storage`, `/internal/security` | same paths under `/api/internal/` | as named | Staff console summaries (`apps/api/src/admin/controller.ts`) |

Staff endpoints need `INTERNAL_ADMIN_ENABLED=true` and, in production, staff
MFA (`ADMIN_MFA_REQUIRED=true`).

The most useful counters from `metrics()`:

| Area | Counters |
| --- | --- |
| Worker | `workerPending`, `workerRunning`, `deadJobs`, `workerAttempts` |
| Uploads | `activeUploads`, `staleUploads`, `verificationFailures` (5 min), `verificationLatencyMs` (1 h average), `protectedBytes`, `reservedBytes`, `quotaMismatches` |
| Auth | `loginSuccesses`, `authFailures`, `staffFailures`, `rateLimitTriggers` (all 5 min) |
| Billing | `billingFailures` (webhook failures, 5 min), `billingBacklog`, `pastDueAccounts` |
| Outboxes | `auditPending`, `alertsPending` |
| Restore | requests, downloads, failures by kind, latency (1 h) |
| Lifecycle | `deletionRequests`, `deletionStuck`, `deletionRetryThreshold`, `objectsPendingDeletion`, `objectReappearance`, `exportFailures`, `dataHolds` |
| Manifests | `partialManifests`, `fullyProtectedManifests`, `unknownResourceManifests`, `livePhotoFailures`, `rawFailures` |

## Alerts

The `OBSERVABILITY` job (schedule `observability`, every 60 s once enabled)
runs `ObservabilityService.check()`:

| Alert code | Severity | Fires when |
| --- | --- | --- |
| `DATABASE_UNAVAILABLE` | CRITICAL | `SELECT 1` fails |
| `STORAGE_UNAVAILABLE` | CRITICAL | storage `isHealthy()` is false |
| `AUTH_FAILURE_SPIKE` | WARNING | 100 or more customer login failures in 5 min |
| `ADMIN_AUTH_ANOMALY` | WARNING | 10 or more staff login failures in 5 min |
| `VERIFICATION_FAILURE_SPIKE` | WARNING | 10 or more failed upload verifications in 5 min |
| `BILLING_FAILURE_SPIKE` | WARNING | 10 or more webhook failures in 5 min |
| `WORKER_BACKLOG` | WARNING | 1000 or more pending jobs |
| `DEAD_JOBS` | WARNING | 1 or more `DEAD` jobs |
| `AUDIT_BACKLOG` | WARNING | 1000 or more undelivered audit records |
| `RECONCILIATION_BACKLOG` | WARNING | 100 or more pending billing provider jobs |
| `QUOTA_MISMATCH` | WARNING | any account whose stored protected or reserved bytes disagree with its assets and uploads |
| `DELETION_STUCK`, `DELETION_RETRY_THRESHOLD`, `TOMBSTONE_REPLAY`, `OBJECT_REAPPEARANCE`, `LATE_PAYMENT_REACTIVATION_REVIEW`, `PRIVACY_EXPORT_FAILURE`, `RETENTION_ABNORMAL_VOLUME` | WARNING | count of 1 or more |
| `UNPAID_STORAGE_BUDGET` | WARNING | estimated unpaid storage cost reaches `UNPAID_STORAGE_BUDGET_USD_MONTH` |
| `PROTECTED_INTEGRITY_ISSUE` | CRITICAL | raised by the `INTEGRITY_SAMPLE` job when a sampled `PROTECTED` asset fails re-verification |

Alerts are stored in `alert_events` with one row per code per 5-minute window,
then handed to the alert sink.

**On `main` alerts are not delivered to anyone.** The sink is
`PendingAlertSink`, which always throws, so alerts pile up in `alert_events`
with `delivered_at IS NULL` (`apps/api/src/hardening/operations.ts`). Until
PR #2 merges, check `alertsPending` and query `alert_events` by hand.

**PR #2 (pending merge)** adds `ResendAlertSink`. With `ALERT_EMAIL_TO` and
`EMAIL_PROVIDER=resend` set, it emails the code, severity, environment, time
and numeric counts only (no customer data). Failed sends stay pending and are
retried. Only the last 24 hours of the backlog are flushed.

A database outage cannot alert through a database-backed pipeline. Use an
external uptime monitor on `/health`; none is configured in the repo.

The staging backup job has its own alerting (see below).

## Audit trail

- Security-relevant actions are written to `security_audit` (and to
  `internal_admin_audit`, `billing_audit` and other audit tables), with an
  `audit_outbox` row per record.
- The `AUDIT_FORWARD` job (every 60 s once enabled) forwards outbox rows to the
  audit sink. When `AUDIT_ARCHIVE_DIR` is set (on Railway it is `/data/audit`),
  the sink is `EncryptedAuditExport`, which writes encrypted files per month
  using `AUDIT_ARCHIVE_KEY`. Otherwise the sink is pending and the job fails on
  purpose, so the audit backlog stays visible.
- Failed deliveries back off for up to 1 hour (`audit_outbox.available_at`).
- The runtime database role cannot UPDATE or DELETE audit tables
  (`infrastructure/release/grants.sql`).
- The audit archive on the Railway volume is not covered by the database
  backups. See Known gaps.

## The durable worker

### How it runs

The deployed worker is `scripts/supervise-worker.mjs`, started by
`node infrastructure/railway/start.mjs worker`. It runs a loop:

1. Spawn `scripts/run-durable-worker.mjs --apply --max 1`.
2. That child validates configuration, boots the Nest application context, runs
   beta startup checks and tombstone replay, starts a heartbeat, then calls
   `OperationsWorker.run(1)`:
   - `DurableJobs.schedule()` enqueues one job per due, **enabled** row in
     `durable_schedules` (skipping any kind that already has an unscoped job
     pending or running);
   - it claims and runs at most one job;
   - it moves dead deletion jobs to `FAILED_REVIEW` and dead email jobs to
     `DEAD`.
3. The child exits. The supervisor sleeps 15 s and starts again.

Throughput is therefore about one job per (child start-up time + 15 s). See
Known gaps.

### Job states and retries (`apps/api/src/hardening/jobs.ts`)

- States: `PENDING`, then `RUNNING` (lease of 20 minutes, `attempts + 1`), then
  `SUCCEEDED`; or back to `PENDING` with backoff; or `DEAD`.
- Backoff after a failure is `min(3600, 15 x 2^min(attempts, 8))` seconds.
- After `max_attempts` (default 8) the job is `DEAD` with
  `last_error_code = 'JOB_FAILED'`. A job whose lease expires with no attempts
  left becomes `DEAD` with `LEASE_EXHAUSTED`.
- Leases are fenced by `lease_id`, so a slow worker that lost its lease cannot
  complete the job.
- Jobs are deduplicated by `dedupe_key`, a SHA-256 of the kind and a key,
  unique for all time.

### Scheduled jobs

Rows in `durable_schedules` are created by migrations with **`enabled = false`**,
and no code enables them. An operator must turn each one on deliberately, for
example `UPDATE durable_schedules SET enabled = true WHERE name = 'observability';`,
and record the change.

| Schedule name | Job kind | Interval | What it does | Enable when |
| --- | --- | --- | --- | --- |
| `maintenance` | `MAINTENANCE` | 300 s | Queues `UPLOAD_VERIFY` for failed uploads that are still valid and `STALE_MULTIPART` for expired multipart sessions. Fails privacy exports whose job is dead. Clears old encrypted email payloads (7 days; verify and reset links after 24 h). Deletes expired rate-limit rows and staff challenges. Expires privacy exports and cleanup proofs. Refreshes entitlements for lapsed subscriptions and manual grants. | Always |
| `observability` | `OBSERVABILITY` | 60 s | Flushes the client error outbox, runs alert checks and flushes alerts | Always |
| `audit_forward` | `AUDIT_FORWARD` | 60 s | Forwards the audit outbox to the archive | When an audit sink is configured |
| `integrity_sample` | `INTEGRITY_SAMPLE` | 3600 s | Re-verifies one `PROTECTED` asset of 32 MiB or less (least recently checked first) against storage: version, size and SHA-256 | Always |
| `staff_uploads` | `ADMIN_UPLOAD_JOBS` | 60 s | Runs staff-requested upload retry and abort jobs | When the staff console is used |
| `billing` | `BILLING_RECONCILE` | 300 s | Walks users with subscriptions or checkouts and queues per-user reconciliation with Paystack | Only when billing is enabled |
| `privacy_deletion` | `DELETION_SWEEP` | 300 s | Queues `ACCOUNT_DELETE` and `ACCOUNT_REDELETE` work | Only after the deletion policy is approved |
| `lifecycle-retention` | `RETENTION` | 86,400 s | Runs retention, as a preview unless `RETENTION_EXECUTION_ENABLED=true` | Only after the retention policy is approved |

Jobs enqueued on demand (no schedule needed): `EMAIL` (every account email in
production), `UPLOAD_VERIFY`, `STALE_MULTIPART`, `PRIVACY_EXPORT`,
`ACCOUNT_DELETE`, `ACCOUNT_REDELETE`, and per-user `BILLING_RECONCILE`.

On staging (`NODE_ENV=production`, `APP_ENV=staging`) or with beta enabled,
blocked kill switches pause job kinds (`BetaPolicy.pausedJobs`, see below).
`BILLING_RECONCILE` is also paused unless payments or the owner payment test
are active.

### Supervising and restarting

- **Is it alive?** Query (or use `workers.live` on the beta dashboard when support tools are enabled)
  `SELECT state, last_seen_at FROM beta_worker_heartbeat ORDER BY last_seen_at DESC LIMIT 5;`.
  With the supervisor running, a new worker ID appears roughly every 15-30 s.
- **Is it keeping up?** Use `GET /internal/operations/jobs`, or the
  `workerPending`, `workerRunning` and `deadJobs` counters.
- **Restart:** restart the Railway worker service. This is safe: job state,
  schedules and leases live in PostgreSQL. A job interrupted mid-run is retried
  after its 20-minute lease expires.
- **Stop all background work quickly:** block the `worker_*` kill switches (see
  below), or scale the worker service to zero. Stopping the worker also stops
  production email delivery.
- **Run one pass by hand** (inside the worker container, or locally against
  local services only):
  `node scripts/run-durable-worker.mjs --apply --max 20`.
- Run exactly one worker replica (`infrastructure/railway/README.md`). Leases
  make concurrent workers safe, but the design and volumes assume one.

## Kill switches

`beta_switches` rows (seeded by `011_private_beta.sql` and `013_restore.sql`)
block features at runtime without a redeploy. Staff change them through
`POST /internal/beta/switch` with body `{"name": ..., "blocked": true|false,
"reason": "SECURITY_INCIDENT"}`. Through the website, this is
`/api/internal/beta/switch` with an `Idempotency-Key` header.

That endpoint requires a SUPERADMIN with the `admins` permission **and**
`BETA_ALLOW_SUPPORT_TOOLS=true`, which in turn requires `BETA_ENABLED=true`
(`operator()` in `apps/api/src/beta/service.ts`). The Railway wrapper forces
both to `false`, so on today's closed staging the switches can only be changed
with SQL by a role that has UPDATE on `beta_switches`. Record the change by
hand, because the endpoint's audit row is not written in that case.

| Switch | Blocks |
| --- | --- |
| `registration`, `activation` | New accounts and activation |
| `uploads`, `multipart` | New uploads |
| `downloads`, `restore` | Original downloads and restore (`restore` starts blocked) |
| `checkout` | Paystack checkout |
| `admin_mutation` | Staff write actions |
| `free_up_space` | Device cleanup |
| `account_deletion`, `privacy_export` | Those customer requests, and the matching jobs |
| `worker_upload` | `UPLOAD_VERIFY`, `STALE_MULTIPART`, `ADMIN_UPLOAD_JOBS` |
| `worker_billing` | `BILLING_RECONCILE` |
| `worker_privacy` | `ACCOUNT_DELETE`, `PRIVACY_EXPORT`, `DELETION_SWEEP` |
| `worker_email` | `EMAIL` |
| `worker_operations` | `MAINTENANCE`, `AUDIT_FORWARD`, `OBSERVABILITY`, `INTEGRITY_SAMPLE` |

The worker pauses switches only on staging or when beta is enabled
(`pausedJobs()` in `apps/api/src/beta/policy.ts`). The exact enforcement of
each request-side switch is in `apps/api/src/beta/`; the descriptions above
follow the switch names and are not exhaustively verified per endpoint.

## Staging database backups and restore

Defined in `.github/workflows/staging-backups.yml` and `infrastructure/backup/`.
The README there says the scheduling is "prepared and locally tested". Before
relying on it, confirm that the GitHub environment, the dedicated source role,
the first cloud run and inbox delivery have all been completed.

### Schedule

| Trigger | Mode | What happens |
| --- | --- | --- |
| Daily 08:17 UTC | `daily` | Read-only `pg_dump` (pinned `postgres` image, by digest) of schema `backup_beta` using role `backup_beta_backup`. Encrypt it with `BACKUP_ENCRYPTION_KEY`. Upload the dump and manifest to `acloud-staging-db-backups/database/<run>/`. Download the exact versions, check SHA-256 and authenticate the manifest. Write `success.json`. Prune only exact backup versions uploaded more than 30 days ago. |
| Daily run, first day of the month, or no restore in 30 days | (inside `daily`) | Isolated restore drill (below) |
| Hourly at :37 | `monitor` | Fails and alerts if the newest verified snapshot is older than 26 h, or the last restore evidence is older than 31 days |
| Manual | `daily`, `monitor`, `restore` or `alert-test`, plus `force_restore` | `restore` drills the newest backup and records evidence. `alert-test` sends a labelled test email only. |

Failures print `{"result":"FAILED","mode":...,"code":...}` and send an email
through Resend to the privacy mailbox hard-coded in the workflow. Provider
acceptance is not proof of inbox delivery. Also enable GitHub Actions failure
notifications for the repository owner, because a failure before the alert
code runs sends nothing. GitHub schedules can be delayed or dropped; an
external dead-man monitor is recommended but is not configured.

### What a backup contains

Only the application schema's records. It does **not** contain:

- B2 media objects;
- database roles and passwords, or other Supabase schemas;
- application keys (`MFA_ENCRYPTION_KEY`, `LIFECYCLE_LEDGER_KEY` and so on);
- the Railway `/data` volumes (deletion ledger, audit archive);
- point-in-time recovery data.

Keep `BACKUP_ENCRYPTION_KEY` in the owner's password manager. Do not rotate it
or remove old keys until every backup made with them has expired.

### Restore drill (automated)

`infrastructure/backup/restore.mjs`:

1. Decrypt the dump.
2. Start a fresh `postgres` container with `--network none` and no ports, its
   data on tmpfs, and the dump mounted read-only. Check that isolation holds.
3. Create stub roles, then run `pg_restore --no-owner --no-privileges`.
4. Compare the table list with the manifest, and every table's row count and
   canonical content hash.
5. Remove the container and temporary files.

It proves the backup is restorable. It does **not** restore anything to a
hosted database.

### Real recovery (manual, untested)

There is no script or tested procedure for restoring into a hosted database
(`infrastructure/backup/README.md`: "No hosted cutover"). If you must restore,
these are the steps the code and README imply. Treat it as a destructive
operation that needs explicit authorisation and an audit record.

1. Stop writes. Block the switches (`uploads`, `multipart`, `checkout` and all
   `worker_*`), then scale the API and worker to zero.
2. Pick the run: the newest `database/<run>/success.json` with
   `integrityVerified: true`.
3. Download `application.pgdump.enc` and `manifest.json.enc` for that run, and
   decrypt them with `decrypt()` from `infrastructure/backup/crypto.mjs` using
   the owner's key. There is no CLI wrapper for this.
4. Restore into a **new** database or schema, never over the live one, using
   `pg_restore --no-owner --no-privileges`. Recreate roles from
   `infrastructure/release/roles.sql` and re-apply `grants.sql`.
5. Run `scripts/migrate.mjs` with the migrator identity to bring the schema
   current. The checksums must match.
6. Before reopening, per the README:
   - reconstruct roles and ACLs;
   - check that the secrets match those in use when the backup was taken;
   - replay deletion tombstones from the ledger (the API does this at startup);
   - revoke all sessions;
   - confirm the B2 bindings (`storage_binding`) match the current bucket.
7. Point `DATABASE_URL` at the restored database, start the API, confirm
   `/health`, start the worker, then unblock switches one at a time.

Assets created after the backup will exist in B2 but not in the restored
database. Do not delete those objects. Reconciling them is not automated.

## Abandoned upload review

An abandoned upload is a session past `expires_at` that is not `PROTECTED` or
`EXPIRED`.

- **Count them (local only):** `npm run uploads:abandoned`
  (`scripts/list-abandoned-uploads.mjs`) prints `{"abandonedCounts":[{status,count}]}`.
  It is read-only. It loads `.env` and has no CA support, so it cannot be used
  against staging as written.
- **Count them on staging:** run the same query with the operator or
  audit-reader role over verified TLS:
  `SELECT status, count(*) FROM upload_sessions WHERE expires_at <= now() AND status NOT IN ('PROTECTED','EXPIRED') GROUP BY status;`
  The `staleUploads` metric gives the total.
- **Automatic cleanup:** with the `maintenance` schedule enabled, expired
  multipart sessions (10 minutes past expiry, never completed, not protected)
  get a `STALE_MULTIPART` job. It aborts only the storage-side multipart upload,
  releases the quota reservation, and marks the session and asset `EXPIRED`,
  with an audit row. It skips accounts under a data hold and never touches a
  protected or completed version. Uploads that failed with
  `STORAGE_UNAVAILABLE` but have not expired get an `UPLOAD_VERIFY` retry.
- **Single PUT uploads** that expire are not handled by the maintenance query,
  but they never reach `PROTECTED` without verification.
- **Staff actions:** `POST /internal/uploads/:id/retry` or `/abort` (through
  `/api/internal/uploads/...` with an `Idempotency-Key`) queue a staff upload
  job. It is run by `ADMIN_UPLOAD_JOBS`.
- Never delete object versions by hand to "clean up". A version may be the only
  copy of a customer's verified original.

## Incident runbooks

Every incident runbook starts the same way:

1. Note the time, and the `X-Request-ID` or alert code if you have one.
2. Check `/health`, the worker heartbeat and `GET /internal/operations/metrics`.
3. Prefer blocking a kill switch to changing data.
4. Record what you changed. Staff console actions are audited automatically;
   SQL is not, so log it in the incident record.

### API down

| Step | Action |
| --- | --- |
| Confirm | `/health` times out or returns 503; the website `/status` shows Unavailable. |
| Crash on start | Railway logs show `API_STARTUP_FAILED` or the wrapper's "configuration refused" message. Compare variables with `configuration.md`. Common causes: a boolean not exactly `true`/`false`; a closed flag missing (the wrapper needs explicit `false`); `AUDIT_ARCHIVE_KEY` or `LIFECYCLE_LEDGER_KEY` missing or not 64 hex; `/data` volume missing or with loose permissions; CA PEM missing; `TRUST_PROXY` not `false` (on `main`); database or B2 unreachable; bucket ACL not owner-only or versioning not `Enabled`. |
| Running but 503 | The database is unreachable. See next runbook. |
| Rate limiting everyone | On `main`, every customer shares the web server's IP bucket (30 auth requests per 10 min). A burst of failed logins locks everyone out of signing in. Mitigation until PR #2: wait out the window (10 min). After PR #2, set `TRUST_PROXY` and `CLIENT_IP_FORWARD_SECRET`. |
| Recover | Redeploy the last good image. Migrations are additive, so older code usually tolerates the newer schema. |

### Database unreachable

1. `/health` shows `"database":"down"`. Alert `DATABASE_UNAVAILABLE` is stored
   only if the database comes back, so rely on external monitoring.
2. Check the Supabase status page and project. Confirm the CA certificate has
   not changed (`DATABASE_CA_PEM`) and the role password has not been rotated
   without updating `DATABASE_URL`.
3. Check pool exhaustion. On `main` each process has at most 5 connections and
   2-second timeouts. PR #2 raises the pool size and adds a 60 s
   idle-in-transaction timeout.
4. Customer data stays safe while the database is down: uploads cannot complete
   verification, so nothing is marked `PROTECTED` incorrectly. Clients retry.
5. After recovery, watch `deadJobs` and `staleUploads`, and run maintenance.

### B2 / storage errors

1. Symptoms: `STORAGE_UNAVAILABLE` alert, upload sessions failing with
   `STORAGE_UNAVAILABLE`, or the API refusing to start in production.
2. Check that the B2 application key is valid and still scoped to the bucket,
   that the bucket is still private (the ACL must list only the owner) and that
   versioning is still reported as `Enabled`. **Never** "fix" this by making the
   bucket public or relaxing the ACL check.
3. Check the B2 status page and the endpoint and region pair (`B2_S3_ENDPOINT`
   must be `https://s3.<B2_REGION>.backblazeb2.com`).
4. If needed, block `uploads` and `multipart` while you investigate. Existing
   protected objects are not affected.
5. After recovery, `MAINTENANCE` queues `UPLOAD_VERIFY` for sessions that
   failed with `STORAGE_UNAVAILABLE` and have not expired.
6. Changing the bucket, endpoint, provider or storage environment changes the
   storage binding hash, and existing assets will refuse to verify or download.
   Rotating keys is safe.

### Paystack webhook failures

1. Symptoms: `BILLING_WEBHOOK_FAILED` log lines, a `billingFailures` spike, or
   the `BILLING_FAILURE_SPIKE` alert.
2. A 401 "Invalid webhook" means a signature mismatch. The webhook is verified
   with HMAC-SHA512 of the raw body using `PAYSTACK_SECRET_KEY`. Check that the
   key on Railway matches the Paystack dashboard environment (TEST on staging)
   and that the dashboard URL is
   `https://<API_PUBLIC_ORIGIN>/billing/webhooks/paystack`.
3. A 400 "Invalid event" means the body is not JSON or is missing
   `event`/`data`. Bodies over 256 KiB are rejected.
4. Processing is idempotent (`billing_webhook_events`), so Paystack retries and
   manual resends are safe.
5. Missed events are recovered by reconciliation. Make sure the `billing`
   schedule is enabled and `worker_billing` is not blocked, or reconcile one
   account with `POST /internal/billing/users/:id/reconcile`.
6. Never change entitlements by hand to match what a customer says they paid.
   A failed payment moves the account into grace or over-quota states; it never
   deletes data.

### Email failures

1. In production, email is queued in `durable_email` and sent by the **worker**.
   Start with the worker: is the heartbeat live? Is `worker_email` blocked?
2. Check `EMAIL` jobs: `SELECT state, count(*), max(attempts) FROM durable_jobs WHERE kind='EMAIL' GROUP BY state;`
   Failed jobs retry with backoff for up to 8 attempts, then go `DEAD`, and the
   email row is marked `DEAD`.
3. Check the provider. For Resend, `RESEND_API_KEY` must match `re_...` and
   `SMTP_FROM` must be a verified sender. For SMTP, check host, port 465 or 587,
   TLS and credentials.
4. A queue failure when creating the email (for example a bad
   `MFA_ENCRYPTION_KEY`) records `ACCOUNT_EMAIL_QUEUE_FAILED` in
   `operational_security_events`. The customer still sees the generic message.
5. Verification and reset payloads are wiped after 24 hours, and others after
   7 days, so very old queued mail will not be sent. Ask the customer to request
   a new link.
6. Backup job alerts use a separate Resend key. Test them with the workflow mode
   `alert-test`.

### Integrity verification failure

1. Symptom: a `PROTECTED_INTEGRITY_ISSUE` (CRITICAL) alert from
   `INTEGRITY_SAMPLE`, or a `verificationFailures` spike for new uploads.
2. For the sampled asset, `assets.cleanup_integrity_state` is set to `INVALID`
   (object missing, size or checksum mismatch, or versioning unavailable) or
   `UNKNOWN` (storage unreachable). The asset row stays `PROTECTED`. Nothing is
   deleted or re-uploaded automatically.
3. Find affected assets:
   `SELECT id, user_id, cleanup_integrity_state, cleanup_integrity_checked_at FROM assets WHERE cleanup_integrity_state IN ('INVALID','UNKNOWN');`
4. For `UNKNOWN`, fix storage first, then let sampling run again.
5. For `INVALID`, treat it as possible data loss:
   - block `free_up_space` (already off in production) and any deletion
     flows;
   - check in B2 whether the exact `storage_version_id` exists;
   - check for lifecycle rules or manual deletions;
   - preserve evidence;
   - contact the customer so they keep their device original. The app must never
     have deleted it automatically.
6. A spike in failed verifications for **new** uploads usually means clients
   are sending wrong checksums or sizes, or storage is degraded. Those uploads
   are simply not protected; clients retry.

### Stuck or dead jobs

1. `GET /internal/operations/jobs`, `DEAD_JOBS` or `WORKER_BACKLOG` alerts.
2. Is the worker alive (heartbeat)? Is the job kind paused by a kill switch? Is
   its schedule enabled?
3. `RUNNING` jobs with an expired `lease_until` are reclaimed on the next claim.
   If attempts are exhausted they become `DEAD` with `LEASE_EXHAUSTED`.
4. `last_error_code` holds only `JOB_FAILED` or `LEASE_EXHAUSTED`. The real
   cause is not stored (by design, to avoid leaking data). Reproduce the problem
   with the relevant subsystem (storage, email, Paystack).
5. Side effects of dead jobs: dead `ACCOUNT_DELETE` jobs put the request and the
   user into `FAILED_REVIEW`; dead `EMAIL` jobs mark the email `DEAD`; dead
   `PRIVACY_EXPORT` jobs mark the export `FAILED`.
6. Requeueing a dead job: there is no tool for this. Staff can retry lifecycle
   work (`POST /internal/lifecycle/accounts/:user/retry`) and uploads
   (`POST /internal/uploads/:id/retry`). For other kinds, a manual
   `UPDATE durable_jobs SET state='PENDING', attempts=0, available_at=now(), lease_id=NULL, lease_until=NULL WHERE id=...`
   is possible but not reviewed. Record it, and never requeue deletion work
   without explicit authorisation.
7. Throughput: the supervisor runs one job per child, with a 15-second pause
   between children. A large backlog drains slowly. See Known gaps.

### Leaked secret rotation

General order: create the new secret, update it on every consumer (API and
worker on Railway, Vercel or GitHub where relevant), redeploy or restart, then
revoke the old one. Never paste either value into a ticket or chat.

| Secret | Consumers | Rotation notes |
| --- | --- | --- |
| `DATABASE_URL` password (runtime, worker or migrator login) | Railway API, worker, migrate job | Change the role password in Supabase, then update `DATABASE_URL`. A short outage is expected. |
| Backup role password | `BACKUP_SOURCE_JSON` (GitHub) | Change the password and update the secret. Run `monitor`, then `daily`. |
| `B2_KEY_ID` / `B2_APPLICATION_KEY` | Railway API and worker | Create a new key with the same scope, swap it in, then delete the old one. Safe: credentials are not part of the storage binding. |
| `BACKUP_B2_JSON` | GitHub | New scoped key for the backup bucket with prefix `database/`. |
| `PAYSTACK_SECRET_KEY` | Railway API and worker | Roll the key in the Paystack dashboard. The same key verifies webhooks, so update both services together. Expect webhook 401s until it is updated. Then reconcile. |
| `RESEND_API_KEY` | Railway API and worker | Create a new sending-only key, swap it in, revoke the old one. |
| `BACKUP_ALERT_RESEND_KEY` | GitHub | As above. Test with `alert-test`. |
| SMTP password | Railway API and worker | Provider-specific |
| `RATE_LIMIT_KEY_SECRET` | Railway API and worker | Safe to rotate. Rate-limit buckets reset. |
| `CLIENT_IP_FORWARD_SECRET` **(added by PR #2, pending merge)** | Railway and Vercel | Update both at the same time. During the gap the API ignores the header and falls back to the socket IP. |
| `MFA_ENCRYPTION_KEY` | Railway API and worker | **No rotation tooling.** It encrypts staff MFA material and queued emails. A new key makes existing staff credentials and queued email unreadable: staff must re-enrol through `scripts/staff-authenticator.mjs` (RECOVER/ENROLL with two operators), and pending email is lost. Treat a leak as an incident and plan the re-enrolment. |
| `LIFECYCLE_LEDGER_KEY` | Railway API and worker | **No rotation tooling.** The tombstone ledger is encrypted with it, and startup replay reads it. A new key without re-encrypting the ledger breaks startup. Needs a designed procedure. |
| `AUDIT_ARCHIVE_KEY` | Railway API and worker | **No rotation tooling.** Old archive files stay under the old key; keep it to read them. |
| `PRIVACY_EXPORT_KEY`, `LIFECYCLE_IDENTITY_HMAC_KEY` | Railway API and worker | No rotation tooling. Changing the HMAC key breaks matching of existing tombstone identities. |
| `BACKUP_ENCRYPTION_KEY` | GitHub, owner's offline copy | New backups use the new key. Keep the old key until all backups made with it have expired (30 days and more). |
| Staff passkeys or authenticators | `staff_credentials` | Revoke with `scripts/staff-authenticator.mjs` (REVOKE, two operators, ticket UUID). |
| Customer sessions | `sessions` | Staff: `POST /internal/users/:id/sessions/revoke`. |

After any secret leak, also run `npm run security:scan`, check Git history for
the value (the scanner does not), and review the audit tables for misuse.

## Known gaps before launch

- **Alerts are never delivered on `main`.** `AlertSink` is `PendingAlertSink`
  (`apps/api/src/hardening/operations.ts`, `observability.ts`). Fixed by PR #2
  (`ALERT_EMAIL_TO`), which is pending merge.
- **Client and worker failure reports are never delivered.** `ErrorSink` is
  `PendingErrorSink` (`apps/api/src/beta/module.ts`). There is no error-tracking
  vendor.
- **No external uptime or dead-man monitoring is configured.** The database
  outage alert depends on the database, and GitHub schedules can be dropped
  (`infrastructure/backup/README.md`).
- **No log shipping, log retention or log-based alerting** is defined.
  `logEvent` writes to stdout only.
- **No metrics exporter or dashboard.** Metrics are on-demand SQL behind staff
  endpoints (`apps/api/src/hardening/operations.ts`).
- **The health check covers the database only.** `/health` does not check
  storage, the worker or migration currency (`apps/api/src/health.controller.ts`).
- **All schedules start disabled, with no enable step.** `durable_schedules`
  rows are `enabled=false` (`apps/api/migrations/010_production_hardening.sql`,
  `015_data_lifecycle.sql`), and no code or deployment step enables them.
  Maintenance, observability, audit forwarding and integrity sampling do not run
  until someone enables them by SQL.
- **Worker throughput is very low.** `scripts/supervise-worker.mjs` runs one job
  per child process (`--max 1`), with a full Nest boot each time and a 15 s
  pause. That is roughly 2-3 jobs per minute at best, which may be too slow for
  email bursts or a reconciliation backlog.
- **Integrity sampling is slow.** It checks one asset of 32 MiB or less per hour
  (`sampleIntegrity` in `observability.ts`), and larger assets are never
  sampled.
- **Kill switches and the beta dashboard are unavailable on closed staging.**
  Both need `BETA_ALLOW_SUPPORT_TOOLS=true`, which needs beta enabled, and the
  Railway wrapper forbids both (`apps/api/src/beta/service.ts`,
  `infrastructure/railway/start.mjs`). Emergency switch changes on staging
  therefore need direct SQL, outside the audited endpoint.
- **There is no tooling to requeue dead jobs**, and failure causes are not
  stored (`last_error_code` is always `JOB_FAILED` or `LEASE_EXHAUSTED`,
  `apps/api/src/hardening/jobs.ts`).
- **Restoring a backup to a hosted database is untested and unscripted.** There
  is no decrypt CLI and no cut-over procedure (`infrastructure/backup/README.md`).
- **Backups do not cover the Railway volumes.** The deletion ledger and audit
  archive (`/data/ledger`, `/data/audit`) are not backed up, and the API and
  worker volumes are separate (`infrastructure/railway/README.md`).
- **There is no B2 media backup or replication.** Backups are database-only, and
  the media bucket has no documented replication or Object Lock.
- **Backup activation is unconfirmed.** The GitHub environment, read-only
  role, first scheduled run and inbox receipt are still marked pending in
  `infrastructure/backup/README.md`.
- **`uploads:abandoned` cannot target staging** (`scripts/list-abandoned-uploads.mjs`
  loads `.env` and has no TLS CA support).
- **There is no key rotation tooling** for `MFA_ENCRYPTION_KEY`,
  `LIFECYCLE_LEDGER_KEY`, `AUDIT_ARCHIVE_KEY` or `PRIVACY_EXPORT_KEY`.
- **Customers share one rate-limit bucket on `main`**, so one customer's failed
  logins can lock out everyone. Fixed by PR #2, pending merge.
- **Slow storage calls can hold user row locks on `main`**, and there is no
  idle-in-transaction timeout. Fixed by PR #2, pending merge.
- **Deletion and retention execution are disabled.** They wait on a reviewed
  policy and independent ledger acceptance (`.env.example`,
  `infrastructure/railway/README.md`). Account deletion is therefore not yet
  available to customers.
- **Physical iPhone PhotoKit upload integration is UNVALIDATED** (`AGENTS.md`),
  so incident handling for real device uploads is untested.
