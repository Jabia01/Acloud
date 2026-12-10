# Acloud data model

This guide documents the PostgreSQL schema built by the forward-only migrations
in `apps/api/migrations` (`001_foundation.sql` to `018_deferred_downgrades.sql`),
the database roles and grants in `infrastructure/release`, and how migrations
are applied. Read [architecture.md](architecture.md) first for the system
context.

The migration SQL is authoritative. Where this guide describes how the
application uses a table, it cites the TypeScript file that does so.

Older per-ticket documents with overlapping content (historical detail only):
`docs/UPLOAD_LIFECYCLE.md`, `docs/DATA_LIFECYCLE.md`,
`docs/ACCOUNT_DELETION_AUDIT.md`, `docs/SMALL_PRIVATE_THUMBNAILS.md`,
`docs/PAYSTACK_SETUP.md`.

---

## 1. Conventions

- Primary keys are application-generated UUIDs (`randomUUID()` in Node), not
  database sequences.
- Status and enum columns are `text` with `CHECK (... IN (...))` constraints,
  not PostgreSQL enum types. Adding a value means a new migration that drops
  and re-adds the check (see migration 013 for an example).
- Ownership is enforced with composite foreign keys such as
  `FOREIGN KEY (device_id, user_id) REFERENCES devices(id, user_id)`, which
  stops one user's row pointing at another user's device, asset or manifest.
- Secrets and tokens are stored as SHA-256 hex digests (`CHAR(64)`), never raw.
- Append-only tables use `BEFORE UPDATE OR DELETE` triggers that raise an
  exception. Three trigger functions do this: `reject_internal_audit_change()`
  (006), `forbid_hardening_audit_change()` (010), and a few table-specific ones.
- No migration deletes customer rows. The only `DROP` statements are
  constraint drops (007 and 013).

---

## 2. Migration index

| # | File | Summary |
| --- | --- | --- |
| 001 | `001_foundation.sql` | `foundation_metadata` key/value table with `schema_stage=foundation`. |
| 002 | `002_accounts.sql` | `users`, `devices`, `sessions`, `email_verification_tokens`, `password_reset_tokens`, `auth_audit_events`. |
| 003 | `003_verified_uploads.sql` | `development_entitlements` (usage ledger), `assets`, `upload_sessions`, `asset_verifications`, `upload_audit_events`. |
| 004 | `004_multipart_uploads.sql` | Multipart columns on `upload_sessions`; `upload_parts`. |
| 005 | `005_dashboard_indexes.sql` | Covering indexes for protected-asset listings. |
| 006 | `006_internal_operations.sql` | Staff: `internal_admins`, `internal_admin_sessions`, `internal_admin_control`, `internal_admin_audit`, `operational_security_events`, `internal_upload_jobs`; operations indexes. |
| 007 | `007_billing.sql` | Billing: `billing_plans` (seeded), `billing_prices`, `billing_customers`, `billing_checkouts`, `subscriptions`, `entitlements`, `manual_entitlements`, `billing_transactions`, `billing_webhook_events`, `billing_audit`, `billing_provider_jobs`. Free-plan trigger on `users`. Drops the development quota ceiling check. |
| 008 | `008_storage_binding.sql` | `assets.storage_provider`, `assets.storage_binding`. |
| 009 | `009_local_cleanup.sql` | Cleanup columns on `assets`; `local_cleanup_proofs`, `local_cleanup_audit`. |
| 010 | `010_production_hardening.sql` | Staff MFA (`staff_credentials`, `staff_challenges`), `distributed_limits`, `durable_jobs`, `durable_schedules`, `security_audit` + `audit_outbox`, `alert_events`, `metric_events`, privacy columns on `users`, `deletion_requests`, `deletion_objects`, `privacy_exports`, `durable_email`, audit mirror and immutability triggers, `assets.privacy_deleted_at`. |
| 011 | `011_private_beta.sql` | `beta_environment`, `beta_acceptance`, `beta_invites`, beta columns on `users`, `beta_switches` (seeded), `beta_daily_uploads`, `beta_feedback`, `beta_worker_heartbeat`, `beta_error_outbox`. |
| 012 | `012_real_acceptance.sql` | `beta_admission_audit` (append-only). |
| 013 | `013_restore.sql` | `restore` beta switch (blocked), `RESTORE` admission value, `restore_events`. |
| 014 | `014_media_manifests.sql` | `media_manifest_limits`, `media_manifests`, `media_manifest_resources`, view `media_manifest_summary`; backfills a legacy manifest per existing asset. |
| 015 | `015_data_lifecycle.sql` | `account_lifecycle`, `data_holds`, deletion columns, `account_deletion_manifest`, `account_deletion_manifest_items`, `deletion_events`, `account_deletion_tombstones`, `lifecycle_replays`, `privacy_export_jobs`, `privacy_export_chunks`, `retention_policies` (seeded), `retention_runs`, `lifecycle_redelete_items`, `lifecycle_notifications`; several triggers and the `lifecycle_refresh_state()` function. |
| 016 | `016_saved_thumbnails.sql` | `saved_thumbnails` and the trigger that removes them on privacy deletion; conditional grants. |
| 017 | `017_storage_32gb.sql` | Adds the `STANDARD_32` (32 GB) plan. |
| 018 | `018_deferred_downgrades.sql` | `subscriptions.scheduled_prepaid`. |

The migration runner also creates `schema_migrations` (see section 8).

---

## 3. Entity-relationship overview

The diagram shows the main tables only. Audit, beta, lifecycle and operational
tables are described in section 4.

