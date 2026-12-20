-- ACL-007 step 1: archive copies. Additive only; no customer data changes.
-- Records one cold-archive copy per protected asset. Step 1 never removes the
-- hot (B2) object: hot_removed_at stays NULL until the archive-plans step, which
-- will be its own reviewed migration.
-- Recovery: block the archive_copy switch (or disable the archive_sweep schedule)
-- to stop new copies. Rows only describe objects in the archive bucket; dropping
-- the table would orphan those objects, so remove it only after an inventory and
-- an audited purge of the archive bucket.
CREATE TABLE archive_copies(
 id uuid PRIMARY KEY,
 asset_id uuid NOT NULL UNIQUE,
 user_id uuid NOT NULL REFERENCES users(id),
 provider text NOT NULL CHECK(provider IN('ovh_cold_archive','aws_deep_archive','minio')),
 binding char(64) NOT NULL CHECK(binding ~ '^[a-f0-9]{64}$'),
 object_key text NOT NULL UNIQUE CHECK(object_key ~ '^archive/[a-f0-9]{8}/[0-9a-f-]{36}$'),
 source_version_id text,
 size_bytes bigint NOT NULL CHECK(size_bytes>=0),
 sha256 char(64) NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 state text NOT NULL DEFAULT 'COPYING' CHECK(state IN('COPYING','VERIFIED','FAILED','DELETED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 lease_id uuid,
 lease_until timestamptz,
 last_error_code text,
 verified_at timestamptz,
 hot_removed_at timestamptz,
 deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(asset_id,user_id) REFERENCES assets(id,user_id),
 CHECK(state<>'VERIFIED' OR verified_at IS NOT NULL),
 CHECK(state<>'DELETED' OR deleted_at IS NOT NULL),
 CHECK(hot_removed_at IS NULL OR (state='VERIFIED' AND verified_at IS NOT NULL))
);
CREATE INDEX archive_copies_user_state ON archive_copies(user_id,state);
-- Kill switches. All start blocked; staff open them with the audited switch form.
-- archive_copy: copying protected files to the archive (this step).
-- archive_tiering / archive_restores: reserved for later ACL-007 steps.
INSERT INTO beta_switches(name,blocked) VALUES('archive_copy',true),('archive_tiering',true),('archive_restores',true) ON CONFLICT(name) DO NOTHING;
-- Finds protected files without an archive copy. Disabled by default.
INSERT INTO durable_schedules(name,kind,interval_seconds) VALUES('archive_sweep','ARCHIVE_SWEEP',300) ON CONFLICT(name) DO NOTHING;
