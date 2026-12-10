# Data lifecycle, privacy requests and private beta admission

This guide covers what happens to a customer's data over the life of an account: account
deletion (with a cooling-off period, exact object deletion and a tamper-evident ledger), data
exports, retention, legal and security holds, and the private beta invitation and admission
system that currently controls who may use the service.

Everything here comes from the code. Older notes are historical detail only:
[docs/DATA_LIFECYCLE.md](../DATA_LIFECYCLE.md),
[docs/ACCOUNT_DELETION_AUDIT.md](../ACCOUNT_DELETION_AUDIT.md),
[docs/BETA_PRIVACY_NOTICE_DRAFT.md](../BETA_PRIVACY_NOTICE_DRAFT.md),
[docs/TESTFLIGHT_BETA.md](../TESTFLIGHT_BETA.md).

## Where things live

| Area | Code |
| --- | --- |
| Customer privacy endpoints | `PrivacyController` in `apps/api/src/hardening/operations.ts` |
| Privacy service (thin wrapper) | `apps/api/src/hardening/privacy.ts` |
| Deletion workflow, holds, replay | `apps/api/src/lifecycle/service.ts` |
| Deletion ledger (encrypted files) | `apps/api/src/lifecycle/ledger.ts` |
| Data export | `apps/api/src/lifecycle/exports.ts` |
| Retention runner | `apps/api/src/lifecycle/retention.ts` |
| Lifecycle settings | `apps/api/src/lifecycle/policy.ts` |
| Staff lifecycle endpoints | `LifecycleController` in `apps/api/src/hardening/operations.ts` |
| Worker job handlers | `OperationsWorker` in `apps/api/src/hardening/operations.ts` |
| Schema | `apps/api/migrations/010_production_hardening.sql` (first deletion tables), `015_data_lifecycle.sql` (current lifecycle) |
| Web pages | `apps/web/app/(control)/account/delete/page.tsx`, `apps/web/app/privacy/request/page.tsx`, `apps/web/components/account-deletion.tsx`, `account-export.tsx`, `privacy-controls.tsx` |
| Web proxy | `apps/web/app/api/privacy/[...segments]/route.ts`, `apps/web/lib/privacy.ts`, `deletion.ts`, `export-download.ts` |
| Private beta | `apps/api/src/beta/*`, `apps/api/migrations/011_private_beta.sql`, `apps/web/app/beta/invite/page.tsx`, `apps/web/components/beta-account.tsx`, `beta-operations.tsx` |

## Safety principles enforced in code

- Billing or quota state never creates deletion work. Migration 015's comment and the
  `lifecycle_refresh_state` function only change a status label (AGENTS.md rule 12).
- Every destructive step needs an explicit, re-authenticated customer request, a cooling-off
  period, an execution flag that is off by default, and no active hold (rule 20).
- Only exact, inventoried object versions are deleted. Any unexpected version stops the
  process for review.
- Deletion evidence (events, tombstones, hold history) is append-only. Triggers reject
  updates and deletes.
- A completed deletion is written to an encrypted ledger outside the database, so restoring
  an old database backup cannot bring the account back.

## Settings

