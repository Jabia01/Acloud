# ACL-007 Archive plans

Status: approved by the owner on 2026-12-20 with all defaults, except restores
above the free allowance cost ₦100 per GB. Steps 1 and 2 implemented, including
Paystack payment for paid restores and the web restore page. Step 3 implemented,
including the 90-day move for free accounts (step 3b). Step 4 (iOS cold-storage badges) built 2026-12-21.
Full spec (Claude Doc): https://claude.ai/artifact/YRatQWi7VoaRWzuB74gccr

Acloud adds a second, cheaper line of plans that keep files in cold storage.
Files are safe but slow to bring back (hours, not seconds). Every existing
data-safety rule in AGENTS.md still applies; AGENTS.md carries the one narrow
exception this feature needs (removing a hot copy after a verified archive copy).

## Rollout

Each step is its own pull request and sits behind a server kill switch.

1. **Archive copy (this step).** Every protected file gets a verified copy in a
   separate private cold-archive bucket. Nothing is removed from B2. Account
   deletion removes the archive copies too.
2. **Restores.** Request a file back from the archive, with the free monthly
   allowance and ₦100 per GB above it. Switch: `archive_restores`.
3. **Archive plans.** Plan rows and prices, checkout on the web, the 90-day move
   for free accounts, and removal of the B2 copy for archive-plan accounts only.
   Switch: `archive_tiering`.
4. **iOS.** Badges and copy that show which files are in cold storage and how
   long a restore takes. No prices or checkout links in the app.

## Step 1 behaviour

- A sweep (durable schedule `archive_sweep`, every 5 minutes, disabled by
  default) finds PROTECTED files with no archive copy and queues one
  `ARCHIVE_COPY` job per file, up to 200 per pass.
- Only files of ACTIVE accounts with no deletion request in progress are copied.
- The job reads the exact verified B2 version on the server, hashes every byte it
  sends, and finishes the archive object only when the size and SHA-256 match the
  protected original. Each 64 MiB part carries its own checksum. The archive must
  then report the same size.
- Only then is the copy marked `VERIFIED`, inside a transaction that re-checks
  the account and the file. If anything changed (for example a deletion started),
  the copy is removed again and marked `DELETED`.
- A mismatch is never `VERIFIED`; the object is removed and a critical
  `ARCHIVE_INTEGRITY_ISSUE` alert is raised. After 8 failed attempts the copy is
  marked `FAILED` and an `ARCHIVE_COPY_FAILED` alert is raised.
- Archive keys are neutral (`archive/<8 hex>/<asset id>`): no user id, filename or
  path. Logs carry only codes.
- One archive copy per file (archive plans keep a single archive copy).
- Every copy, discard and deletion writes a `security_audit` row.

## Account deletion

- Account deletion removes every archive copy before it can complete. Deletion
  does not finish while any copy remains.
- A copy that is still running is marked `DELETED` at once; its job then discards
  what it wrote, and the sweep deletes the key a second time after the job's lease
  ends.
- Replaying a deletion after a database restore removes archive copies first.
- If archive settings are removed while copies exist, deletion stops and goes to
  staff review instead of leaving data behind.

## Step 2 behaviour (restores)

- `POST /restores/quote` with up to 1,000 item ids (`kind` `STANDARD` or
  `LOST_PHONE`). Only PROTECTED items with a `VERIFIED` archive copy can be
  quoted. The quote shows total bytes, free allowance used, paid bytes and the
  price: whole GB above the allowance, rounded up, at ₦100 per GB. It is valid
  for 30 minutes and reserves nothing.
- `POST /restores/:id/confirm` re-prices under the account lock. A free restore
  starts at once and counts against the monthly allowance (`restore_usage`, UTC
  calendar month). A paid restore moves to `PAYMENT_REQUIRED`, answers HTTP 402
  and starts nothing.
- `POST /restores/:id/checkout` opens a one-off Paystack card payment for the
  exact quoted amount, with a server-generated `restore-<uuid>` reference (one open
  checkout per request, reused for 30 minutes). The restore starts only after the
  server verifies the transaction with Paystack: reference, amount, currency, test
  or live environment and status. The `charge.success` webhook, `POST
  /restores/:id/payment/verify` (return from Paystack) and the restore sweep
  (missed webhooks, for a day) all settle through the same locked path, so a
  replay starts nothing twice. Every payment is also written to
  `billing_transactions`.
- A payment that lands when nothing can start (account deletion begun, request
  cancelled, or already paid) is kept as `REVIEW` for a staff refund.
