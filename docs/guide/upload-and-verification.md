# Upload, verification and restore flow

This guide explains, end to end, how one photo or video gets from an iPhone into private
object storage, how the server decides it is **PROTECTED**, and how it is read back
(download, restore, preview, thumbnail). It is written from the code on branch
`claude/project-thread-wkrhom`. Endpoint details (fields, errors) are in the
[API reference](api-reference.md).

Historical detail (older per-ticket docs; useful background, but the code below is
authoritative): [UPLOAD_LIFECYCLE.md](../UPLOAD_LIFECYCLE.md),
[UPLOAD_SECURITY.md](../UPLOAD_SECURITY.md), [SMALL_PRIVATE_THUMBNAILS.md](../SMALL_PRIVATE_THUMBNAILS.md),
[BACKGROUND_UPLOADS.md](../BACKGROUND_UPLOADS.md), [BATCH_BACKUP.md](../BATCH_BACKUP.md),
[VERIFIED_MEDIA_PREVIEWS.md](../VERIFIED_MEDIA_PREVIEWS.md), [BATCH_RESTORE.md](../BATCH_RESTORE.md),
[CANCELLED_BACKUP_RESTART.md](../CANCELLED_BACKUP_RESTART.md).

## Contents

1. [Core rule and moving parts](#1-core-rule-and-moving-parts)
2. [Data model and state machine](#2-data-model-and-state-machine)
3. [Storage keys, versions and the storage provider](#3-storage-keys-versions-and-the-storage-provider)
4. [Media manifests (multi-resource items)](#4-media-manifests-multi-resource-items)
5. [Single-part upload](#5-single-part-upload)
6. [Multipart upload](#6-multipart-upload)
7. [Server-side verification and PROTECTED](#7-server-side-verification-and-protected)
8. [Quotas and storage reservation](#8-quotas-and-storage-reservation)
9. [Retries, resumability and idempotency](#9-retries-resumability-and-idempotency)
10. [Expiry, cancellation and abandoned upload cleanup](#10-expiry-cancellation-and-abandoned-upload-cleanup)
11. [Download and restore (version-pinned reads)](#11-download-and-restore-version-pinned-reads)
12. [Previews and private thumbnails](#12-previews-and-private-thumbnails)
13. [Free up space (local cleanup proofs)](#13-free-up-space-local-cleanup-proofs)
14. [Failure modes](#14-failure-modes)
15. [Configuration reference](#15-configuration-reference)
16. [Known gaps before launch](#16-known-gaps-before-launch)

---

## 1. Core rule and moving parts

> **UPLOADED is not PROTECTED.** An asset becomes `PROTECTED` only after the API itself
> reads the stored object back from storage, confirms its exact byte size and SHA-256,
> and pins an immutable storage version id. No client field can set protection.
> (`AGENTS.md` rules 2 and 19; `apps/api/src/uploads/upload.service.ts`, `completeInternal`.)

| Part | Where | Role |
| --- | --- | --- |
| iOS backup engine | `apps/ios/Packages/BackupEngine`, `apps/ios/Packages/UploadFoundation` | Reads originals via PhotoKit, computes size and SHA-256 locally, builds manifests, uploads bytes directly to storage with presigned URLs, retries with backoff. |
| API upload service | `apps/api/src/uploads/upload.service.ts` | Creates upload sessions, reserves quota, signs short-lived URLs, verifies objects, grants `PROTECTED`. |
| API storage provider | `apps/api/src/uploads/storage.ts`, `storage-config.ts` | S3 client for MinIO (local) or Backblaze B2 (staging/production). Presigns PUT/GET, multipart, HEAD, streaming verification. |
| Manifest service | `apps/api/src/media-manifests/service.ts` | Groups the resources of one Photos item (Live Photo, RAW+JPEG, edits) and tracks whole-item protection. |
| Restore service | `apps/api/src/restore/service.ts` | Version-pinned evidence and signed GETs for restore, previews and thumbnails. |
| Durable worker | `apps/api/src/hardening/operations.ts` (`OperationsWorker`), `scripts/run-durable-worker.mjs` | Retries verification after storage outages, aborts stale multipart uploads, samples integrity. |
| PostgreSQL | `apps/api/migrations/003`, `004`, `008`, `013`, `014`, `016` | Source of truth for upload state, quota ledger, verification evidence. |

The API never proxies upload bytes. Clients PUT directly to storage using a presigned URL
that is scoped to one object key, one exact size and (on MinIO) one checksum, and expires
within 5 minutes.

---

## 2. Data model and state machine

Tables (from `apps/api/migrations/003_verified_uploads.sql`, `004_multipart_uploads.sql`,
`008_storage_binding.sql`):

| Table | Key columns | Purpose |
| --- | --- | --- |
| `assets` | `id`, `user_id`, `device_id`, `media_type` (`image`/`video`/`test`), `expected_size_bytes`, `expected_checksum`, `storage_object_key` (unique), `storage_version_id`, `verified_size_bytes`, `status`, `protected_at`, `storage_provider`, `storage_binding`, `source_library_id`, `cleanup_integrity_state`, `privacy_deleted_at` | One stored object. DB constraints: `status='PROTECTED'` iff `protected_at` is set, and `PROTECTED` requires `storage_version_id` and `verified_size_bytes = expected_size_bytes`. |
| `upload_sessions` | `id`, `asset_id` (unique), `idempotency_key` (unique per user), `request_hash`, `status`, `expires_at`, `verification_lease`, `verification_lease_until`, `last_error_code`, `reservation_released_at`, `transfer_mode`, `part_size_bytes`, `multipart_upload_id`, `completed_version_id`, `cleanup_completed_at` | One attempt to fill an asset. |
| `upload_parts` | `(upload_session_id, part_number)`, `expected_size_bytes`, `expected_checksum`, `storage_etag`, `completed_at` | Declared multipart parts, write-once per number. |
| `asset_verifications` | `asset_id`, `attempt_id` (= lease), `storage_size_bytes`, `storage_checksum`, `verification_status`, `error_code` | Append-only verification evidence. |
| `upload_audit_events` | `upload_session_id`, `event`, `error_code` | `CREATED`, `TRANSFER_INTENT`, `MULTIPART_STARTED`, `MULTIPART_COMPLETED`, `CLIENT_RECEIPT_CLAIM`, `VERIFICATION_STARTED`, `VERIFIED_PROTECTED`, `VERIFICATION_FAILED`, `CANCELLED`, `EXPIRED`. |
| `development_entitlements` | `quota_bytes`, `protected_bytes`, `reserved_bytes` | Per-user usage ledger (despite the name, used in all environments; see section 8). |

Statuses are shared by `assets.status` and `upload_sessions.status`
(`AssetStatus` in `packages/shared/src/index.ts`):

```mermaid
stateDiagram-v2
    [*] --> QUEUED: POST /uploads (quota reserved)
    QUEUED --> UPLOADING: POST /uploads/:id/start or POST /uploads/:id/multipart
    FAILED --> UPLOADING: start (retry)
    UPLOADING --> UPLOADED: complete-multipart (multipart only)
    QUEUED --> UPLOADED: POST complete (client receipt claim)
    UPLOADING --> UPLOADED: POST complete
    UPLOADED --> VERIFYING: lease taken (same transaction)
    VERIFYING --> PROTECTED: size + SHA-256 + version OK (reserved -> protected bytes)
    VERIFYING --> FAILED: mismatch / missing / storage error
    FAILED --> VERIFYING: POST complete again, worker or staff retry
    QUEUED --> CANCELLED: DELETE /uploads/:id
    UPLOADING --> CANCELLED: DELETE
    FAILED --> CANCELLED: DELETE
    QUEUED --> EXPIRED: expires_at passed
    UPLOADING --> EXPIRED: expires_at passed
    FAILED --> EXPIRED: expires_at passed
    VERIFYING --> EXPIRED: session expired during verification
    PROTECTED --> [*]
```

Notes:

- `UPLOADED` is recorded only as a "client receipt claim" audit event and is immediately
  replaced by `VERIFYING` in the same transaction for single-part uploads. For multipart
  uploads it means "storage assembled the parts and returned a version id"; verification
  still has to run.
- `PROTECTED` is terminal for the upload. Cancel returns `409 Protected assets cannot be cancelled`.

---

## 3. Storage keys, versions and the storage provider

### Object keys

Keys are generated by the server at `POST /uploads` (`upload.service.ts`, `create`):

```
objects/<first 8 hex chars of a random UUID>/<random UUID>
```

- Keys contain no user id, filename, device id or date. Clients never supply keys
  (`uploadInput` rejects any unknown field, including filenames and keys).
- The key is fixed for the life of the asset. Retries reuse the same row and key.
- The development MinIO policy only grants the application access to `objects/*`
  (`infrastructure/docker/storage-init.sh`).

### Versions and binding

- The bucket must have **versioning enabled**. `isHealthy()` returns false otherwise, and
  production startup aborts (`apps/api/src/main.ts`). Verification also checks
  `GetBucketVersioning` and fails with `IMMUTABILITY_UNAVAILABLE` if it is not `Enabled`.
- On B2 every call first checks the bucket ACL has no grants beyond the owner
  (`BackblazeB2StorageProvider.ensurePrivate`); otherwise `Private bucket required`.
- After verification `assets.storage_version_id` pins the exact verified version. All later
  reads (download, restore, preview, integrity sampling, cleanup proofs) use that version id,
  so an overwrite of the same key cannot change what the customer gets back.
- `assets.storage_provider` (`minio` or `backblaze_b2`) and `storage_binding`
  (`sha256([provider, environment, endpoint, bucket])`, `storage-config.ts`) bind each asset to
  one deployment. `assertBinding` refuses to sign or verify if the running API points at a
  different provider/bucket. Credentials are excluded, so keys can be rotated.
- `cloudVersionId` (used by restore and thumbnails) is
  `sha256([storage_provider, storage_binding, storage_object_key, storage_version_id])`
  (`apps/api/src/restore/saved-version.ts`): a stable opaque version token that never reveals
  the key.

### Provider configuration

From `apps/api/src/uploads/storage-config.ts`:

| Setting | MinIO (development/test) | Backblaze B2 (staging/production) |
| --- | --- | --- |
| `STORAGE_PROVIDER` | `minio` (default outside production) | `backblaze_b2` (required in production) |
| Endpoint | `S3_ENDPOINT`, must be `localhost`, `127.0.0.1` or `storage`; optional `S3_PUBLIC_ENDPOINT` for presigned URLs | `B2_S3_ENDPOINT`, must be `https://s3.<B2_REGION>.backblazeb2.com` |
| Credentials | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` | `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET_NAME` |
| Environment | `STORAGE_ENVIRONMENT` must match `NODE_ENV`; `production`/`staging` refused outside production | `STORAGE_ENVIRONMENT` must be `staging` when `APP_ENV=staging`, else `production` |
| Live tests | n/a | `B2` in `test` needs `ALLOW_LIVE_STORAGE_TESTS=true` and `EXPECTED_TEST_BUCKET` equal to the bucket |

Every S3 request has a 30 s timeout by default (HEAD 10 s, verification GET 15 min).

---

## 4. Media manifests (multi-resource items)

A Photos item can consist of several files (PhotoKit "resources"): a Live Photo is a still
plus a paired video; a RAW+JPEG has two originals; an edited photo has the render, the
adjustment data and the original. The iOS app first describes the whole item as a
**manifest**, then backs up each resource as its own asset through the normal upload
pipeline. The item is only `FULLY_PROTECTED` when every **required** resource is
`PROTECTED` with matching size and checksum.

```mermaid
sequenceDiagram
    autonumber
    participant App as iOS app
    participant API
    participant S3 as Object storage (B2)
    App->>App: Read PHAsset resources, compute sourceFingerprint
    App->>API: POST /media-manifests {id, deviceId, libraryId, sourceToken, kind, resources[]}
    API-->>App: 201 {id}  (idempotent for identical re-post)
    loop each resource
        App->>App: Export resource to app-managed file, SHA-256 + size
        App->>API: POST /media-manifests/:id/resources/:rid/capture {sourceFingerprint, expectedSize, expectedSha256}
        API-->>App: {recorded:true} (write-once)
        App->>API: POST /media-manifests/:id/resources/:rid/upload {sourceFingerprint}
        Note over API: Calls UploadService.create with multipart=true,<br/>Idempotency-Key = resource id, then links resource -> asset
        API-->>App: upload object (transferMode multipart)
        App->>S3: multipart transfer (section 6)
        App->>API: POST /uploads/:id/complete-multipart, then POST /uploads/:id/complete
        API-->>App: PROTECTED
    end
    App->>API: GET /media-manifests/:id
    API-->>App: protection FULLY_PROTECTED, manifestFingerprint
```

Key rules (`apps/api/src/media-manifests/service.ts`, `input.ts`):

- Manifests can only be written from a **device session** whose device equals
  `manifest.deviceId`, and not after `source_changed` is set or for `legacy` manifests.
- `sourceFingerprint` must match on every capture/upload call. If the local item changes,
  the app calls `POST /media-manifests/:id/source-changed`; the manifest becomes
  `SOURCE_CHANGED` (unless already `FULLY_PROTECTED`) and the app must create a new manifest.
- Capture is write-once: different size/hash for the same resource returns
  `409 Resource changed; recapture manifest`.
- The resource id is used as the upload idempotency key, so retrying
  `.../upload` returns the same upload session and asset.
- Media type for the resource asset is derived from the PhotoKit resource type
  (video types 2, 6, 9, 10, 11, 12 -> `video`; image types 1, 4, 5, 8, 19 -> `image`; else `test`).
- Resources of kind `DERIVED_PREVIEW` (type 19) are not required.
- `kind: COMPLEX`, any `UNKNOWN` class resource, or no original resource sets
  `review_required` and the manifest is reported as `UNSUPPORTED`.
- Existing single assets created before manifests are represented as `LEGACY_SINGLE`
  manifests by migration `014_media_manifests.sql`.
- `GET /assets` lists, for manifest-backed items, only the display resource (edited render
  first, otherwise the primary still/video), so a Live Photo appears once.

---

## 5. Single-part upload

Used for small files only: `expected_size_bytes` must not exceed `UPLOAD_MAX_BYTES`
(default and hard maximum **5 MiB**, `apps/api/src/uploads/input.ts`). The whole session,
including verification, must finish within `UPLOAD_TTL_SECONDS` (default and maximum
300 s), because the session's `expires_at` equals the authorization lifetime.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant API
    participant DB as PostgreSQL
    participant S3 as Object storage
    C->>C: Compute size + SHA-256 locally
    C->>API: POST /uploads (Idempotency-Key: K)<br/>{media_type, expected_size_bytes, checksum_sha256}
    API->>DB: lock user, session, entitlement, expire stale sessions
    API->>DB: reserve bytes, INSERT assets (QUEUED), upload_sessions (QUEUED)
    API->>S3: presign PutObject(key, ContentLength, [checksum, If-None-Match])
    API-->>C: {id, assetId, status:QUEUED, expiresAt, authorization:{PUT url, headers, expiresAt}}
    C->>API: POST /uploads/:id/start
    API-->>C: status UPLOADING
    C->>S3: PUT url with exactly the returned headers
    S3-->>C: 200
    C->>API: POST /uploads/:id/complete  (empty body)
    API->>DB: claim: UPLOADED -> VERIFYING, lease 16 min
    API->>S3: GetBucketVersioning, HeadObject, GetObject (stream + SHA-256)
    API->>DB: INSERT asset_verifications, reserved -> protected, asset PROTECTED + version id
    API-->>C: {status: PROTECTED}
```

Presigned PUT details (`S3ObjectStorageProvider.createUploadAuthorization`):

| Aspect | MinIO | B2 |
| --- | --- | --- |
| Signed headers | `content-length`, `content-type: application/octet-stream`, `if-none-match: *`, `x-amz-checksum-sha256` (base64 of the hex digest) | `content-length`, `content-type` only |
| Effect | Storage itself rejects wrong size, wrong checksum, or an existing object | Storage rejects wrong size; checksum enforced only by the later server verification; overwrite of the key creates a new version |
| Lifetime | `min(UPLOAD_TTL_SECONDS, seconds left on the session)`, never more than 300 s | same |
| Host | `S3_PUBLIC_ENDPOINT` (so a simulator/device can reach MinIO) | B2 S3 endpoint |

The client must send the returned `headers` exactly; changing `content-length` or
`content-type` invalidates the signature.

---

## 6. Multipart upload

Used for anything larger, and always for manifest resources. Limits (`input.ts`):

| Setting | Default | Allowed range |
| --- | --- | --- |
| `MULTIPART_MAX_BYTES` | 1 GiB | up to 10 GiB |
| `MULTIPART_PART_BYTES` | 8 MiB | 5 MiB - 64 MiB |
| `MULTIPART_SESSION_SECONDS` | 7 days | up to 7 days |
| Part URL lifetime | `min(UPLOAD_TTL_SECONDS, session time left)` | max 300 s |
| Max part number | `ceil(size / part size)`, never above 10000 (path accepts 1-9999) | |

```mermaid
sequenceDiagram
    autonumber
    participant C as iOS app
    participant API
    participant DB as PostgreSQL
    participant S3 as Object storage
    C->>API: POST /uploads {.., multipart:true} (Idempotency-Key)
    API->>DB: reserve bytes, asset + session (QUEUED, part size P, expires +7d)
    API-->>C: {id, transferMode:multipart, partSizeBytes:P, authorization:null}
    C->>API: POST /uploads/:id/multipart
    API->>S3: CreateMultipartUpload(key)
    API->>DB: store multipart_upload_id, status UPLOADING
    API-->>C: upload object
    loop each part n (can resume later)
        C->>C: read bytes [(n-1)P, nP), SHA-256 of part
        C->>API: POST /uploads/:id/parts/n/authorize {size_bytes, checksum_sha256}
        API->>DB: record declared part (write-once)
        API->>S3: presign UploadPart(n, ContentLength[, ChecksumSHA256])
        API-->>C: {PUT url, headers, expiresAt max  300 s}
        C->>S3: PUT part n (background URLSession)
    end
    C->>API: GET /uploads/:id/parts  (optional, to resume)
    API->>S3: ListParts
    API-->>C: {completed:false, parts:[{partNumber,sizeBytes}]}
    C->>API: POST /uploads/:id/complete-multipart
    API->>S3: ListParts, check every part 1..N present with declared size (and checksum where reported)
    API->>S3: CompleteMultipartUpload -> VersionId
    API->>DB: completed_version_id = VersionId, status UPLOADED
    API-->>C: status UPLOADED
    C->>API: POST /uploads/:id/complete
    Note over API,S3: Verification of the pinned version (section 7)
    API-->>C: status PROTECTED
```

Details (`upload.service.ts`):

- `multipartStart` is idempotent: if `multipart_upload_id` already exists it is reused.
- `authorizePart` checks `size_bytes` equals the exact expected size of that part number
  (last part is the remainder). Re-authorizing the same part with a different checksum
  returns `409 Part identity changed`.
- `reconcileParts` compares storage's part list with the declared parts. Any extra part, size
  difference, or (MinIO) checksum difference returns `409 Storage part mismatch`.
- `completeMultipart` first checks whether the object already exists with the expected size
  (recovering a completion that succeeded in storage before a crash), so calling it twice is safe.
- On MinIO completion uses `If-None-Match: *`; B2 does not. Completion must return a real
  `VersionId` (not `null`), otherwise `Immutable version required`.
- On the current branch, `multipartStart` and `completeMultipart` call storage while holding the
  user's row lock. **(changed by PR #2, pending merge)**: storage calls move outside the
  database transaction, a concurrent `multipartStart` that loses aborts its own extra storage
  upload, and completion re-checks that the session still refers to the same upload.

---

## 7. Server-side verification and PROTECTED

`UploadService.completeInternal` runs in three steps:

1. **Claim (transaction 1).** Lock user, session and entitlement; expire stale sessions; load the
   upload row `FOR UPDATE`. Return the current state without work if it is `PROTECTED`,
   `CANCELLED`, `EXPIRED`, past `expires_at`, or another verifier holds a live lease. Multipart
   requires `completed_version_id`. Otherwise write `UPLOADED` (audit `CLIENT_RECEIPT_CLAIM`),
   then `VERIFYING` with a new random `verification_lease` valid for **16 minutes**.
2. **Verify (no transaction).** `storage.verifyObject(key, expectedSize, expectedChecksum, versionId?)`:
   - `GetBucketVersioning` must be `Enabled`, else `IMMUTABILITY_UNAVAILABLE`.
   - `HeadObject` (pinned to `completed_version_id` for multipart; latest version for single-part).
     Version id must be present and not `null`. `ContentLength` must equal the expected size, else
     `SIZE_MISMATCH`.
   - `GetObject` of that exact version, streamed through SHA-256 with bounded memory, aborting as soon
     as more bytes than expected arrive. 15-minute timeout. ETags are never trusted.
   - 404 maps to `OBJECT_MISSING`; any other error to `STORAGE_UNAVAILABLE`.
   - The service re-checks the result against the database expectations even if the provider says OK.
3. **Commit (transaction 2).** Re-lock; continue only if this call still owns the lease, the lease is
   live and the status is still `VERIFYING`. If the session expired meanwhile, it is expired instead.
   Insert an `asset_verifications` row. On success: move `expected_size_bytes` from `reserved_bytes`
   to `protected_bytes` (fails if the reservation is missing), set the asset `PROTECTED` with
   `protected_at`, `verified_size_bytes`, `storage_version_id`, and close the session (`completed_at`,
   `reservation_released_at`). On failure: asset and session `FAILED` with `last_error_code`.

Because the API downloads the whole object to hash it, verification cost is one full read of every
backed-up byte (storage egress and API bandwidth).

`GET /assets/:id/integrity` returns the latest successful verification
(`{id, status, mediaType, sizeBytes, checksum, verificationId}`). The iOS app uses it as server proof
before marking items done.

### Ongoing integrity sampling

The worker's `INTEGRITY_SAMPLE` job (hourly schedule) re-verifies **one** protected asset per run, choosing
the least recently checked asset of at most 32 MiB (`apps/api/src/hardening/observability.ts`,
`sampleIntegrity`). It records `cleanup_integrity_state` (`VERIFIED`, `INVALID`, `UNKNOWN`) and emits a
`PROTECTED_INTEGRITY_ISSUE` critical alert on failure. An `INVALID` state removes the resource from
manifest protection and blocks cleanup.

---

## 8. Quotas and storage reservation

Quota is enforced only on the server, inside the same transaction that creates the upload.

```mermaid
flowchart LR
    A[entitlements<br/>plan quota: FREE 5 GB or paid plan] --> C
    B[manual_entitlements<br/>staff override, optional expiry] --> C
    C[EntitlementService.lock<br/>effective quota] --> D[development_entitlements<br/>quota_bytes / protected_bytes / reserved_bytes]
    D -->|"POST /uploads: reserve size if it fits in quota"| E[upload session]
    E -->|"verified: move size from reserved to protected"| D
    E -->|"expired or cancelled: release reserved size"| D
```

- Every new user gets an `entitlements` row on the FREE plan with 5,000,000,000 bytes (trigger in
  `apps/api/migrations/007_billing.sql`; `FREE_BYTES` in `apps/api/src/billing/entitlement.ts`).
  Paid plans come only from verified Paystack events.
- `EntitlementService.lock` (called by every upload operation via `UploadService.lock`) applies expired
  subscriptions, grace periods and scheduled downgrades, picks the manual override if active, and writes
  the effective quota into `development_entitlements.quota_bytes`.
- Reservation: `UPDATE development_entitlements SET reserved_bytes = reserved_bytes + size WHERE
  protected_bytes + reserved_bytes + size <= quota_bytes`. If no row updates, the API returns
  `409` with `code: CLOUD_QUOTA_EXCEEDED`, `requiredBytes` and `availableBytes`.
- Reservation is held from creation until the session is protected, expired or (after a delay)
  cancelled. Retries with the same idempotency key do not reserve twice.
- `GET /storage/summary` cross-checks the ledger against the sum of protected asset sizes and live
  reservations and returns `503` if they disagree.
- Staff quota overrides cannot go below `protected + reserved` bytes (`apps/api/src/admin/service.ts`).
- A scheduled (unpaid) downgrade lowers the quota used for **new reservations** to the smaller plan
  (`reservationQuota` in `entitlement.ts`).

Additional caps:

| Cap | Default | Source |
| --- | --- | --- |
| Pending uploads with unreleased reservation | 1000 per user (`MAX_PENDING_UPLOADS`) | `upload.service.ts` |
| Concurrent multipart uploads | 10 per user (`MAX_PARALLEL_MULTIPART`) | `upload.service.ts` |
| Beta: single file | 1 GiB (`MAX_SINGLE_FILE_SIZE`, max 10 GiB) | `apps/api/src/beta/config.ts`, `policy.ts` |
| Beta: per-user storage | 5 GB (`MAX_USER_STORAGE_BYTES`) | same |
| Beta: total storage across users | 125 GB (`BETA_MAX_STORAGE_BYTES`) | same |
| Beta: concurrent uploads | 3 (`MAX_CONCURRENT_UPLOADS`) | same |
| Production: verified email and not under abuse review | required for new uploads | `upload.service.ts` |

Over-quota accounts (for example after a downgrade) keep their data; they only cannot reserve more.
`AGENTS.md` rule 12: failed subscriptions never delete customer data.

---

## 9. Retries, resumability and idempotency

### Server side

- `POST /uploads` is idempotent per `(user, Idempotency-Key)`. The request hash covers media type,
  size, checksum, device id, multipart flag and library id. Same key plus same input returns the
  same session (with a fresh presigned URL if the session can still accept bytes); different input
  returns `409`.
- `start`, `multipart`, `parts/:n/authorize` (same size and checksum), `parts`, `complete-multipart`
  and `complete` are all safe to repeat.
- `complete` on a `FAILED` session re-runs verification. That is how a transient
  `STORAGE_UNAVAILABLE` recovers.
- Concurrent `complete` calls are serialized by the verification lease: only one verifies; others see
  `VERIFYING` and should poll `GET /uploads/:id`.

### Client side (iOS)

From `apps/ios/Packages/BackupEngine/Sources/BackupEngine/`:

- Uploads are queued in a local SQLite queue (`SQLiteBackupQueue.swift`) so work survives app restarts.
- Part bytes are sent with a background `URLSession` (`PartURLSessionTransport.swift`) that waits for
  connectivity and can continue when the app is suspended. Cellular use is opt-in (`allowsCellular`).
- `RetryPolicy` (`BackupModels.swift`): up to 8 attempts, delay `min(3600, 2 * 2^(attempt-1))` seconds
  with 50-100 % jitter. Retryable: HTTP 408, 429, 5xx, authorization refresh, and network errors
  (timeouts, lost connection, DNS, offline). Other failures become permanent and need an explicit
  user retry.
- On resume, the app can call `GET /uploads/:id/parts` to learn which parts storage already holds and
  only send the missing ones. Each part needs a fresh authorization because URLs live at most 5 minutes.
- API calls refuse redirects and verify `X-Environment-Fingerprint` when the build carries one.

---

## 10. Expiry, cancellation and abandoned upload cleanup

### Lazy expiry on each request

`UploadService.expire` runs at the start of most upload operations for **that user**. It marks every
session past `expires_at` (and not under a live verification lease) as `EXPIRED` (or keeps `CANCELLED`),
releases its reservation, and sets the asset to the same status unless it is already `PROTECTED`.

### Cancellation

`DELETE /uploads/:id` sets the session and asset to `CANCELLED` but **keeps the reservation** until
`expires_at = min(expires_at, now + 360 s)` (300 s maximum URL life plus 60 s clock allowance). This
stops a URL issued before the cancel from writing bytes that are no longer counted. The reservation
is then released by the next lazy expiry.

### Worker jobs

The durable worker (`scripts/run-durable-worker.mjs --apply`, `OperationsWorker.maintenance` in
`apps/api/src/hardening/operations.ts`) runs the `MAINTENANCE` schedule (every 300 s once enabled):

| Condition | Job | Action |
| --- | --- | --- |
| Multipart session expired more than 10 minutes ago, not protected, no completed version, not cleaned | `STALE_MULTIPART` | Skips accounts not `ACTIVE` or under a data hold. Writes a `security_audit` row, `AbortMultipartUpload` (ignores `NoSuchUpload`), releases the reservation, marks session `EXPIRED` with `cleanup_completed_at`, asset `EXPIRED`. |
| Session `FAILED` with `STORAGE_UNAVAILABLE`, still live, reservation held | `UPLOAD_VERIFY` | Re-runs verification via `completeForOperations` (audited as `UPLOAD_VERIFICATION_RETRY`). |

Staff can do the same per upload with `POST /internal/uploads/:id/retry` and
`POST /internal/uploads/:id/abort`. These create audited `internal_upload_jobs` that the worker
executes (`ADMIN_UPLOAD_JOBS` schedule); abort is only allowed for expired, never-completed multipart
uploads.

### Read-only inventory script

`scripts/list-abandoned-uploads.mjs` (`npm run uploads:abandoned`) loads `.env`, connects with
`DATABASE_URL`, and prints counts by status of sessions whose `expires_at` has passed and that are not
`PROTECTED` or `EXPIRED`:

```json
{"abandonedCounts":[{"status":"UPLOADING","count":3}]}
```

It never deletes objects or changes quota. A non-zero count means those users have not made a request
since expiry (so lazy expiry has not run) or the worker has not processed them.

### What is never deleted automatically

- No API route deletes a protected object. `deleteObject` and `versionsForDeletion` are only used by
  the audited account-deletion lifecycle (`apps/api/src/lifecycle/service.ts`) on exact version ids.
- Nothing on the device is deleted by the server (section 13).

---

## 11. Download and restore (version-pinned reads)

All reads are signed GETs for the **verified version id**, with `DOWNLOAD_TTL_SECONDS` lifetime
(default and maximum 60 s), `Content-Disposition: attachment; filename="<server name>"` and
`Content-Type: application/octet-stream`. Permanent object URLs are never exposed.

### Web original download

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant W as Next.js (/api/media-download)
    participant API
    participant S3 as B2
    B->>W: GET /api/media-download/assets/:id (navigation, session cookie)
    W->>W: check navigation origin, cookie present
    W->>API: POST /assets/:id/download (Bearer)
    API->>API: lock user, asset PROTECTED, binding check, downloads switch open
    API->>S3: presign GetObject(key, VersionId, attachment filename)
    API-->>W: {method:GET, url, expiresAt max  60 s}
    W->>W: validate URL origin and expiry
    W-->>B: 303 Location: presigned URL
    B->>S3: GET (bytes go storage -> browser directly)
```

Filenames come from `originalDownloadName` (`apps/api/src/uploads/download-name.ts`):
`photo-<id>.<ext>`, `video-<id>.<ext>` or `file-<id>.bin`, with the extension mapped from the
manifest UTI (`public.jpeg` -> `jpg`, `public.heic` -> `heic`, `com.apple.quicktime-movie` -> `mov`, ...)
and `bin` when unknown. Client filenames are never used. Manifest resources download through
`POST /media-manifests/:id/resources/:rid/download`, which first requires the resource to be
`PROTECTED` in a non-degraded manifest.

### iOS restore to Photos

```mermaid
sequenceDiagram
    autonumber
    participant App as iOS app
    participant API
    participant S3 as B2
    App->>API: GET /restore/status
    API-->>App: {RESTORE_BETA_ACCEPTED:true}
    App->>API: GET /restore/assets/:id
    API-->>App: evidence {cloudVersionId, expectedSize, expectedSha256}
    App->>API: POST /restore/assets/:id/authorize {cloudVersionId}
    API->>S3: HeadObject(key, version) size check
    API-->>App: {evidence, authorization: signed GET max  60 s}
    App->>S3: GET bytes to a private temp file
    App->>App: verify size + SHA-256
    App->>API: POST /restore/assets/:id/recheck {cloudVersionId}
    API-->>App: evidence unchanged
    App->>App: save to Photos (PhotoKit), delete temp file
    App->>API: POST /restore/events {code:COMPLETED, retryCount}
```

For multi-resource items the app uses `POST /media-manifests/:id/restore-plan`
(`choice` `ALL`, `ORIGINAL` or `EDITED`; Live Photos must use `ALL`) and then
`POST /media-manifests/:id/resources/:rid/restore-authorization` with the `manifestFingerprint`, so
the plan fails if anything in the manifest changed in between.

Gates: `RESTORE_ENABLED=true`, `restore` and `downloads` switches open, beta enabled, `RESTORE`
admission accepted; non-ordinary kinds also need `COMPLEX_PHOTOS_RESTORE_ENABLED=true` and per-release
fidelity gates (`LIVE_PHOTO_FIDELITY`, `RAW_FIDELITY`, `EDITED_FIDELITY`). See the
[API reference](api-reference.md#45-restore-previews-and-thumbnails).

---

## 12. Previews and private thumbnails

### Verified previews (web)

`POST /api/media-preview/:id` in the web app (`apps/web/lib/media-preview.ts`) calls
`GET /restore/assets/:id/preview`, then `.../preview/authorize`, fetches the bytes from storage
server-side (max **32 MiB**, origin must equal `PREVIEW_STORAGE_ORIGIN`), checks length and SHA-256
against the evidence, calls `.../preview/recheck`, sniffs a safe image/video MIME type, and returns the
bytes. Only the display resource (`PRIMARY_STILL`, `PRIMARY_VIDEO` or `EDITED_RENDER`) of a complete,
current, non-degraded manifest qualifies (`apps/api/src/restore/preview-policy.ts`).

### Saved private thumbnails

Thumbnails are small JPEGs generated **by the iOS app** from the verified saved bytes and stored in
PostgreSQL (`saved_thumbnails`, `apps/api/migrations/016_saved_thumbnails.sql`), not in object storage.

```mermaid
sequenceDiagram
    autonumber
    participant App as iOS app (source device)
    participant API
    participant DB as PostgreSQL
    participant W as Web app
    App->>API: GET /restore/assets/:id/thumbnail-evidence
    API-->>App: {cloudVersionId, expectedSha256, ...}
    App->>App: render max 240 px JPEG, strip metadata (ThumbnailOutbox)
    App->>API: POST /restore/assets/:id/thumbnail {cloudVersionId, sourceSha256, dataBase64}
    API->>API: validate JPEG (max 40 KiB, max 240x240, no EXIF/XMP/IPTC/comments)<br/>check version + budget (32 MiB, 600/h)
    API->>DB: INSERT saved_thumbnails (write-once per asset)
    W->>API: GET /restore/assets/:id/thumbnail (via /api/media-thumbnail/:id)
    API-->>W: {thumbnailSha256, width, height, dataBase64}
    W->>W: verify JPEG markers + SHA-256, serve image/jpeg
```

- Only the device that created the asset can write its thumbnail; same-account sessions can read.
- `GET /assets` includes `thumbnailKey = "<cloudVersionId>:<thumbnailSha256>"` only when the stored
  thumbnail matches the current protected version, so caches invalidate when the version changes.
- Thumbnails are deleted by trigger when the asset is privacy-deleted, and cascade with the asset row.
- Thumbnails never change protection, size, checksum or quota (`SMALL_PRIVATE_THUMBNAILS.md`).

---

## 13. Free up space (local cleanup proofs)

`apps/api/src/local-storage/service.ts`. The server can tell the iOS app that selected originals are
safely in the cloud, but it never deletes anything from the phone (`AGENTS.md` rule 3); the user
confirms removal in the Photos system dialog. **Disabled in production** (`cleanupEnabled()` requires
`NODE_ENV !== 'production'`, `ENABLE_FREE_UP_SPACE=true`, `DISPOSABLE_CLEANUP_CONTEXT=true`).

```mermaid
sequenceDiagram
    autonumber
    participant App as iOS app
    participant API
    participant S3 as Storage
    App->>API: POST /storage/free-up-space/prepare {assetIds (max 10), libraryId}
    API->>API: same device + library, PROTECTED, verification evidence,<br/>no open session, manifest complete and ORDINARY/legacy, max 512 MiB
    API->>S3: full re-verification of each pinned version
    API-->>App: {proofId, token, expiresAt (+60 s), resources}
    App->>API: POST /storage/free-up-space/consume {token}
    API->>S3: re-verify again, compare snapshot hash
    API-->>App: {approved:true, assetIds, expiresAt (+15 s)}
    App->>App: ask user to delete via PhotoKit
    App->>API: POST /storage/free-up-space/confirm-result {proofId, result}
```

Every step is audited in `local_cleanup_audit`; proofs are single-use and bound to the session,
device and library.

---

## 14. Failure modes

| Symptom | Cause | Where | What happens / what to do |
| --- | --- | --- | --- |
| `409 CLOUD_QUOTA_EXCEEDED` on create | Quota full including pending reservations | `create` | Nothing reserved. User frees space or upgrades; pending uploads release on expiry/cancel. |
| `409 Idempotency key reused with different input` | Client reused a key for a different file | `create` | Client must use a new key per distinct file/attempt. |
| Storage returns 403 on PUT | URL expired (> 300 s), headers changed, size or (MinIO) checksum differs, or (MinIO) object already exists | storage | Call `POST /uploads` again with the same key for a new URL (single-part), or re-authorize the part. |
| `FAILED` with `SIZE_MISMATCH` / `CHECKSUM_MISMATCH` | Bytes in storage differ from the declared file | verification | Not protected; reservation still held until expiry. On B2 a re-PUT creates a new version and `complete` can be retried; on MinIO `If-None-Match` blocks overwriting the single-part key, so the session must expire and a new upload be created with a new key. |
| `FAILED` with `OBJECT_MISSING` | `complete` called before the PUT landed | verification | Retry PUT then `complete`. |
| `FAILED` with `STORAGE_UNAVAILABLE` | Storage timeout/outage during verification | verification | Client retries `complete`; worker `UPLOAD_VERIFY` also retries while the session is live. |
| `FAILED` with `IMMUTABILITY_UNAVAILABLE` | Bucket versioning off, null version, or version changed | verification | Configuration problem; must be fixed before any asset can be protected. |
| Status stays `VERIFYING` | Another call holds the 16-minute lease | `complete` | Poll `GET /uploads/:id`. If the verifier crashed, the lease expires and `complete` can re-claim. |
| `EXPIRED` with `UPLOAD_EXPIRED` | Session TTL passed (5 min single-part, 7 days multipart) | lazy expiry | Reservation released. Create a new upload (new idempotency key). |
| `409 Storage part mismatch` | A part in storage does not match the declared part | `parts`, `complete-multipart` | Session cannot complete; let it expire (worker aborts it) and restart. |
| `409 Parts incomplete` | Missing part numbers or total size differs | `complete-multipart` | Upload missing parts (use `GET /uploads/:id/parts`) and retry. |
| `503 Storage summary unavailable` | Ledger and tables disagree | summaries | Investigate with staff tools; indicates a bookkeeping bug. |
| `409 Protected version changed` on restore | Asset re-verified to a different version between evidence and authorize | restore | Re-fetch evidence and start again. |
| `403 Environment fingerprint required` / `Supported app version required` | Wrong build for this environment or app too old | beta guard | Install the matching build. |

---

## 15. Configuration reference

| Variable | Default | Meaning | Source |
| --- | --- | --- | --- |
| `UPLOAD_MAX_BYTES` | 5242880 | Max single-part size (hard max 5 MiB) | `apps/api/src/uploads/input.ts` |
| `MULTIPART_MAX_BYTES` | 1073741824 | Max multipart size (hard max 10 GiB) | same |
| `MULTIPART_PART_BYTES` | 8388608 | Part size (5-64 MiB) | same |
| `MULTIPART_SESSION_SECONDS` | 604800 | Multipart session lifetime (max 7 days) | same |
| `UPLOAD_TTL_SECONDS` | 300 | Presigned PUT lifetime and single-part session lifetime (max 300) | same |
| `DOWNLOAD_TTL_SECONDS` | 60 | Presigned GET lifetime (max 60) | same |
| `FREE_DEV_QUOTA_BYTES` | 20971520 | Only used when staff creates a missing usage row during a quota override | `input.ts`, `admin/service.ts` |
| `MEDIA_MANIFEST_MAX_RESOURCES` | 16 | Resources per manifest (max 16) | `media-manifests/input.ts` |
| `MAX_PENDING_UPLOADS` | 1000 | Open reservations per user | `upload.service.ts` |
| `MAX_PARALLEL_MULTIPART` | 10 | Open multipart sessions per user | same |
| `THUMBNAILS_ENABLED` | unset (on) | `false` pauses thumbnail reads/writes | `restore/thumbnail-access.ts` |
| `RESTORE_ENABLED` | `false` in examples | Enables restore and previews | `restore/service.ts` |
| `COMPLEX_PHOTOS_RESTORE_ENABLED` | `false` | Allows non-ordinary manifest restore | same |
| `PREVIEW_STORAGE_ORIGIN` | `https://s3.eu-central-003.backblazeb2.com` | Allowed origin for preview/download URLs in the web app | `apps/web/app/api/media-preview/[id]/route.ts` |
| `STORAGE_PROVIDER`, `STORAGE_ENVIRONMENT`, `B2_*`, `S3_*` | see section 3 | Storage binding | `uploads/storage-config.ts` |
| Beta caps (`MAX_SINGLE_FILE_SIZE`, `MAX_USER_STORAGE_BYTES`, `BETA_MAX_STORAGE_BYTES`, `MAX_CONCURRENT_UPLOADS`) | section 8 | Apply only when `BETA_ENABLED=true` | `beta/config.ts` |

---

## 16. Known gaps before launch

- **Physical iPhone PhotoKit upload integration is unvalidated.** `AGENTS.md` states this explicitly;
  the iOS app cannot be built or tested in Linux CI (`CLAUDE.md`).
- **Default multipart ceiling is 1 GiB** (`MULTIPART_MAX_BYTES`, hard maximum 10 GiB) and the beta file
  cap is also 1 GiB (`MAX_SINGLE_FILE_SIZE`). Long iPhone videos above these limits are rejected with
  `400 Invalid upload request` / `409 Beta file limit` (`apps/api/src/uploads/input.ts`,
  `apps/api/src/beta/config.ts`). Product decision and tested limits needed.
- **Verification reads every byte back through the API.** Each backup costs a full storage egress and
  API bandwidth; the verification GET times out at 15 minutes and the lease at 16 minutes, which may be
  too short for multi-GiB files on a slow link (`apps/api/src/uploads/storage.ts`, `verifyObject`;
  `upload.service.ts`). No load result for large files was found in the repo (**unverified**).
- **B2 presigned PUTs do not enforce the checksum or create-only semantics**; integrity rests entirely
  on post-upload verification (`createUploadAuthorization`, `authorizePart`, `completeMultipart` omit
  `ChecksumSHA256` / `IfNoneMatch` when `b2`). Acceptable by design but worth noting for egress cost and
  overwrite noise.
- **Orphaned bytes are not cleaned up for single-part uploads or for completed-but-unverified multipart
  uploads.** The `STALE_MULTIPART` job only aborts multipart uploads with no `completed_version_id`;
  nothing deletes objects written by an expired single-part session or a multipart session that was
  assembled but never verified (`apps/api/src/hardening/operations.ts`, `maintenance`, `staleMultipart`).
  Those objects occupy B2 storage without counting against any quota.
- **No bucket lifecycle rule for incomplete multipart uploads is defined in the repo.** Code comments say
  "bucket lifecycle must abort unreferenced incomplete uploads after retention"
  (`apps/api/src/uploads/upload.service.ts`), but neither `infrastructure/docker/storage-init.sh` nor any
  B2 setup script configures one (**unverified** whether it exists on the real buckets).
- **Expired reservations are released lazily.** Single-part expiry and cancelled-upload release only happen
  when the same user makes another upload request (`UploadService.expire`); the worker does not sweep them,
  so `npm run uploads:abandoned` can show long-lived abandoned rows (`scripts/list-abandoned-uploads.mjs`).
- **Worker schedules are disabled by default.** `durable_schedules.enabled` defaults to `false`
  (`apps/api/migrations/010_production_hardening.sql`) and no migration or script in the repo enables
  them, so maintenance, stale-multipart cleanup, verification retry and integrity sampling do not run
  until an operator enables the rows (**unverified** for staging).
- **Integrity sampling is thin.** One asset per hourly run, and only assets of at most 32 MiB, so videos
  and large files are never re-verified after protection (`apps/api/src/hardening/observability.ts`,
  `sampleIntegrity`).
- **Storage calls hold the user row lock** during multipart start and completion on the current branch,
  which can block all of that user's requests during slow storage calls. Fixed in PR #2 (pending merge)
  (`apps/api/src/uploads/upload.service.ts`).
- **Restore, previews and thumbnails only work in production when beta mode is on**, and restore needs
  `RESTORE_ENABLED=true` plus per-release acceptance gates; complex items (Live Photo, RAW, edited) need
  additional fidelity gates and `COMPLEX_PHOTOS_RESTORE_ENABLED`; manifests report
  `photosRestore: "DEVICE_ACCEPTANCE_PENDING"` (`apps/api/src/restore/service.ts`,
  `apps/api/src/restore/thumbnail-access.ts`, `apps/api/src/media-manifests/service.ts`).
- **Free up space is development-only** (`apps/api/src/local-storage/service.ts`, `cleanupEnabled`).
- **Beta per-user storage cap (5 GB default) is independent of the paid plan quota.** With beta enabled, a
  user on the 32 GB plan is still limited by `MAX_USER_STORAGE_BYTES` (`apps/api/src/beta/policy.ts`,
  `apps/api/migrations/017_storage_32gb.sql`).
- **Capture date and duration are not returned.** `GET /assets` and `GET /assets/:id` always return
  `captureDate: null` and `durationSeconds: null`, even though manifests store `creation_time` and
  `duration_seconds` (`apps/api/src/uploads/upload.service.ts`), so the web library cannot sort or label by
  capture date.
- **`packages/shared` `CreateUploadRequest` is out of date** (no `multipart`, `library_id`)
  (`packages/shared/src/index.ts`).
- **Test-only bypasses live in the upload/restore paths**: owner device test (`OWNER_DEVICE_TEST_*`,
  32 MiB file limit, `apps/api/src/beta/owner-test.ts`) and `DEVELOPMENT_RESTORE_TEST_ASSET_ID`
  (`apps/api/src/restore/service.ts`). They must be confirmed unset for launch.