From `lifecyclePolicy()` in `apps/api/src/lifecycle/policy.ts` and `validateConfiguration()`
in `apps/api/src/hardening/config.ts`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACCOUNT_DELETION_ENABLED` | `false` | Allows customers to request deletion. |
| `PRIVACY_RETENTION_APPROVED` | `false` | Must be `true` in production for deletion requests or execution (records that a reviewed retention policy exists). Start-up refuses `ACCOUNT_DELETION_ENABLED=true` without it. |
| `ACCOUNT_DELETION_EXECUTION_ENABLED` | `false` | Allows the worker to actually delete objects. Requires the ledger settings below. |
| `RETENTION_EXECUTION_ENABLED` | `false` | Allows the retention job to apply (otherwise dry run). |
| `DELETION_COOLDOWN_SECONDS` | 604800 (7 days) | Cooling-off period. Minimum 1 day in production, maximum 30 days. |
| `LIFECYCLE_BATCH_SIZE` | 50 | Assets or items per worker step (1-100). |
| `LIFECYCLE_RETRY_LIMIT` | 8 | Attempts per object before it goes to review (1-20). |
| `LIFECYCLE_LEDGER_DIR` | none | Absolute directory for the encrypted deletion ledger. Railway example uses `/data/ledger`. |
| `LIFECYCLE_LEDGER_KEY` | none | 64 hex chars (AES-256-GCM key) for the ledger. |
| `LIFECYCLE_IDENTITY_HMAC_KEY` | none | Optional 64 hex chars. If set, the tombstone stores an HMAC of the normalized email. |
| `PRIVACY_EXPORT_KEY` | none | 64 hex chars for encrypting export chunks. Outside production it falls back to `MFA_ENCRYPTION_KEY`. |
| `PRIVACY_EXPORT_RETENTION_HOURS` | 24 | Export lifetime (1-168). |
| `PRIVACY_EXPORT_BATCH_SIZE` | 250 | Rows per export chunk (1-500). |

`deletionAvailability()` (`apps/api/src/hardening/privacy.ts`) reports deletion as enabled
only if `ACCOUNT_DELETION_ENABLED=true`, execution is enabled, the policy is approved (in
production), and the `account_deletion` and `worker_privacy` beta switches are open. So in
practice self-service deletion is only offered when execution is also on.

## Lifecycle states

`account_lifecycle.state` (migration 015) is a per-account label:

| State | Set by |
| --- | --- |
| `ACTIVE` | default; cancellation of deletion; hold release with no pending request |
| `PAYMENT_PAST_DUE`, `GRACE_PERIOD`, `OVER_QUOTA`, `CANCELED_SUBSCRIPTION` | `lifecycle_refresh_state()` triggers on `subscriptions` and `development_entitlements` (projection only) |
| `DELETION_COOLDOWN` | deletion request |
| `DELETION_IN_PROGRESS` | worker starts deleting objects |
| `DELETION_PARTIAL` | an object hit the retry limit, a worker failure, or a known object reappeared |
| `RECOVERY_REVIEW` | unexpected storage version found |
| `LEGAL_HOLD`, `SECURITY_HOLD` | staff hold |
| `DELETED` | completion |
| `DELETION_REQUESTED` | listed in the schema but not set by any code (verified by search) |

The older `users.privacy_state` column (migration 010) is used for access checks:
`ACTIVE`, `DELETION_COOLDOWN`, `DELETION_IN_PROGRESS`, `DELETED`,
`DELETION_FAILED_REVIEW`.

## Account deletion

### 1. Customer request

Web: `/account/delete` (`apps/web/app/(control)/account/delete/page.tsx`) loads the account
email and renders `AccountDeletion`. The component first calls
`GET /api/privacy/deletion/availability`. If disabled it says self-service deletion is
unavailable and points to privacy support. Otherwise it explains the consequences, asks for
the password, the phrase `DELETE MY ACCOUNT` and a confirmation checkbox, and posts to
`/api/privacy/deletion` with an idempotency key.

API: `POST /privacy/deletion` (session) calls `LifecycleService.request()`:

1. Requires `ACCOUNT_DELETION_ENABLED=true` (and `PRIVACY_RETENTION_APPROVED=true` in
   production). Body may only contain `password`, `confirmation`, `idempotencyKey`.
2. Re-verifies the password (must be within 5 minutes of the transaction and the hash must not
   have changed).
3. If an active request exists, or one with the same idempotency key, returns it without a new
   cancellation token.
4. Otherwise, in one transaction:
   - inserts `deletion_requests` with state `COOLDOWN`, `not_before = now + cooldown`, a SHA-256
     hash of a random cancellation token, and the session id;
   - sets the user `status='DISABLED'`, `privacy_state='DELETION_COOLDOWN'`,
     `beta_state='EXITED_BETA'` and revokes all sessions;
   - queues the Paystack subscription for disabling (`billing_provider_jobs`), sets the
     subscription to cancel at period end, and fails any pending checkout;
   - sets lifecycle state `DELETION_COOLDOWN`, writes a `deletion_events` row and a
     `security_audit` row;
   - queues a "deletion requested" email (`lifecycle_notifications` plus `durable_email`);
   - enqueues an `ACCOUNT_DELETE` durable job.
5. Returns `requestId`, `state`, `notBefore` and the `cancellationToken`. The token is shown
   once and is not emailed. The web proxy clears the session cookie after this call.

The beta request guard also requires the `account_deletion` switch to be open for
`POST /privacy/deletion` (`apps/api/src/beta/module.ts`).

### 2. Cooling-off, status and cancellation

`/privacy/request` (`apps/web/app/privacy/request/page.tsx`) is a public page where the
customer enters the request id and cancellation code.

- `POST /privacy/deletion/status` returns a safe state: `COOLDOWN`, `IN_PROGRESS`,
  `CANCELLED`, `DELETED`, `PAUSED` (under a hold) or `REQUIRES_SUPPORT`.
- `POST /privacy/deletion/cancel` works only while the state is `COOLDOWN`, `not_before` is in
  the future, execution has not started, and there is no hold. It sets the request
  `CANCELLED`, re-activates the user, marks pending `ACCOUNT_DELETE` jobs done, and emails a
  cancellation notice. Subscription renewal stays cancelled. The customer must sign in again.
- Tokens only work for requests created in the last 30 days.

### 3. Worker execution

The `ACCOUNT_DELETE` job runs `LifecycleService.run()`. The `DELETION_SWEEP` schedule (every
300 s) re-enqueues due requests and pending re-deletions.

1. **Billing shutdown first.** Cancels the Paystack subscription and sets
   `billing_cancelled=true`. This happens even during cooling-off and survives cancellation.
2. Stops here unless execution is enabled, the cooling-off has passed, and there is no active
   hold.
3. **Inventory.** For each asset (in batches), lists every stored version
   (`storage.versionsForDeletion`). Known versions (the asset's verified version and completed
   upload versions) become `OBJECT` items, unfinished multipart uploads become `MULTIPART`
   items, and any other version becomes a `REVIEW` item. The manifest keeps a rolling SHA-256
   digest. At the end it is `FINALIZED`, or `REVIEW` (lifecycle `RECOVERY_REVIEW`) if any
   review item exists. A review manifest stops the process until staff act.
4. **Archive inventory** to the ledger (`ledger.publishInventory`) and set `archive_ready`.
5. **Execute items.** Sets the request `IN_PROGRESS`. Each item is leased for 2 minutes, the
   asset's key, provider and binding are rechecked, the exact version is deleted (or the
   multipart upload aborted), and deletion is confirmed by listing versions again. After
   `LIFECYCLE_RETRY_LIMIT` attempts an item goes to `REVIEW` and the account to
   `DELETION_PARTIAL`.
6. **Finish.** Re-scans every asset. A known version that reappeared is reset to pending; an
   unknown one creates a review item. If clean:
   - writes an encrypted tombstone to the ledger (`ledger.publish`);
   - queues the "completed" email (sent before the address is scrubbed);
   - scrubs personal data (`restorePII()`, despite its name): email becomes
     `deleted-<id>@deleted.invalid`, password hash is replaced, verification and reset tokens
     are deleted, session token hashes are replaced, devices are renamed and revoked, beta
     feedback is blanked, saved thumbnails and export chunks are deleted, media manifest
     source details are cleared, pending invites for the email are revoked;
   - inserts `account_deletion_tombstones`. Its trigger disables the user, revokes sessions,
     marks assets `privacy_deleted_at`, releases reservations, zeroes usage counters and
     cancels the subscription;
   - sets the request and lifecycle state `DELETED` and the manifest `COMPLETE`.

If any step throws, the account moves to `DELETION_PARTIAL` (or its hold state), a "partial"
email is queued, and the job retries with backoff. If the durable job is exhausted (`DEAD`),
`OperationsWorker.run()` marks the request `FAILED_REVIEW` and the user
`DELETION_FAILED_REVIEW`.

Retained records: `billing_transactions`, `billing_audit`, `security_audit`,
`deletion_events`, tombstones and hold history are not deleted (they are append-only by
trigger). The `assets` rows remain with `privacy_deleted_at` set.

### 4. Ledger and tombstone replay

`LifecycleLedger` (`apps/api/src/lifecycle/ledger.ts`) writes one file per deletion,
`<deletionId>.tombstone`, AES-256-GCM encrypted with `LIFECYCLE_LEDGER_KEY`, plus the
archived object inventory. Files and the directory must not be group/world accessible or
symlinks. Writes are atomic (temporary file, `link`, `fsync`) and conflicting rewrites are
refused.

On every API and worker start-up in staging/production (or whenever `LIFECYCLE_LEDGER_DIR`
is set), `replayTombstones()` runs (`apps/api/src/main.ts`, `scripts/run-durable-worker.mjs`):

- adopts older (pre-015) completed deletions that have no tombstone, after checking their
  evidence;
- for each ledger tombstone, re-inserts the database tombstone if missing, disables the
  user, revokes sessions, marks assets deleted, cancels the subscription, scrubs PII (unless
  held), and records a `lifecycle_replays` row;
- re-queues exact re-deletion (`lifecycle_redelete_items`, job `ACCOUNT_REDELETE`) of every
  archived object version. Unexpected extra versions are kept and flagged for review.

This is what protects against a database restore resurrecting a deleted account. It only
works if the ledger directory survives independently of the database.

The `lifecycle_account_fence` trigger also refuses to set a tombstoned user back to
`ACTIVE`.

### 5. Staff controls

Endpoints in `LifecycleController` (staff session; web console page `/admin/lifecycle`,
`apps/web/components/admin-lifecycle.tsx`):

| Endpoint | Permission | Purpose |
| --- | --- | --- |
| `GET /internal/lifecycle/metrics` | `overview` | Counts of lifecycle states, manifest items and replays. |
| `GET /internal/lifecycle/accounts/:user` | `users` | Lifecycle state, last 5 requests, active holds, item counts. |
| `POST /internal/lifecycle/accounts/:user/holds` | `account` (SUPERADMIN), exclusive | Place a `LEGAL_HOLD` or `SECURITY_HOLD` with reason `LEGAL_REVIEW`, `SECURITY_REVIEW` or `INCIDENT_RESPONSE`, or release one (`release: true, holdId`). Idempotent by `idempotencyKey`. |
| `POST /internal/lifecycle/accounts/:user/retry` | `account` (SUPERADMIN), exclusive | Reset `REVIEW` object/multipart items to pending and re-queue, reason `INCIDENT_RESPONSE`. Refused if any `REVIEW`-kind item or review manifest exists (scope review needed). |
| `POST /internal/lifecycle/retention/preview` | `account` (SUPERADMIN) | Dry-run the retention job. |

A hold blocks cancellation, execution, re-deletion and PII scrubbing during replay. Hold rows
cannot be deleted and can only be released once (`lifecycle_hold_immutable` trigger).

There is no staff endpoint that resolves a `REVIEW` manifest or unexpected versions; that
requires manual operator work (unverified procedure).

## Data export

Customers can download their account records (not their photos; originals are downloaded
separately).

API (`apps/api/src/lifecycle/exports.ts`, `apps/api/src/hardening/privacy.ts`):

| Endpoint | Purpose |
| --- | --- |
| `POST /privacy/export` | Re-authenticate with password, then create a `privacy_exports` row and a `PRIVACY_EXPORT` job. At most 3 active exports. |
| `GET /privacy/exports` | Last 20 exports with state. |
| `GET /privacy/exports/:id` | Result: manifest plus up to one batch of decrypted records (older combined view). |
| `GET /privacy/exports/:id/manifest` | Manifest only. |
| `POST /privacy/exports/:id/chunks/:sequence/authorize` | Returns a 60 second HMAC capability for one chunk. |
| `POST /privacy/exports/:id/chunks/:sequence/download` | Returns one chunk as NDJSON, given the capability. |

The worker builds the export a category at a time (up to 4 steps per job, then re-enqueues).
Categories: account, lifecycle, devices, sessions, entitlement, subscription, billing, assets,
mediaManifests, manifestResources, backupHistory, restoreHistory, accountEvents,
privacyRequests, deletionRequests. Each chunk (max 500 rows, 2 MB) is stored encrypted with
`PRIVACY_EXPORT_KEY` and its SHA-256. The final manifest lists chunk descriptors, says
`rawMediaIncluded: false`, and is capped at 10,000 chunks.

The web component `AccountExport` (`apps/web/components/account-export.tsx`) requests an
export, polls, verifies the manifest (`verifiedExportManifest` in
`apps/web/lib/export-download.ts`), downloads each chunk with a fresh capability, checks
hashes and counts in the browser, and saves the result with `requestBrowserSave`.

Exports expire after `PRIVACY_EXPORT_RETENTION_HOURS`. The `MAINTENANCE` job marks expired
`privacy_exports` as `EXPIRED` and clears their payload. Encrypted chunks are deleted by the
retention job (below) only if retention execution is enabled and the policy row is approved.

The beta guard requires the `privacy_export` switch open for `POST /privacy/export`.

## Retention

Migration 015 creates `retention_policies` with one row per category:

| Category | Class |
| --- | --- |
| `privacy_exports` | `DELETE` (24 hours) |
| `tombstones` | `TOMBSTONE` |
| all others (`upload_sessions`, `multipart_sessions`, `failed_jobs`, `audit_logs`, `auth_events`, `security_events`, `billing_records`, `deletion_records`, `temporary_artifacts`, `restore_temp_files`, `cleanup_proofs`, `support_logs`, `invites`) | `RETAIN` |

Every row starts `legal_approval='PENDING'` and `enabled=false`. A check constraint only
allows `enabled` when approved and, for `DELETE`/`ANONYMIZE`, a duration is set.

`LifecycleRetentionService.run()` (`apps/api/src/lifecycle/retention.ts`) is the only
implemented deletion: it removes expired export chunks for accounts without holds, if the
`privacy_exports` policy is enabled and approved. Every run is recorded in `retention_runs`
with a digest of the policies. It never deletes media. The `lifecycle-retention` schedule
runs it daily (in apply mode only if `RETENTION_EXECUTION_ENABLED=true`).

Other housekeeping in `OperationsWorker.maintenance()`: clears encrypted email payloads after
7 days (24 hours for verify/reset), deletes expired rate-limit and staff challenge rows,
rejects expired local cleanup proofs.

There is no API or UI to approve or enable retention policies; it must be done in SQL.

## Notifications

`LifecycleService.notify()` queues one email per request per event: `REQUESTED`,
`CANCELLED`, `PARTIAL`, `COMPLETED`. The `durable_email` worker sends them; deletion emails
are sent even after the account is disabled (`apps/api/src/hardening/email.ts`).

## Private beta: invitations and admission

The private beta controls who can create an account and which features they can use while
the service is not yet public.

### Configuration

`betaConfiguration()` in `apps/api/src/beta/config.ts`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BETA_ENABLED` | `false` | Beta mode. Must be on for any `BETA_ALLOW_*` flag. Refused when `APP_ENV=production`. |
| `BETA_INVITE_REQUIRED` | `true` | Must stay true in beta mode. |
| `BETA_ALLOW_REAL_MEDIA`, `BETA_ALLOW_B2` | `false` | Real customer uploads (requires B2). |
| `BETA_ALLOW_PAYMENTS` | `false` | Paystack TEST payments only (`sk_test_` key and `PAYSTACK_ENVIRONMENT=TEST`). |
| `BETA_ALLOW_FREE_UP_SPACE` | `false` | Refused at start-up: "Destructive beta feature needs separate enablement approval". |
| `BETA_ALLOW_SUPPORT_TOOLS` | `false` | Enables staff invite and beta tools. |
| `BETA_ENVIRONMENT_ID`, `BETA_RELEASE_ID` | none | UUIDs binding acceptance evidence to this environment and release. |
| `BETA_DATABASE_NAME`, `BETA_EXPECTED_BUCKET` | none | Must match the database name and B2 bucket in production. |
| `BETA_MAX_USERS` | 25 | Cohort size. |
| `BETA_MAX_STORAGE_BYTES` | 125 GB | Total beta storage. |
| `MAX_USER_STORAGE_BYTES` | 5 GB | Per user. |
| `MAX_ACTIVE_DEVICES` | 3 | Per user. |
| `MAX_CONCURRENT_UPLOADS` | 3 | Per user. |
| `MAX_SINGLE_FILE_SIZE` | 1 GiB | Per file. |
| `MAX_DAILY_UPLOAD_BYTES` | 5 GB | Per user per UTC day. |
| `BETA_MIN_APP_VERSION` | none | Minimum `X-App-Version` for uploads. |
| `BETA_PRIVACY_NOTICE_URL`, `BETA_TERMS_URL` | none | HTTPS URLs on the web origin (production). |
| `BETA_DEPLOYMENT_FINGERPRINT` | none | Must equal `deploymentFingerprint()`; uploads must send it as `X-Environment-Fingerprint`. |