```mermaid
erDiagram
  users ||--o{ devices : owns
  users ||--o{ sessions : has
  devices |o--o{ sessions : "bound (device_id,user_id)"
  users ||--o{ email_verification_tokens : has
  users ||--o{ password_reset_tokens : has
  users ||--|| development_entitlements : "usage ledger"
  users ||--|| entitlements : "plan quota"
  users ||--o| manual_entitlements : "staff override"
  users ||--o| subscriptions : has
  users ||--o| billing_customers : "Paystack customer"
  users ||--o{ billing_checkouts : starts
  users ||--o{ billing_transactions : pays
  billing_plans ||--o{ billing_prices : "priced by"
  billing_plans ||--o{ entitlements : grants
  billing_prices ||--o{ subscriptions : "current price"
  billing_prices ||--o{ billing_checkouts : "for price"
  subscriptions ||--o{ billing_transactions : "linked to"
  users ||--o{ assets : owns
  devices |o--o{ assets : "uploaded from"
  assets ||--|| upload_sessions : "one session"
  upload_sessions ||--o{ upload_parts : "multipart parts"
  assets ||--o{ asset_verifications : "verification attempts"
  upload_sessions ||--o{ upload_audit_events : audited
  assets ||--o| saved_thumbnails : "small JPEG"
  users ||--o{ media_manifests : owns
  media_manifests ||--o{ media_manifest_resources : contains
  media_manifest_resources |o--o| assets : "stored as"
  users ||--o{ deletion_requests : requests
  deletion_requests ||--o| account_deletion_manifest : inventories
  account_deletion_manifest ||--o{ account_deletion_manifest_items : lists
  users ||--o| account_lifecycle : "lifecycle state"
  users ||--o{ data_holds : "legal/security holds"
  users ||--o{ privacy_exports : requests
  privacy_exports ||--o| privacy_export_jobs : "built by"
  privacy_export_jobs ||--o{ privacy_export_chunks : "encrypted chunks"
  internal_admins ||--o{ internal_admin_sessions : has
  internal_admins ||--o{ staff_credentials : "MFA"
  internal_admins ||--o{ internal_admin_audit : performs
```

---

## 4. Tables

Columns listed are the important ones, not always every column. "Intro" is the
migration that created the table; "Changed" lists later migrations that altered
it.

### 4.1 Accounts and authentication

#### `foundation_metadata` (Intro 001)
Key/value marker. Only row: `schema_stage = 'foundation'`. Not used by the
application code (no reference in `apps/api/src`).

#### `users` (Intro 002; Changed 010, 011, 015; triggers 007, 015)
Customer accounts.

| Column | Notes |
| --- | --- |
| `id` UUID PK | |
| `email`, `email_normalized` | `email_normalized` is UNIQUE (lower-cased in `apps/api/src/auth/input.ts`). |
| `password_hash` | Argon2id. |
| `email_verified_at` | Null until verified. |
| `status` | `ACTIVE`, `DISABLED` (default `ACTIVE`). |
| `privacy_state` (010) | `ACTIVE`, `DELETION_COOLDOWN`, `DELETION_IN_PROGRESS`, `DELETED`, `DELETION_FAILED_REVIEW`. |
| `abuse_review` (010) | Boolean; blocks beta activity (`BetaPolicy.active`). |
| `beta_state` (011) | `NOT_INVITED`, `INVITED`, `ACTIVE_BETA`, `SUSPENDED_BETA`, `EXITED_BETA`. |
| `beta_invite_id` (011) | FK `beta_invites`. |
| `beta_terms_version`, `beta_privacy_version`, `beta_acknowledged_at` (011) | Must equal `BETA_RELEASE_ID` for an active beta account. |
| `lifecycle_pii_version` (015) | `0` or `2`. |

Indexes: `users_operations_order (created_at DESC, id DESC)` (006),
`beta_accounts_state (beta_state, id)` (011).

Triggers on insert: `users_free_entitlement` (007) inserts a `FREE_5`
entitlement; `lifecycle_new_account` (015) inserts an `account_lifecycle` row.
`lifecycle_account_fence` (015, before insert or update) refuses to set
`status='ACTIVE'` for a user that has an `account_deletion_tombstones` row.

#### `devices` (Intro 002)
A user's registered clients. `device_identifier` (client-chosen), `display_name`,
`platform` (`ios`, `web`, `other`), `app_version`, `os_version`,
`last_seen_at`, `revoked_at`. Unique `(user_id, device_identifier)` and
`(id, user_id)` (the latter is the target of composite FKs). Index
`device_operations_order (user_id, created_at DESC, id DESC)` (006).

#### `sessions` (Intro 002)
Customer bearer sessions. `token_hash CHAR(64)` UNIQUE (SHA-256 of the opaque
token), optional `device_id` with FK `(device_id, user_id) -> devices(id, user_id)`,
`expires_at` (30 days, set in `apps/api/src/auth/auth.service.ts`),
`revoked_at`. Partial index `sessions_user_active (user_id) WHERE revoked_at IS NULL`.

#### `email_verification_tokens`, `password_reset_tokens` (Intro 002)
Single-use tokens: `token_hash` UNIQUE, `expires_at` (24 hours for verify, 30
minutes for reset per `auth.service.ts`), `used_at`. Indexed by `user_id`.

#### `auth_audit_events` (Intro 002; triggers 010)
`event` in `LOGIN`, `LOGOUT`, `SESSION_REVOKED`, `OTHER_SESSIONS_REVOKED`,
`DEVICE_REVOKED`, `PASSWORD_RESET`, `EMAIL_VERIFIED`; `target_id`. Index
`auth_audit_user (user_id, created_at)`. Append-only
(`auth_audit_immutable`, 010) and mirrored into `security_audit`
(`mirror_auth_audit`, 010).

### 4.2 Uploads and media

#### `development_entitlements` (Intro 003; Changed 007)
Despite the name, this is the live per-user usage ledger used everywhere
(`EntitlementService.lock` in `apps/api/src/billing/entitlement.ts`,
`UploadService` in `apps/api/src/uploads/upload.service.ts`).

| Column | Notes |
| --- | --- |
| `user_id` PK, FK `users` | |
| `plan` | Always `FREE_DEV` (check). Legacy. |
| `quota_bytes` | Overwritten on every entitlement projection with the effective quota (plan or manual override). |
| `protected_bytes` | Sum of verified asset sizes. |
| `reserved_bytes` | Bytes reserved by in-flight uploads. |

All three counters must be `>= 0`. Migration 003 also had
`CHECK(protected_bytes + reserved_bytes <= quota_bytes)`; migration 007 dropped
it so an account can stay over quota after a downgrade without losing data.
Quota is now enforced atomically by the reservation `UPDATE` in the upload
service. Trigger `lifecycle_quota_state` (015) refreshes `account_lifecycle`.

#### `assets` (Intro 003; Changed 008, 009, 010; trigger 016)
One stored object (one original file or one PhotoKit resource).