- Free allowance comes from `billing_plans.restore_allowance_bytes` (0 on every
  plan until step 3 adds archive plans).
- Daily cap per account (`RESTORE_DAILY_CAP_BYTES`, default 200 GB). A lost-phone
  restore ignores it and opens one 7-day window every 12 months.
- One `ARCHIVE_RESTORE` job per item asks the provider for a Bulk restore, then
  the `archive_restore_sweep` schedule (every 15 minutes) re-polls until the
  file is readable. The file is copied into a private staging key in the hot
  bucket (`restores/<8 hex>/<item id>`), hashed on the way in, then read back and
  hashed again. Only a matching copy becomes `READY`; anything else is deleted.
- `POST /restores/:id/items/:asset/download` returns the existing short-lived
  download link for the staged copy only. `GET /restores` and `GET /restores/:id`
  show progress.
- Staged copies are deleted 7 days after the request is ready, with an audit row.
  The archive copy is never touched by a restore.
- Account deletion removes staged copies and cancels open requests before it can
  complete; a restore in flight discards what it staged.

## Server controls

- `ARCHIVE_COPY_ENABLED=true` and archive settings (`ARCHIVE_*` in the env
  templates). Separate bucket and key from B2; the bucket must be private.
- Kill switch `archive_copy` in `beta_switches` (starts blocked). Migration 021
  also adds `archive_tiering` and `archive_restores`, both blocked, for later steps.
- Schedule `archive_sweep` (disabled by default).
- Provider: OVHcloud Cold Archive v2 by default (`ovh_cold_archive`), AWS S3
  Glacier Deep Archive as fallback (`aws_deep_archive`). Local tests use MinIO.
- Bucket rule: abort incomplete multipart uploads after 1 day.
- Restores: switch `archive_restores` (starts blocked), schedule
  `archive_restore_sweep` (disabled by default), `RESTORE_PRICE_PER_GB_MINOR`
  (10000 = ₦100) and `RESTORE_DAILY_CAP_BYTES`. Migrations 022 and 023. Paid restores also need
  billing switched on (`BILLING_ENABLED` and a Paystack key).

## Turning step 1 on

1. Merge, then run the migrate job (migration 021) and re-apply grants.
2. Create the archive bucket and a key limited to it; add the `ARCHIVE_*`
   variables to the worker (and API) and set `ARCHIVE_COPY_ENABLED=true`.
3. In staff web /admin, open the `archive_copy` switch.
4. Enable the schedule:
   `UPDATE durable_schedules SET enabled=true WHERE name='archive_sweep';`
5. Watch `archive_copies` counts by state and the alert feed.

Stop at any time by blocking `archive_copy` or disabling the schedule. Existing
copies stay; nothing in B2 is touched.

## Owner decisions (2026-12-20)

- Free files move to archive after 90 days; disclosed at sign-up and again 14
  days before the first move (step 3).
- OVHcloud Cold Archive v2, AWS fallback.
- Archive plans keep a single archive copy.
- Acloud pays to bring files back when someone moves from Archive to Regular.
- The B2 original is removed only for archive-plan accounts, 7 days after a
  verified archive copy, with a per-file audit entry (step 3).
- Restores above the monthly allowance: ₦100 per GB. A lost-phone restore uses
  the same price but ignores the daily cap.
- Line-up: Regular 32 GB to 1 TB (2 TB dropped); Archive 128 GB ₦699, 256 GB
  ₦1,199, 512 GB ₦1,999, 1 TB ₦3,499, 2 TB ₦6,999, 5 TB ₦16,999; annual is 10x
  monthly; free restores 2/2/2/3/5/10 GB a month; "request more storage" option
  (Archive ₦3,499/TB, Regular ₦17,999/TB, minimum 3 TB). Price list changes land
  with step 3.

## Step 3 behaviour (archive plans)

- Migration 024 adds `billing_plans.storage_tier` (REGULAR/ARCHIVE), the six
  `ARCHIVE_*` plans **inactive** with their free restore allowances, retires
  Regular 2 TB (`active=false`; existing subscribers keep it), and adds
  `assets.storage_tier` (HOT/ARCHIVED/RESTORING), `original_removed_at`,
  `original_purged_at`, `hot_version_id` and `archive_tier_consents`.
- Archive plans are listed and sold only when `ARCHIVE_PLANS_ENABLED=true` and
  their rows and prices are active. Choosing one needs `acceptColdStorage: true`
  (the website shows the cold-storage notice and a checkbox); the consent is stored
  in `archive_tier_consents` and `billing_audit`. Regular to Archive is always a
  scheduled change at the next renewal; checkout refuses it.