### Schema (migration 011)

| Table / column | Purpose |
| --- | --- |
| `beta_environment` | Single row: environment id and `resource_hash` (hash of database host/port/name, bucket and storage environment). |
| `beta_acceptance` | Evidence gates per environment and release: `gate`, `status` (`PASS`/`PENDING`/`BLOCKED`), `evidence_id`, `approved_by`. |
| `beta_invites` | Invitations: normalized email, SHA-256 of the capability, status `PENDING`/`REDEEMED`/`REVOKED`, 7 day expiry. One pending invite per email. |
| `users.beta_state` | `NOT_INVITED`, `INVITED`, `ACTIVE_BETA`, `SUSPENDED_BETA`, `EXITED_BETA`. |
| `users.beta_terms_version`, `beta_privacy_version`, `beta_acknowledged_at` | Acknowledgement of the current release's notices. |
| `beta_switches` | Kill switches (all open by default): `registration`, `activation`, `uploads`, `multipart`, `downloads`, `checkout`, `admin_mutation`, `free_up_space`, `account_deletion`, `privacy_export`, `worker_upload`, `worker_billing`, `worker_privacy`, `worker_email`, `worker_operations`. Migration 013 adds `restore`. |
| `beta_daily_uploads` | Per-user daily byte counter. |
| `beta_feedback` | Feedback (category, message up to 2000 chars, app version). |
| `beta_worker_heartbeat` | Worker liveness for the dashboard. |
| `beta_error_outbox` | Safe error reports waiting for an external error service. |