| Column | Notes |
| --- | --- |
| `id` PK, `user_id` FK, `device_id` | FK `(device_id, user_id) -> devices`. Unique `(id, user_id)`. |
| `media_type` | `image`, `video`, `test`. |
| `expected_size_bytes` (> 0), `expected_checksum` (64 lowercase hex) | Declared by the client at upload creation. |
| `storage_object_key` | UNIQUE. Server-generated `objects/<8 hex>/<uuid>`. |
| `storage_version_id`, `verified_size_bytes` | Set only on successful verification. |
| `status` | `QUEUED`, `UPLOADING`, `UPLOADED`, `VERIFYING`, `PROTECTED`, `FAILED`, `CANCELLED`, `EXPIRED`. |
| `protected_at` | |
| `storage_provider` (008) | `minio` or `backblaze_b2` (default `minio` for legacy rows). |
| `storage_binding` (008) | SHA-256 of provider, environment, endpoint, bucket (`storageBinding()` in `storage-config.ts`). Required unless provider is `minio` (`assets_storage_binding_required`). |
| `source_library_id` (009) | Device library identifier (UUID). |
| `cleanup_integrity_state` (009) | `UNKNOWN`, `VERIFIED`, `INVALID`; `cleanup_integrity_checked_at`. Also used by integrity sampling. |
| `privacy_deleted_at` (010) | Tombstone for explicit account deletion; protected history keeps its meaning. |

Key checks (003):
- `CHECK((status='PROTECTED') = (protected_at IS NOT NULL))`
- `CHECK(status<>'PROTECTED' OR (storage_version_id IS NOT NULL AND verified_size_bytes=expected_size_bytes))`

Indexes: `assets_protected_order` and `assets_protected_media_order` (005,
partial on `status='PROTECTED'`, covering), `assets_provider_status` (008),
`assets_integrity_sample` (010, protected and not privacy-deleted),
`assets_owner_created_order` (010).

Trigger `asset_private_thumbnail_deletion` (016): when `privacy_deleted_at` is
set, deletes the asset's `saved_thumbnails` row.

#### `upload_sessions` (Intro 003; Changed 004)
One upload attempt per asset (`asset_id` UNIQUE).

| Column | Notes |
| --- | --- |
| `user_id`, `asset_id` | FK `(asset_id, user_id) -> assets`. |
| `idempotency_key`, `request_hash` | Unique `(user_id, idempotency_key)`; a retry with the same key and same request returns the same session. |
| `status` | Same eight values as `assets.status`. |
| `expected_size_bytes`, `expected_checksum` | Copied from the request. |
| `expires_at` | Single: `UPLOAD_TTL_SECONDS` (max 300 s). Multipart: `MULTIPART_SESSION_SECONDS` (default and max 7 days) (`apps/api/src/uploads/input.ts`). |
| `completed_at` | |
| `verification_lease`, `verification_lease_until` | 16-minute fence for verification. |
| `last_error_code` | e.g. `UPLOAD_EXPIRED`, `STORAGE_UNAVAILABLE`, `SIZE_MISMATCH`, `CHECKSUM_MISMATCH`, `OBJECT_MISSING`, `IMMUTABILITY_UNAVAILABLE`. |
| `reservation_released_at` | Set when the reserved bytes are moved to protected or released. |
| `transfer_mode` (004) | `single` or `multipart`. |
| `part_size_bytes` (004) | 5 MiB to 64 MiB. |
| `multipart_upload_id`, `completed_version_id`, `cleanup_completed_at` (004) | |

Indexes: `uploads_expiry` (partial, reservation not released),
`uploads_abandoned` (partial, not terminal), `multipart_cleanup` (004),
`upload_operations_order` (006).

#### `upload_parts` (Intro 004)
PK `(upload_session_id, part_number)`; `part_number` 1 to 10000;
`expected_size_bytes` up to 64 MiB; `expected_checksum`; `storage_etag`;
`completed_at`.

#### `asset_verifications` (Intro 003)
One row per verification attempt: `attempt_id` UNIQUE (the lease id),
`storage_size_bytes`, `storage_checksum`, `verification_status`
(`SUCCEEDED`, `FAILED`), `error_code`, `verified_at`.
`CHECK((verification_status='SUCCEEDED') = (verified_at IS NOT NULL))`.
The manifest summary view and free-up-space eligibility require a matching
`SUCCEEDED` row as evidence.

#### `upload_audit_events` (Intro 003; triggers 010)
`upload_session_id`, `event`, `error_code`. Events written by
`upload.service.ts`: `CREATED`, `TRANSFER_INTENT`, `MULTIPART_STARTED`,
`MULTIPART_COMPLETED`, `CLIENT_RECEIPT_CLAIM`, `VERIFICATION_STARTED`,
`VERIFIED_PROTECTED`, `VERIFICATION_FAILED`, `CANCELLED`. Append-only
(`upload_audit_immutable`) and mirrored into `security_audit`
(`mirror_upload_audit`).

#### `saved_thumbnails` (Intro 016)
Small private derivative per asset: `asset_id` PK (FK `assets ON DELETE CASCADE`),
`user_id`, `cloud_version_id`, `source_sha256`, `thumbnail_sha256` (all 64
hex), `jpeg bytea` 4 to 40960 bytes, `width`/`height` 1 to 240. Index
`saved_thumbnails_account (user_id, created_at)`. Removed automatically when
the asset is privacy-deleted. The JPEG validator in
`apps/api/src/restore/thumbnail-policy.ts` rejects EXIF/XMP/IPTC and comments.

#### `restore_events` (Intro 013)
Restore telemetry: `code` in `REQUESTED`, `DOWNLOAD_OK`, `DOWNLOAD_FAILED`,
`CHECKSUM_FAILED`, `SAVE_FAILED`, `COMPLETED`, `CLEANUP_FAILED`;
`duration_ms` (0 to 24 h), `retry_count` (0 to 100). Indexed by time/code and
by user/time. The API rate-limits to 120 events per user per minute
(`apps/api/src/restore/service.ts`).

### 4.3 Media manifests (Intro 014)

#### `media_manifest_limits`
Per-user counter `created_count` (0 to 1,000,000).

#### `media_manifests`
One logical Photos item. `device_id`, `library_id`, `source_token`,
`source_fingerprint` (64 hex), `manifest_version` (=1), `media_type`, `kind`
(`ORDINARY`, `LIVE_PHOTO`, `RAW`, `RAW_JPEG`, `EDITED`, `COMPLEX`,
`LEGACY_SINGLE`), `policy` (= `PRESERVE_ALL_AVAILABLE`), `source_changed`,
`review_required`, `legacy`, creation/modification times, pixel dimensions,
`duration_seconds`. Unique `(id, user_id)` and
`(user_id, device_id, library_id, source_token, source_fingerprint)`. FK
`(device_id, user_id) -> devices`. Indexes `media_manifest_page`,
`media_manifest_source`.

