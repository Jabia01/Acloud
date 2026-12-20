-- ACL-007 step 2: restores from the archive. Additive only; no customer data changes.
-- A restore copies an archived original back into a private staging area of the hot
-- bucket for 7 days. The archive copy is never touched by a restore.
-- Recovery: block the archive_restores switch (or disable the archive_restore_sweep
-- schedule) to stop new restores. Staged copies are customer data: drop these tables
-- only after an audited cleanup of every staged object.
ALTER TABLE billing_plans ADD COLUMN restore_allowance_bytes bigint NOT NULL DEFAULT 0 CHECK(restore_allowance_bytes>=0);
CREATE TABLE restore_requests(
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users(id),
 kind text NOT NULL DEFAULT 'STANDARD' CHECK(kind IN('STANDARD','LOST_PHONE')),
 state text NOT NULL DEFAULT 'QUOTED' CHECK(state IN('QUOTED','PAYMENT_REQUIRED','RESTORING','READY','EXPIRED','CANCELLED','FAILED')),
 item_count integer NOT NULL CHECK(item_count BETWEEN 1 AND 1000),
 total_bytes bigint NOT NULL CHECK(total_bytes>=0),
 allowance_bytes bigint NOT NULL CHECK(allowance_bytes>=0),
 paid_bytes bigint NOT NULL CHECK(paid_bytes>=0),
 amount_minor bigint NOT NULL CHECK(amount_minor>=0),
 currency char(3) NOT NULL DEFAULT 'NGN',
 price_per_gb_minor integer NOT NULL CHECK(price_per_gb_minor>=0),
 quote_expires_at timestamptz NOT NULL,
 confirmed_at timestamptz,
 ready_at timestamptz,
 expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(allowance_bytes+paid_bytes=total_bytes),
 CHECK(state IN('QUOTED','PAYMENT_REQUIRED','CANCELLED') OR confirmed_at IS NOT NULL),
 CHECK(state<>'READY' OR (ready_at IS NOT NULL AND expires_at IS NOT NULL)),
 UNIQUE(id,user_id)
);
CREATE INDEX restore_requests_user_state ON restore_requests(user_id,state,created_at);
CREATE TABLE restore_request_items(
 id uuid PRIMARY KEY,
 request_id uuid NOT NULL,
 user_id uuid NOT NULL,
 asset_id uuid NOT NULL,
 archive_copy_id uuid NOT NULL REFERENCES archive_copies(id),
 size_bytes bigint NOT NULL CHECK(size_bytes>=0),
 sha256 char(64) NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','REQUESTED','READY','FAILED','CLEANED')),
 stage_key text UNIQUE CHECK(stage_key IS NULL OR stage_key ~ '^restores/[a-f0-9]{8}/[0-9a-f-]{36}$'),
 stage_version_id text,
 stage_binding char(64),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 lease_id uuid,
 lease_until timestamptz,
 last_error_code text,
 provider_requested_at timestamptz,
 ready_at timestamptz,
 cleaned_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(request_id,user_id) REFERENCES restore_requests(id,user_id),
 FOREIGN KEY(asset_id,user_id) REFERENCES assets(id,user_id),
 UNIQUE(request_id,asset_id),
 CHECK(state<>'READY' OR (stage_key IS NOT NULL AND stage_version_id IS NOT NULL AND ready_at IS NOT NULL)),
 CHECK(state<>'CLEANED' OR cleaned_at IS NOT NULL)
);
CREATE INDEX restore_items_state ON restore_request_items(state,updated_at);
CREATE INDEX restore_items_user ON restore_request_items(user_id,state);
-- Free allowance used per account per calendar month (UTC).
CREATE TABLE restore_usage(user_id uuid NOT NULL REFERENCES users(id),month date NOT NULL CHECK(extract(day FROM month)=1),bytes bigint NOT NULL DEFAULT 0 CHECK(bytes>=0),PRIMARY KEY(user_id,month));
-- Polls provider restores, stages ready files and removes expired staged copies. Disabled by default.
INSERT INTO durable_schedules(name,kind,interval_seconds) VALUES('archive_restore_sweep','RESTORE_SWEEP',900) ON CONFLICT(name) DO NOTHING;