### Acceptance gates

Gates are recorded offline with `scripts/beta-acceptance.mjs`, which requires a JSON request on
stdin with `--request-stdin --apply`, two different operator ids and an evidence id. Mandatory
gates (`mandatoryGates` in `config.ts`): `INFRASTRUCTURE`, `HOSTED_API`, `HOSTED_DB`, `EMAIL`,
`WORKERS`, `BACKUP`, `ALERTS`, `AUDIT`, `STAFF_MFA`, `SECURITY_REVIEW`, `LEGAL`. Feature
admissions (`apps/api/src/beta/admission.ts`) add:

| Admission | Extra gates |
| --- | --- |
| `REAL_MEDIA` | `B2`, `NATIVE_CONNECTOR`, `IPHONE`, `DISTRIBUTION` |
| `RESTORE` | `B2`, `NATIVE_CONNECTOR`, `APPLE_DEVICE`, `SECURE_DOWNLOAD`, `PHOTOKIT_RESTORE` |
| `PAYMENTS` | `PAYSTACK`, `APPROVED_PRICES`, `BILLING_REVIEW`, `WEBHOOK`, `BILLING_WORKER`, `PAYMENT_SUPPORT` |
| `FREE_UP_SPACE` | real media gates plus `COMPLETE_MANIFEST`, `DESTRUCTIVE_IPHONE`, `ICLOUD_REVIEW`, `CLEANUP_LEGAL`, `RESTORE`, `CLEANUP_RECONCILIATION` |