#### `media_manifest_resources`
Up to 16 resources per manifest (`ordinal` 0 to 15, unique per manifest).
`role` in `PRIMARY_STILL`, `PRIMARY_VIDEO`, `PAIRED_VIDEO`, `RAW_ORIGINAL`,
`JPEG_COMPANION`, `EDITED_RENDER`, `ADJUSTMENT_DATA`, `ADJUSTMENT_BASE`,
`DEPTH_DATA`, `AUXILIARY`, `UNKNOWN_REQUIRED`, `UNKNOWN_OPTIONAL`,
`DERIVED_PREVIEW`; `resource_type` (PhotoKit numeric type), `uti`, `required`,
`class` (`ORIGINAL`, `EDITED`, `AUXILIARY`, `DERIVED`, `UNKNOWN`),
`expected_size` (1 B to 10 GiB) and `expected_sha256` (both null or both set),
`asset_id` UNIQUE with FK `(asset_id, user_id) -> assets`.

#### View `media_manifest_summary`
Joins each manifest to its resources and assets and computes
`resource_count`, `required_count`, `protected_count`, `verified_bytes`,
`integrity_degraded` and `protection_state`:

| `protection_state` | Condition (in order) |
| --- | --- |
| `SOURCE_CHANGED` | `source_changed` |
| `UNSUPPORTED` | `review_required` |
| `INCOMPLETE` | a required resource's asset has `cleanup_integrity_state='INVALID'`, or `UNKNOWN` after being checked |
| `FULLY_PROTECTED` | every required resource has a `PROTECTED`, not privacy-deleted asset whose checksum, size and version match and a matching `SUCCEEDED` verification |
| `PARTIALLY_PROTECTED` | at least one such resource |
| `NOT_PROTECTED` | otherwise |

Backfill: migration 014 creates a `LEGACY_SINGLE` manifest (same id as the
asset) and one `PRIMARY_STILL`/`PRIMARY_VIDEO` resource for every existing
asset.

### 4.4 Billing (Intro 007; Changed 017, 018)

#### `billing_plans`
`code` UNIQUE, `display_name`, `quota_bytes`, `active`. Trigger
`billing_plan_quota` forbids changing `code` or `quota_bytes`. Seeded rows
(decimal bytes):

| id suffix | code | quota |
| --- | --- | --- |
| ...001 | `FREE_5` | 5 GB |
| ...008 (017) | `STANDARD_32` | 32 GB |
| ...002 | `STANDARD_64` | 64 GB |
| ...003 | `STANDARD_128` | 128 GB |
| ...004 | `STANDARD_256` | 256 GB |
| ...005 | `STANDARD_512` | 512 GB |
| ...006 | `STANDARD_1TB` | 1 TB |
| ...007 | `STANDARD_2TB` | 2 TB |

#### `billing_prices`
Immutable price versions: `plan_id`, `billing_interval` (`MONTHLY`, `ANNUAL`),
`currency` (3 uppercase letters), `amount_minor` (> 0), `provider_plan_code`
(Paystack plan code), `environment` (`TEST`, `LIVE`), `active` (default
`false`), `effective_at`, `ends_at`. Trigger `billing_price_version` refuses
changes to plan, interval, currency, amount, plan code or environment; only
`active`/dates may change. Index `billing_prices_lookup`. No migration inserts
prices.

#### `billing_customers`
`user_id` PK, `provider` (= `PAYSTACK`), `provider_customer_id` UNIQUE.

#### `billing_checkouts`
`price_id`, `request_key` (unique per user), `provider_reference` UNIQUE,
`generation`, `status` (`PENDING`, `READY`, `VERIFIED`, `FAILED`),
`authorization_url`, `expires_at` (default 1 hour). Partial unique index
`billing_one_pending_checkout`: at most one `PENDING`/`READY` checkout per
user.

#### `subscriptions`
One per user (`user_id` UNIQUE). `plan_id`, `price_id`,
`provider_subscription_id` UNIQUE, `status` (`ACTIVE`, `PAST_DUE`,
`GRACE_PERIOD`, `CANCEL_AT_PERIOD_END`, `CANCELED`, `EXPIRED`),
`billing_interval`, `current_period_start/end`, `cancel_at_period_end`,
`grace_period_end`, `last_paid_at`, `generation`, scheduled change fields
(`scheduled_plan_id`, `scheduled_price_id`, `scheduled_effective_at`),
`provision_state` (`PENDING`, `READY`, `AMBIGUOUS`), and (018)
`scheduled_prepaid` boolean default `true`: existing scheduled changes keep
their prepaid meaning; new deferred downgrades set it `false` and wait for a
verified renewal payment (`apps/api/src/billing/entitlement.ts`). Trigger
`lifecycle_subscription_state` (015) refreshes `account_lifecycle`.

#### `entitlements`
Plan quota per user: `plan_id`, `quota_bytes`, `source` (`FREE`,
`SUBSCRIPTION`), `effective_at`. Backfilled with `FREE_5` for all existing
users in 007; new users get it from the `users_free_entitlement` trigger.

#### `manual_entitlements`
Staff override: `quota_bytes` (0 to 10 TiB), `expires_at` (null means no
expiry), `reason`. Migration 007 copied every old `development_entitlements`
quota here with reason `LEGACY_DEVELOPMENT_QUOTA` so no quota changed silently.
When active it takes precedence over the plan quota (`EntitlementService.lock`).

#### `billing_transactions`
Immutable (`billing_transaction_immutable`). `provider_reference`,
`provider_transaction_id`, `amount_minor`, `currency`, `status`
(`SUCCESS`, `FAILED`), `paid_at`. Unique `(provider_reference, status)` and
`(provider_transaction_id, status)`, which makes payment recording idempotent.

#### `billing_webhook_events`
`event_key` UNIQUE, `event_type`, `payload_hash`, `processing_status`
(`PROCESSED`, `IGNORED`). Ensures each Paystack event is handled once.

#### `billing_audit`
Append-only (`billing_audit_immutable`), mirrored into `security_audit`.
`action`, `correlation_id`, `summary`. Unique `(user_id, action, correlation_id)`
so the same transition is recorded once.

