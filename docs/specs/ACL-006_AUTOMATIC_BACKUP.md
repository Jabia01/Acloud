# ACL-006 Automatic backup

Status: approved by the owner on 2026-12-15. Step 1 implemented; steps 2 and 3 not started.
Full spec (Claude Doc): https://claude.ai/artifact/Vcuo16iyGnto7V7N4nHXgx

Acloud backs up new photos and videos on its own once the account owner turns it
on, without picking items by hand. Every existing data-safety rule in AGENTS.md
still applies; AGENTS.md carries the one narrow exception this feature needs.

## Rollout

Each step is its own pull request and sits behind the server kill switch.

1. **Fallback (this step).** Opt-in setting, persistent change tokens and queueing
   on app open, Photos library change and `BGProcessingTask` windows, on the
   existing multipart upload path. Works on every supported iPhone (iOS 17+).
2. **Server resumable upload path.** Single-request upload sessions without a
   client checksum, IETF resumable uploads, server-computed SHA-256, scoped job
   tokens and a separate rate limit. Needs a decision on routing bytes through
   the API (Railway egress) versus a separate upload host.
3. **System extension.** The iOS 26.1+ Photos Background Resource Upload
   extension, enabled only after the real-iPhone checks pass.

## Step 1 behaviour

- Off until the person turns it on in Backup > Automatic backup. Turning it off
  stops new queueing at once; already queued items continue unless cancelled.
- Start point: "From now on" (baseline is the change token at opt-in) or
  "Include my existing library" (oldest first, by creation date, bounded).
- Needs Full Access to Photos. Limited access never runs it. Shared albums
  (non user-library sources), hidden items and burst extras are skipped.
- Consent is stored on the device with the account, device and library it
  belongs to. Sign-out, signing in to another account, an account/device/library
  mismatch or loss of Full Access turns it off; the person must turn it on again.
- Never revives an item the person cancelled, and never re-queues anything the
  local queue already knows.
- At most 200 items per pass and at most 200 unfinished automatic items; queueing
  pauses while more than 2 GB of prepared originals sit on disk.
- Pauses in Low Power Mode and below 20% battery unless charging. Uploads keep
  the existing Wi-Fi-only default.
- A plan-full answer (HTTP 402 or `CLOUD_QUOTA_REQUIRED`) pauses automatic
  queueing. Nothing is ever deleted to make room.
- Items show "Protected" only after server-side size and SHA-256 verification,
  exactly as for manual selections. Transfers has an "Automatic" filter and rows
  say "Added automatically".
- If the Photos change history expires, it re-scans by creation date from the
  start point. Items imported with an older creation date after the history
  expired can be missed in that case; the person can still add them by hand.

## Server controls

- `GET /backup/automatic` (signed-in session) answers
  `{enabled, reason, maxItemsPerPass, maxPreparedBytes, minimumBatteryPercent}`.
  The device can only narrow its own limits from these numbers.
- `enabled` needs all of: `AUTOMATIC_BACKUP_ENABLED=true`, the
  `automatic_backup` kill switch open, the `uploads` and `multipart` switches
  open (in gated environments), and room left on the account's plan.
- Migration 020 adds the `automatic_backup` switch **blocked**. Staff open it
  with the audited `POST /internal/beta/switch`. To stop automatic queueing on
  every device without an app update, block it again.
- Uploads themselves are unchanged: quota, size, rate limits and admission are
  still enforced on every upload request.

## Owner decisions taken as defaults

The spec's open questions were not answered explicitly. Step 1 uses these
defaults; change them before release if needed.

- Both start points are offered; "From now on" is listed first.
- Available on every plan, including free storage (the server stays the source
  of truth for quota).
- Byte routing through the API only matters for step 2 and is still open.

## Not done in step 1

- The daily "what was protected" summary notification. Existing per-item
  transfer alerts still apply.
- Real-iPhone acceptance (see the spec's checklist). Physical iPhone automatic
  backup remains UNVALIDATED until the owner runs it.