Each admission decision is logged in `beta_admission_audit` (migration 012). With beta mode on, API start-up
(`BetaPolicy.startup()`) refuses to run unless the environment binding and all required gates
for the enabled features are PASS.

### Invitation flow

1. **Staff create an invite** (`POST /internal/beta/invites`, reason `SUPPORT_REQUEST`). Needs
   `BETA_ALLOW_SUPPORT_TOOLS=true`, a SUPERADMIN or SUPPORT role, the `STAFF_MFA` gate in
   production, the `registration` switch open, and free capacity (users plus pending invites
   below `BETA_MAX_USERS`). It returns a one-time capability, valid 7 days. The console shows
   it in a password field (`apps/web/components/beta-operations.tsx`). Staff must send the
   invite link to the person themselves; the code sends no invitation email.
2. **The invitee opens** `/beta/invite#token=<capability>` (`apps/web/app/beta/invite/page.tsx`).
   The token is read from the URL fragment and removed from the address bar.
3. **Redeem** (`POST /beta/redeem`): email, password and capability. Creates the user with
   `beta_state='INVITED'`, marks the invite redeemed and sends a verification email. The
   response is always the same generic message.
4. **Verify email** through the normal account flow.
5. **Acknowledge notices** (`POST /beta/acknowledge` with `privacy: true, terms: true`) on the
   account page (`apps/web/components/beta-account.tsx`). Requires the `LEGAL` gate and stores
   the release id as the acknowledged version.
