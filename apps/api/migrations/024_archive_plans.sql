-- ACL-007 step 3: archive plans. Additive; no customer file is changed by this migration.
-- Adds the Archive plan rows (inactive), the storage tier of each file, the record of
-- each person's consent to cold storage, and the disabled tiering schedule.
-- Removing a hot (B2) original is allowed only for accounts on an archive plan that
-- accepted the cold-storage notice (or free accounts 14+ days after the 90-day notice, behind
-- their own switch), only 7 or more days after a verified archive copy,
-- only while the archive_tiering switch is open, and every removal is audited.
-- Recovery: block archive_tiering (stops removal and rehydration at once) or disable
-- the archive_tiering_sweep schedule. Files whose hot copy was removed stay in the
-- archive and can be restored or rehydrated; do not drop these columns while any
-- asset has original_removed_at set.
ALTER TABLE billing_plans ADD COLUMN storage_tier text NOT NULL DEFAULT 'REGULAR' CHECK(storage_tier IN('REGULAR','ARCHIVE'));
-- Inactive until the owner adds Paystack plans and price rows and turns them on.
INSERT INTO billing_plans(id,code,display_name,quota_bytes,active,storage_tier,restore_allowance_bytes) VALUES
('70000000-0000-4000-8000-000000000009','ARCHIVE_128','Archive 128 GB',128000000000,false,'ARCHIVE',2000000000),
('70000000-0000-4000-8000-00000000000a','ARCHIVE_256','Archive 256 GB',256000000000,false,'ARCHIVE',2000000000),
('70000000-0000-4000-8000-00000000000b','ARCHIVE_512','Archive 512 GB',512000000000,false,'ARCHIVE',2000000000),
('70000000-0000-4000-8000-00000000000c','ARCHIVE_1TB','Archive 1 TB',1000000000000,false,'ARCHIVE',3000000000),
('70000000-0000-4000-8000-00000000000d','ARCHIVE_2TB','Archive 2 TB',2000000000000,false,'ARCHIVE',5000000000),
('70000000-0000-4000-8000-00000000000e','ARCHIVE_5TB','Archive 5 TB',5000000000000,false,'ARCHIVE',10000000000)
ON CONFLICT(code) DO NOTHING;
-- Regular 2 TB is no longer sold. Existing subscribers keep it; nothing else changes.
UPDATE billing_plans SET active=false WHERE code='STANDARD_2TB';
-- Where the original lives. HOT: the verified B2 version is present. ARCHIVED: only the
-- verified archive copy holds it. RESTORING: being written back to B2 (Archive -> Regular).
-- original_removed_at: the decision to remove the B2 version (audited); original_purged_at:
-- the removal was confirmed against the bucket. hot_version_id: the B2 version written
-- back by rehydration. storage_version_id never changes, so saved-version ids stay stable.
ALTER TABLE assets ADD COLUMN storage_tier text NOT NULL DEFAULT 'HOT' CHECK(storage_tier IN('HOT','ARCHIVED','RESTORING'));
ALTER TABLE assets ADD COLUMN original_removed_at timestamptz;
ALTER TABLE assets ADD COLUMN original_purged_at timestamptz;
ALTER TABLE assets ADD COLUMN hot_version_id text;
ALTER TABLE assets ADD COLUMN tier_attempts integer NOT NULL DEFAULT 0 CHECK(tier_attempts>=0);
ALTER TABLE assets ADD CONSTRAINT assets_tier_consistent CHECK(
 (original_removed_at IS NULL AND original_purged_at IS NULL AND hot_version_id IS NULL AND storage_tier='HOT')
 OR (original_removed_at IS NOT NULL AND status='PROTECTED' AND (original_purged_at IS NULL OR original_purged_at>=original_removed_at)
     AND (storage_tier='HOT')=(hot_version_id IS NOT NULL AND hot_version_id<>'null')));
CREATE INDEX assets_tier_pending ON assets(user_id,storage_tier) WHERE original_removed_at IS NOT NULL;
-- Consent to cold storage, given when choosing an archive plan. Required before any
-- hot copy of that account is removed (AGENTS.md rule 20).
CREATE TABLE archive_tier_consents(
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users(id),
 plan_code text NOT NULL REFERENCES billing_plans(code),
 notice_version text NOT NULL CHECK(notice_version ~ '^[a-z0-9-]{1,40}$'),
 correlation_id uuid NOT NULL,
 accepted_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(user_id,correlation_id)
);
CREATE INDEX archive_tier_consents_user ON archive_tier_consents(user_id,accepted_at DESC);
-- Step 3b: free accounts. Files older than 90 days move to the archive, but only after
-- this notice was sent and its 14 days have passed. One notice per account.
CREATE TABLE free_archive_notices(
 user_id uuid PRIMARY KEY REFERENCES users(id),
 email_id uuid REFERENCES durable_email(id),
 notified_at timestamptz NOT NULL DEFAULT now(),
 moves_from timestamptz NOT NULL,
 CHECK(moves_from>=notified_at+interval '14 days')
);
-- archive_free_tiering: the free-account move. Starts blocked; archive_tiering must be open too.
INSERT INTO beta_switches(name,blocked) VALUES('archive_free_tiering',true) ON CONFLICT(name) DO NOTHING;
-- Queues hot-copy removal for archive-plan accounts and rehydration for accounts back on
-- a Regular plan. Disabled by default; archive_tiering (added blocked in 021) also gates it.
INSERT INTO durable_schedules(name,kind,interval_seconds) VALUES('archive_tiering_sweep','ARCHIVE_TIERING_SWEEP',900) ON CONFLICT(name) DO NOTHING;