#### `billing_provider_jobs`
Pending provider-side work, currently subscription cancellation:
`subscription_code` UNIQUE, `status` (`PENDING`, `DONE`). Written by
`billing/service.ts` and `lifecycle/service.ts`.

### 4.5 Staff and operations

#### `internal_admins` (Intro 006)
Staff identities: `email_normalized` UNIQUE, `password_hash`, `role`
(`SUPERADMIN`, `SUPPORT`, `READ_ONLY_OPS`), `status` (`ACTIVE`, `DISABLED`).

#### `internal_admin_sessions` (Intro 006; Changed 010)
`token_hash` UNIQUE, `expires_at` (15 minutes), `last_seen_at`, `revoked_at`,
(010) `mfa_verified_at`, `mfa_credential_id` FK `staff_credentials`. Partial
index on active sessions.

#### `internal_admin_control` (Intro 006)
Single row (`id = true`). Staff transactions lock it `FOR SHARE` or
`FOR UPDATE` to serialize exclusive operations (`AdminService.authorize`).

#### `internal_admin_audit` (Intro 006)
`admin_id`, `role`, `action`, `target_type`, `target_id`, `reason`,
`correlation_id`, `request_hash`, `before_summary`, `after_summary`, `result`.
Unique `(admin_id, correlation_id)` gives idempotent staff mutations.
Append-only (`internal_audit_immutable`), mirrored into `security_audit`.

#### `operational_security_events` (Intro 006)
Lightweight security counters (`code`, optional `user_id`/`admin_id`), e.g.
`CUSTOMER_RATE_LIMIT`, `ADMIN_RATE_LIMIT`, `ADMIN_LOGIN_FAILED`,
`UPLOAD_TARGET_UNAVAILABLE`. Append-only (010), mirrored.

#### `internal_upload_jobs` (Intro 006)
Staff-requested `VERIFY` or `ABORT` of an upload. `state` (`PENDING`,
`RUNNING`, `SUCCEEDED`, `FAILED`, `DENIED`), `claimed_at`, `finished_at`.
Partial unique index `internal_jobs_active`: one active job per upload.

#### `staff_credentials` (Intro 010)
`kind` `TOTP` (requires `encrypted_secret`) or `PASSKEY` (requires
`public_key` JWK and `credential_key`). `last_step` (TOTP replay guard),
`sign_count` (passkey counter), `revoked_at`.

#### `staff_challenges` (Intro 010)
Passkey challenges: `challenge_hash`, `expires_at` (2 minutes), `used_at`.
Purged one day after expiry by `MAINTENANCE`.

#### `distributed_limits` (Intro 010)
Rate-limit counters: `key_hash` PK (HMAC), `count`, `expires_at`. Expired rows
deleted by `MAINTENANCE`.

#### `durable_jobs` (Intro 010)
The job queue (see architecture section 4). `kind`, `dedupe_key` UNIQUE,
`payload` JSONB, `state` (`PENDING`, `RUNNING`, `SUCCEEDED`, `DEAD`),
`attempts`, `max_attempts` (1 to 20, default 8), `available_at`, `lease_id`,
`lease_until`, `last_error_code`, `finished_at`. Index `durable_jobs_ready`.

#### `durable_schedules` (Intro 010; Changed 010, 015)
`name` PK, `kind`, `interval_seconds` (30 to 86400), `next_at`, `enabled`
(default `false`), `cursor_id` (pagination cursor for `billing` and
`maintenance`). Seeded: `maintenance` (300 s), `billing` (300),
`staff_uploads` (60), `integrity_sample` (3600), `audit_forward` (60),
`observability` (60), `privacy_deletion` (300), and in 015
`lifecycle-retention` (86400). All seeded disabled.

#### `security_audit` and `audit_outbox` (Intro 010)
`security_audit` is the unified, append-only audit stream: `actor_type`
(`STAFF`, `ACCOUNT`, `SYSTEM`, `WORKER`), `actor_id`, `role`, `action`,
`target_type`, `target_id`, `correlation_id`, `outcome`, `summary`. Rows come
from direct inserts and from `mirror_existing_audit()`, which copies inserts on
`internal_admin_audit`, `billing_audit`, `auth_audit_events`,
`operational_security_events` and `upload_audit_events` (keeping only status,
role and quota fields of the before/after summaries). Trigger
`security_audit_forward` inserts each new id into `audit_outbox`
(`attempts`, `available_at`, `delivered_at`, `last_error_code`), which
`AUDIT_FORWARD` drains.

#### `alert_events`, `metric_events` (Intro 010)
`alert_events`: `code`, `severity` (`WARNING`, `CRITICAL`), `window_key`
(5-minute window), `summary`, `delivered_at`; unique `(code, window_key)`
de-duplicates alerts. `metric_events`: `code`, `value`, `duration_ms` for
counters such as `RATE_LIMITED` and `PROTECTION_UNAVAILABLE`.

#### `durable_email` (Intro 010)
Encrypted outgoing mail: `user_id` (nullable), `kind`, `encrypted_payload`
(AES-256-GCM, wiped after send or expiry), `state` (`PENDING`, `SENT`,
`DEAD`), `sent_at`.

### 4.6 Privacy, deletion and lifecycle

#### `deletion_requests` (Intro 010; Changed 010, 015)
`state` (`COOLDOWN`, `IN_PROGRESS`, `CANCELLED`, `DELETED`, `FAILED_REVIEW`),
`cancel_hash`, `not_before` (end of cooling-off), `requested_session_id` FK
`sessions`, `billing_cancelled`, `manifest_complete`, `manifest_cursor`,
`final_scan_cursor`, and in 015 `lifecycle_version` (default 2),
`idempotency_key`, `reauthenticated_at`, `execution_started_at`. Partial unique
index `deletion_active`: at most one active request per user;
`deletion_request_idempotency` on `(user_id, idempotency_key)`.

#### `deletion_objects` (Intro 010)
Earlier per-version deletion list: PK `(request_id, asset_id, version_id)`,
`state` (`PENDING`, `DELETED`). Superseded in practice by
`account_deletion_manifest_items` (015); whether it is still written is
unverified.

#### `privacy_exports` (Intro 010)
`state` (`PENDING`, `READY`, `EXPIRED`, `FAILED`), `expires_at` (default
`PRIVACY_EXPORT_RETENTION_HOURS`, 24 h), `payload` (cleared on expiry).
At most 3 pending/ready per user (`PrivacyService.export`).