6. **Staff approve** (`POST /internal/beta/accounts/:id` with state `ACTIVE_BETA`, SUPERADMIN
   only). Requires a verified, acknowledged, invited account, the `activation` switch open, all
   mandatory gates, and cohort space. Every transition revokes the user's sessions. Staff can
   also suspend (`SUSPENDED_BETA`) or exit (`EXITED_BETA`); media is preserved.

`POST /auth/register` is forbidden in beta mode ("Invitation required"). The web
`/register` page shows "Invitation required" whenever `BETA_ENABLED=true` or
`NODE_ENV=production`.

### Beta enforcement on requests

`BetaRequestGuard` (a global guard in `apps/api/src/beta/module.ts`) and `BetaPolicy.upload()`:

- Uploads require: environment binding, `uploads` (and `multipart`) switch open, account
  `ACTIVE_BETA` with current acknowledgements, `REAL_MEDIA` admission, matching deployment
  fingerprint and minimum app version, and the per-user, per-day, concurrency, device and
  cohort-total limits above.
- Downloads need the `downloads` switch; checkout and plan changes need `checkout`, payments
  enabled and the `PAYMENTS` admission; staff mutations need `admin_mutation`.
- Worker job kinds are paused when the matching `worker_*` switch is blocked
  (`BetaPolicy.pausedJobs()`).