- Hot-copy removal (`ARCHIVE_HOT_REMOVAL` job, queued by the disabled
  `archive_tiering_sweep` schedule every 15 minutes) runs only while
  `archive_tiering` is open, for accounts on an **active, paid archive plan** with a
  recorded consent, no deletion request and no data hold, and only for files whose
  archive copy is VERIFIED for the exact protected size and SHA-256 at least
  `ARCHIVE_HOT_REMOVAL_DAYS` (minimum 7) days ago. The archive must still report the
  copy. The decision is written and audited (`REQUESTED`) before the exact B2
  version is deleted; removal is confirmed against the bucket listing (`REMOVED`)
  and retried until then. The file stays PROTECTED.
- Archived originals are never served by the normal download or device restore
  paths ("In cold storage"); people use the restore flow. Previews and saved
  thumbnails stay hot.
- Back on an active paid Regular plan, the sweep queues `ARCHIVE_REHYDRATE`, newest
  first, at Acloud's cost: the archive restore is requested, the bytes are written
  back to the same B2 key, hashed on the way in and read back, and only a matching
  version becomes `hot_version_id`. `storage_version_id` never changes, so saved
  version ids and thumbnails stay valid. Leaving the Regular plan mid-way leaves the
  file archived.
- Account deletion lists only B2 versions that still exist (removed originals are
  skipped, rehydrated versions are included).

## Step 3b behaviour (free accounts)

- Sign-up and the pricing page say that full-quality copies of files saved more than
  90 days ago move to cold storage, with an email 14 days before the first move.
- With `archive_free_tiering` **and** `archive_tiering` open, the tiering sweep sends
  each free account (Free 5 GB entitlement, no paid, past-due or grace subscription,
  no staff-granted storage) one notice email (`storage`, fixed wording, only the date)
  once it has a file older than 76 days with a verified archive copy. The notice is
  recorded in `free_archive_notices` with `moves_from` at least 14 days later.
- From `moves_from`, files protected more than 90 days ago (and with a verified copy
  at least 7 days old) go through the same audited hot-copy removal as archive plans.
- Upgrading to a Regular plan brings them back to B2 as above.

## Turning step 3 on

1. Merge, run the migrate job (migration 024) and re-apply grants.
2. Create the Paystack plans (docs/PAYSTACK_SETUP.md), add price rows, activate
   the `ARCHIVE_*` plan rows, and set `ARCHIVE_PLANS_ENABLED=true` on the API.
3. Test with the owner's account first. When it passes, open `archive_tiering` in
   staff web /admin and enable the schedule:
   `UPDATE durable_schedules SET enabled=true WHERE name='archive_tiering_sweep';`

4. For the free-account move, open `archive_free_tiering` as well. Notices go out
   first; the first moves happen 14 days later. Update the Terms of service wording
   before opening it.

Blocking `archive_tiering` stops removal and rehydration at once; blocking
`archive_free_tiering` stops free-account notices and moves. Nothing already
archived is lost.

## Not done in step 3

- Terms of service wording for cold storage is drafted (docs/legal/TERMS_OF_SERVICE_DRAFT.md
  section 5) and must be published before `archive_free_tiering` is opened.
- Files that were rehydrated keep their hot copy if the person later returns to an
  archive plan (safe, costs a little more).
- Staff console view of tier counts; "Request more storage" is a support email.

## Not done in step 2

- Automatic refunds for `REVIEW` payments (staff refund by hand).
- Restore-ready notification email, and refunding allowance for items that fail.
- Lost-phone restores are still capped at 1,000 items per request.
- A live provider restore: OVHcloud and AWS restore calls are untested here.

## Not done in step 1

- Restores, archive plans, hot-copy removal, iOS changes (steps 2 to 4).
- Staff console view of archive counts (query `archive_copies` directly for now).
- A live OVHcloud trial: the upload path is checked against MinIO only. Confirm
  the OVHcloud bucket setup and storage class on staging before turning it on.

## Step 4 behaviour (iOS)

- `GET /assets` and `GET /assets/:id` return `storageTier` (`HOT`, `ARCHIVED` or
  `RESTORING`). Older apps ignore it; a missing value means ready now.
- The app's saved library shows a snowflake badge on files in cold storage, and the
  viewer explains that the preview stays and the full file is ready within 48 hours
  of a request (or is on its way back).
- Files in cold storage can't be selected for restore to Photos in the app; the
  server already refuses them with "In cold storage". Restore requests stay on the
  website (owner decision, 2026-12-20). The app shows no prices, restore costs or
  checkout links.