#### `account_lifecycle` (Intro 015)
One row per user: `state` in `ACTIVE`, `PAYMENT_PAST_DUE`, `GRACE_PERIOD`,
`OVER_QUOTA`, `CANCELED_SUBSCRIPTION`, `DELETION_REQUESTED`,
`DELETION_COOLDOWN`, `DELETION_IN_PROGRESS`, `DELETION_PARTIAL`, `DELETED`,
`LEGAL_HOLD`, `SECURITY_HOLD`, `RECOVERY_REVIEW`; `version` increments on each
change. Backfilled from `users.privacy_state`. Kept current by
`lifecycle_refresh_state(user)` (holds first, then over-quota, grace, past due,
canceled), called from triggers on `subscriptions` and
`development_entitlements`. The function only projects state; it never creates
deletion work.

#### `data_holds` (Intro 015)
`kind` (`LEGAL_HOLD`, `SECURITY_HOLD`), `reason_code`, `created_by`,
`released_at`, `released_by`. Trigger `lifecycle_hold_evidence` forbids delete
and allows only a single release update. An unreleased hold blocks deletion
and multipart cleanup.

#### `account_deletion_manifest` and `account_deletion_manifest_items` (Intro 015)
The manifest (`request_id` PK) records `state` (`BUILDING`, `REVIEW`,
`FINALIZED`, `EXECUTING`, `COMPLETE`), cursors, `asset_count`,
`object_count`, `expected_bytes`, `digest`, `archive_ready`. Items list each
object version to delete: `asset_id`, `resource_id`, `kind` (`OBJECT`,
`MULTIPART`, `REVIEW`), `provider`, `binding`, `object_key`,
`provider_version_id`, `state` (`PENDING`, `ATTEMPTING`, `DELETED`, `REVIEW`,
`RETAINED`), `attempts`, lease fields. Unique
`(request_id, asset_id, kind, provider_version_id)`.

#### `deletion_events` (Intro 015)
Append-only deletion event log (`lifecycle_events_immutable`).

#### `account_deletion_tombstones` (Intro 015)
Append-only proof of completed deletion: `user_id` PK, `deletion_id`,
`completed_at`, `manifest_digest`, `identity_hmac` (keyed HMAC of the email,
optional expiry), `archive_digest`. On insert, trigger
`lifecycle_tombstone_suppression` disables the user, revokes sessions,
privacy-deletes assets, releases reservations, zeroes usage and cancels the
subscription.

#### `lifecycle_replays`, `lifecycle_redelete_items` (Intro 015)
Used after a database restore: tombstones replayed from the encrypted ledger
(`apps/api/src/lifecycle/ledger.ts`) create replay records (`SUPPRESSED`,
`REDELETION_QUEUED`, `REVIEW`, plus `inventory_verified`) and re-delete items
for objects that reappeared.

#### `lifecycle_notifications` (Intro 015)
Links deletion events (`REQUESTED`, `CANCELLED`, `PARTIAL`, `COMPLETED`) to a
`durable_email` row; PK `(request_id, event)` sends each notice once.

#### `privacy_export_jobs`, `privacy_export_chunks` (Intro 015)
Job (`id` = `privacy_exports.id`): `schema_version`, `category`, `cursor_id`,
`item_count`, `state` (`BUILDING`, `READY`, `EXPIRED`, `FAILED`), `manifest`.
Chunks: PK `(export_id, sequence)`, `category`, `item_count` (0 to 500),
`sha256`, `encrypted_payload`.

#### `retention_policies`, `retention_runs` (Intro 015)
Policies per category (`upload_sessions`, `multipart_sessions`,
`failed_jobs`, `audit_logs`, `auth_events`, `security_events`,
`billing_records`, `deletion_records`, `tombstones`, `privacy_exports`,
`temporary_artifacts`, `restore_temp_files`, `cleanup_proofs`,
`support_logs`, `invites`) with `retention_class` (`DELETE`, `ANONYMIZE`,
`RETAIN`, `TOMBSTONE`), `duration_seconds` (1 hour to 10 years),
`legal_approval` (`PENDING`, `APPROVED`, `REJECTED`), `enabled`. A policy can
only be enabled when legally approved and, for delete/anonymize, with a
duration. All seeded `PENDING` and disabled; only `privacy_exports` has a
duration (86400 s). Runs record `mode` (`DRY_RUN`, `APPLY`), `state`,
`policy_digest`, counts.

### 4.7 Local cleanup ("free up space") (Intro 009)

#### `local_cleanup_proofs`
A single-use approval for the device to remove up to 10 local originals:
`session_id`, `device_id`, `library_id`, `token_hash` UNIQUE, `asset_ids`
(1 to 10), `snapshot_hash`, `state` (`PREPARING`, `PREPARED`, `CONSUMING`,
`CONSUMED`, `REJECTED`), `expires_at`, `consumed_at`, `reported_result`
(`REMOVED`, `CANCELLED`, `FAILED`, `RECONCILE_REQUIRED`). Partial unique index
`local_cleanup_one_active`: one active proof per user.

#### `local_cleanup_audit`
Append-only. `event` (`PREPARING`, `PREPARED`, `CONSUMING`, `APPROVED`,
`REJECTED`, `CLIENT_REPORTED`), `item_count`.

### 4.8 Private beta (Intro 011, 012, 013)

| Table | Purpose |
| --- | --- |
| `beta_environment` | Exactly one row (unique index on `(true)`): `resource_hash` binding the beta to a database and bucket (`resourceHash()` in `apps/api/src/beta/config.ts`). |
| `beta_acceptance` | PK `(environment_id, release_id, gate)`; `status` (`PASS`, `PENDING`, `BLOCKED`), `evidence_id`, `approved_by` (staff). Gates listed in `mandatoryGates` / `requiredGates()`. |
| `beta_invites` | `email_normalized`, `token_hash`, `status` (`PENDING`, `REDEEMED`, `REVOKED`), `created_by`, `expires_at`. One pending invite per email. |
| `beta_switches` | Kill switches seeded unblocked: `registration`, `activation`, `uploads`, `multipart`, `downloads`, `checkout`, `admin_mutation`, `free_up_space`, `account_deletion`, `privacy_export`, `worker_upload`, `worker_billing`, `worker_privacy`, `worker_email`, `worker_operations`; plus `restore` seeded blocked (013). |
| `beta_daily_uploads` | PK `(user_id, day)`, `bytes` uploaded that UTC day (cap `MAX_DAILY_UPLOAD_BYTES`). |
| `beta_feedback` | `category` (`BACKUP`, `RESTORE`, `ACCOUNT`, `OTHER`), `message` up to 2000 chars, `app_version`. |
| `beta_worker_heartbeat` | `worker_id`, `last_seen_at`, `state` (`RUNNING`, `STOPPED`). |
| `beta_error_outbox` | Safe failure records (`code`, `service`, `correlation_id`) awaiting delivery. |
| `beta_admission_audit` (012, 013) | Append-only admission decisions: `admission` (`REAL_MEDIA`, `PAYMENTS`, `FREE_UP_SPACE`, `RESTORE`), `accepted`, `evidence_digest`. |