- On staging with beta mode off, uploads are refused except in the owner device test, and
  staff routes need the `STAFF_MFA` gate unless the owner read-only console is configured.

### Other beta endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /beta/status` | Beta state, email verified, acknowledged, notice URLs. |
| `GET /beta/admission` | Which features are accepted for this user (also checks storage health, switches and quota). |
| `POST /beta/feedback` | Up to 5 per day; rejects messages containing links, bearer tokens, secret keys, object paths or passwords. |
| `POST /beta/errors` | Records a `CLIENT_CRASH` in `beta_error_outbox`. |
| `GET /internal/beta/dashboard`, `GET /internal/beta/invites` | Staff view of states, workers, switches, usage, gates, invites. |
| `POST /internal/beta/invites/:id/revoke` | Revoke a pending invite. |
| `POST /internal/beta/switch` | Block or open a kill switch (SUPERADMIN, reason `SECURITY_INCIDENT`). |

All staff beta actions are written to `security_audit`.

## Tests

`apps/api/test/lifecycle.integration.ts` (46), `lifecycle.test.ts` (21),
`export-advancement.test.ts`, `hardening.integration.ts`, `beta.integration.ts` (94),
`beta.test.ts`, `owner-device-test.test.mjs`; web: `account-deletion.test.tsx`,
`privacy.test.ts`, `export-download.test.ts`, `beta.test.ts`.

## Known gaps before launch

- **Deletion is off everywhere by default and has not been accepted.** `ACCOUNT_DELETION_ENABLED`,
  `ACCOUNT_DELETION_EXECUTION_ENABLED` and `PRIVACY_RETENTION_APPROVED` are `false` in
  `.env.example`, `infrastructure/railway/environment.example` and
  `infrastructure/vercel/staging.env.example`; `.env.example` notes execution "remains disabled
  pending reviewed policy and independent ledger acceptance".
- **No reviewed retention policy.** Every `retention_policies` row is `legal_approval='PENDING'`
  and `enabled=false`; only export-chunk cleanup is implemented; there is no API/UI to approve
  policies (`apps/api/migrations/015_data_lifecycle.sql`, `apps/api/src/lifecycle/retention.ts`).
- **Ledger storage must be durable and independent of the database.** The ledger is a local
  directory (`LIFECYCLE_LEDGER_DIR`, example `/data/ledger`); a persistent Railway volume that
  survives redeploys and is backed up separately is required and not verified in the repo
  (`apps/api/src/lifecycle/ledger.ts`, `infrastructure/railway/environment.example`).
- **Audit archive similarly needs a durable directory** (`AUDIT_ARCHIVE_DIR`), and without it
  the audit sink is `PendingAuditSink`, so `AUDIT_FORWARD` jobs keep failing
  (`apps/api/src/hardening/operations.ts`, `apps/api/src/beta/archive.ts`).
- **No staff tooling to resolve review cases.** `REVIEW` manifests, unexpected versions and
  `lifecycle_replays` in `REVIEW` require manual operator work; the retry endpoint refuses
  them (`apps/api/src/lifecycle/service.ts` `retry()`).
- **Backups of B2 data and database are not purged on deletion**; the UI text says backup
  copies expire under their retention schedule, and replay relies on the ledger
  (`apps/web/components/account-deletion.tsx`, `apps/api/src/lifecycle/service.ts`).
- **Error and alert delivery are stubs.** `ErrorSink` is `PendingErrorSink` ("Error vendor
  pending") and `AlertSink` is `PendingAlertSink` (`apps/api/src/beta/module.ts`,
  `apps/api/src/beta/errors.ts`, `apps/api/src/hardening/operations.ts`). PR #2 (pending merge)
  adds alert emails via `ALERT_EMAIL_TO` with `EMAIL_PROVIDER=resend`.
- **Invitations are delivered by hand.** Staff copy a one-time capability; no invite email
  exists (`apps/api/src/beta/service.ts` `invite()`, `apps/web/components/beta-operations.tsx`).
- **Beta gates are evidence records, not automated checks.** All mandatory gates
  (`INFRASTRUCTURE` ... `LEGAL`, `STAFF_MFA`) must be recorded as PASS with
  `scripts/beta-acceptance.mjs`; the repo does not show which have passed (unverified).
- **Legal documents are drafts.** Notice URLs are required config, and
  `docs/BETA_PRIVACY_NOTICE_DRAFT.md` is a draft; the web app has no privacy policy or terms
  page (`apps/api/src/beta/config.ts` `noticeURLs()`, `apps/web/app`).
- **No public launch path.** Beta mode cannot run in `APP_ENV=production`, but the web
  `/register` page always shows "Invitation required" when `NODE_ENV=production`, and
  `CUSTOMER_REGISTRATION_ENABLED` must be `false` in staging/production yet is not read
  elsewhere; the public sign-up design for launch is undefined
  (`apps/web/app/register/page.tsx`, `apps/api/src/hardening/config.ts`).
- **`DELETION_REQUESTED` lifecycle state is unused** (`apps/api/migrations/015_data_lifecycle.sql`).
- **Free-up-space (device cleanup) is blocked** in beta by start-up refusal and needs separate
  approval (`apps/api/src/beta/policy.ts` `startup()`).
- **Physical iPhone validation is pending** for the `IPHONE`, `APPLE_DEVICE` and
  `PHOTOKIT_RESTORE` gates that real-media and restore admissions depend on (AGENTS.md: physical
  iPhone PhotoKit upload integration remains UNVALIDATED).