---

## 5. State machines

### 5.1 Upload and asset status

`assets.status` and `upload_sessions.status` move together
(`apps/api/src/uploads/upload.service.ts`, worker handlers in
`apps/api/src/hardening/operations.ts`).

```mermaid
stateDiagram-v2
  [*] --> QUEUED: POST /uploads (quota reserved)
  QUEUED --> UPLOADING: POST /uploads/:id/start or multipart begin
  QUEUED --> UPLOADED: POST /uploads/:id/complete
  UPLOADING --> UPLOADED: complete (client receipt claim)
  UPLOADED --> VERIFYING: same transaction, 16-min lease
  VERIFYING --> PROTECTED: size + SHA-256 + version verified
  VERIFYING --> FAILED: verification failed
  FAILED --> UPLOADED: complete retried (client or UPLOAD_VERIFY job)
  QUEUED --> CANCELLED: DELETE /uploads/:id
  UPLOADING --> CANCELLED: DELETE /uploads/:id
  FAILED --> CANCELLED: DELETE /uploads/:id
  QUEUED --> EXPIRED: expires_at passed
  UPLOADING --> EXPIRED: expires_at passed / STALE_MULTIPART
  FAILED --> EXPIRED: expires_at passed
  PROTECTED --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
```

Rules:

- `PROTECTED` is terminal and cannot be cancelled ("Protected assets cannot be
  cancelled"); the database checks in section 4.2 make an unverified
  `PROTECTED` row impossible.
- `DELETE /uploads/:id` cancels any session that is not `PROTECTED` and still
  holds its reservation (the diagram shows the common cases). A cancelled
  session's `expires_at` is shortened to at most 360 s ahead, and the quota
  reservation is released only once that passes, so that any upload URL
  already issued has expired first (`cancel()` in `upload.service.ts`).
- On `PROTECTED`, `reserved_bytes` move to `protected_bytes` in the same
  transaction. On `EXPIRED` (and cancelled sessions after expiry), the
  reservation is released.
- Multipart uploads must finish `complete-multipart` (recording
  `completed_version_id`) before `complete`; verification then requires the
  stored version to equal that id.
- Account deletion does not change `status`; it sets
  `assets.privacy_deleted_at`.

### 5.2 Durable job state

```mermaid
stateDiagram-v2
  [*] --> PENDING: enqueue (dedupe_key)
  PENDING --> RUNNING: claim (20-min lease)
  RUNNING --> SUCCEEDED: complete (lease matches)
  RUNNING --> PENDING: fail, attempts < max (backoff)
  RUNNING --> DEAD: fail or lease expired, attempts >= max
  RUNNING --> RUNNING: lease expired, reclaimed
```

### 5.3 Account deletion (simplified)

```mermaid
stateDiagram-v2
  [*] --> COOLDOWN: POST /privacy/deletion (password re-auth)
  COOLDOWN --> CANCELLED: cancel capability
  COOLDOWN --> IN_PROGRESS: not_before reached, billing cancelled, no holds
  IN_PROGRESS --> DELETED: manifest items deleted, tombstone written
  IN_PROGRESS --> FAILED_REVIEW: ACCOUNT_DELETE job dead or items need review
  COOLDOWN --> FAILED_REVIEW: job dead
```

Execution only proceeds when `ACCOUNT_DELETION_EXECUTION_ENABLED=true`
(`apps/api/src/hardening/operations.ts`).

### 5.4 Subscription status

`ACTIVE` -> `GRACE_PERIOD` when the period ends without renewal, ->
`EXPIRED` (back to `FREE_5` entitlement) when `grace_period_end` passes
(7 days after period end where `entitlement.ts` sets it), or
`CANCELED` at period end if `cancel_at_period_end`
(`EntitlementService.lock` in `apps/api/src/billing/entitlement.ts`). Data is
never deleted by these transitions.

---

## 6. Database roles and grants

`infrastructure/release/roles.sql` is an operator-reviewed example for a
dedicated beta database, executed by the database owner. It creates four
`NOLOGIN` roles (real login or IAM principals are mapped to them; no passwords
are stored in the repo):

| Role | Purpose |
| --- | --- |
| `backup_beta_migrator` | Owns schema `backup_beta`; runs migrations. |
| `backup_beta_runtime` | API runtime. |
| `backup_beta_operator` | Operator tooling (acceptance evidence, staff credentials). |
| `backup_beta_auditreader` | Read-only audit access. |

It also revokes `CREATE` on schema `public` from `PUBLIC` and grants `USAGE` on
`backup_beta` to runtime, operator and auditreader.

`infrastructure/release/grants.sql` (run after migrations, as the migrator,
with `search_path=backup_beta`):

| Role | Grants |
| --- | --- |
| `backup_beta_runtime` | `SELECT, INSERT, UPDATE, DELETE` on all tables in the schema, then revokes writes on `schema_migrations`, `beta_environment`, `beta_acceptance`, and revokes `UPDATE, DELETE` on `security_audit`, `internal_admin_audit`, `beta_admission_audit`, `auth_audit_events`, `upload_audit_events`, `billing_audit`, `local_cleanup_audit`. On `saved_thumbnails`, `UPDATE` is revoked. |
| `backup_beta_operator` | `SELECT` on all tables; `INSERT, UPDATE` on `beta_environment`, `beta_acceptance`, `staff_credentials`, `internal_admin_sessions`; `INSERT` on `security_audit`. All access to `saved_thumbnails` revoked (thumbnail bytes are customer data). |
| `backup_beta_auditreader` | `SELECT` on `security_audit`, `internal_admin_audit`, `beta_admission_audit`; nothing on `saved_thumbnails`. |

Migration 016 also contains a conditional grant block: if the roles exist it
grants `SELECT, INSERT, DELETE` on `saved_thumbnails` to `backup_beta_runtime`,
`DELETE` plus `SELECT(asset_id, user_id)` to a `backup_beta_worker` role, and
revokes all from `backup_beta_operator`.

Grants on `ALL TABLES` only cover tables that exist when the script runs, so
`grants.sql` must be re-applied after each migration (the file says "Reapply
reviewed grants after additive migrations").

---

## 7. Where quota numbers come from

| Source | Table | Notes |
| --- | --- | --- |
| Plan | `entitlements.quota_bytes` | `FREE_5` by default; set from verified subscription. |
| Staff override | `manual_entitlements.quota_bytes` | Wins while not expired. |
| Effective quota and usage | `development_entitlements` | `quota_bytes` rewritten on each `EntitlementService.lock`; `protected_bytes`/`reserved_bytes` are the authoritative usage counters. |
| Beta caps | env (`MAX_USER_STORAGE_BYTES`, `BETA_MAX_STORAGE_BYTES`, `MAX_DAILY_UPLOAD_BYTES`, ...) | Enforced in `BetaPolicy.upload` when beta mode is on. |

---

## 8. Running migrations

### 8.1 `scripts/migrate.mjs` (`npm run db:migrate`)

1. Requires `DATABASE_URL`. If `DATABASE_CA_FILE` is set the URL must have
   `sslmode=verify-full` and the CA is pinned (`rejectUnauthorized:true`).
2. Connects with a 3 s connect timeout and a 10 s `statement_timeout`.
3. Opens one transaction and takes `pg_advisory_xact_lock(73491001)` so two
   runners cannot race.
4. Creates `schema_migrations (name PK, checksum, applied_at)` if missing.
5. Reads files matching `^\d+_[a-z0-9_]+\.sql$` from `apps/api/migrations`,
   sorted by name. For each file it computes the SHA-256 of the file contents:
   - already recorded with the same checksum: skipped;
   - recorded with a different checksum: fails with "Applied migration was
     modified" (this is why applied migrations must never be edited);
   - not recorded: executed, then recorded.
6. Commits once at the end. Any failure rolls back every migration in the run.
7. On failure it prints a fixed message without connection details.

Because the whole run is one transaction with a 10 s statement timeout, a
single slow statement aborts the run. Migrations are plain SQL; there is no
down/rollback mechanism (forward-only by design, AGENTS.md rule 15/16).

### 8.2 `scripts/release-migrate.mjs`

Wrapper for hosted staging releases (used by
`node infrastructure/railway/start.mjs migrate`). It refuses to run unless:

- `--apply` is passed,
- `NODE_ENV=production` and `APP_ENV=staging`,
- `BETA_DATABASE_NAME` and `DATABASE_CA_FILE` are set,
- the database name in `DATABASE_URL` equals `BETA_DATABASE_NAME`,
- `sslmode=verify-full`,
- the URL's user equals `BETA_MIGRATION_ROLE`.

It then calls `migrate()` and prints `{"applied": n, "result": "PASS"}`.
The Railway wrapper additionally checks the staging-only conditions in
`infrastructure/railway/start.mjs` and requires the migrator identity to be
separate from the API and worker identities (`infrastructure/railway/README.md`).

### 8.3 Adding a migration

- Add the next numbered file (`019_<name>.sql`); never edit an applied one.
- Keep changes additive. Destructive changes need written documentation and a
  recovery strategy (AGENTS.md rule 16).
- If you add an enum value, drop and re-add the check constraint (pattern in
  013).
- Re-apply `infrastructure/release/grants.sql` afterwards and decide grants for
  any new table.
- Run integration tests against a local database (`npm run test:integration`);
  there is a migration integration test at
  `apps/api/test/billing-migration.integration.ts`.

---

## Known gaps before launch

- No `billing_prices` rows are created by any migration or script.
  `scripts/paystack-test-plans.mjs` only creates and verifies Paystack TEST
  plans and writes a JSON file; `docs/PAYSTACK_SETUP.md` says to "Create
  immutable billing_prices versions" manually. There are no `LIVE` prices and
  no reviewed process for inserting them, so checkout cannot work in
  production until this exists.
- `infrastructure/release/roles.sql` and `grants.sql` are staging/beta only
  (schema `backup_beta`, roles `backup_beta_*`). There is no production schema,
  role set or grants file.
- `infrastructure/release/grants.sql` header says "Apply only after migrations
  001–012"; it predates migrations 013 to 018 and has no explicit entries for
  their tables (for example `deletion_events`, `account_deletion_tombstones`,
  `restore_events`, `media_manifests`). Runtime write restrictions on newer
  append-only tables rely only on triggers.
- Migration 016 grants to a `backup_beta_worker` role that `roles.sql` does not
  create (`apps/api/migrations/016_saved_thumbnails.sql`). The Railway README
  mentions separate runtime, worker and migrator identities, so the worker
  role's definition and grants live outside the repository and are
  unverified.
- `durable_schedules` rows are all `enabled=false`
  (`010_production_hardening.sql`, `015_data_lifecycle.sql`); enabling them is
  a manual database step with no migration or script.
- `retention_policies` are all `legal_approval='PENDING'`, `enabled=false`
  (`015_data_lifecycle.sql`); a legal review is required before retention or
  account deletion can run in production.
- `development_entitlements` is the live usage ledger but still has a `plan`
  column constrained to `'FREE_DEV'` and a development-sounding name
  (`003_verified_uploads.sql`); this is confusing for operators and support.
- `foundation_metadata` (001) and possibly `deletion_objects` (010) appear
  unused by current code (no reference to `foundation_metadata` in
  `apps/api/src`; `deletion_objects` usage unverified).
- The migration runner applies all pending migrations in one transaction with a
  10 s `statement_timeout` (`scripts/migrate.mjs`). A future migration that
  rewrites or indexes a large table may time out in production; there is no
  documented procedure for long-running or concurrent index migrations.
- Staging is the only database with backups (`infrastructure/backup/README.md`,
  status "prepared and locally tested; ... must be completed before calling
  scheduling active"). There is no production backup or point-in-time recovery
  plan in the repository.
- `saved_thumbnails` stores JPEG bytes inside PostgreSQL (up to 40 KiB per
  asset, 32 MiB per account budget in `apps/api/src/restore/thumbnail-policy.ts`);
  database size impact at scale is unmeasured.
