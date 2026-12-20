-- ACL-007 step 2b: one-off Paystack payments for restores above the free allowance.
-- Additive only. A payment row binds one server-generated reference to one restore
-- request and one exact amount; a restore starts only after server-side verification.
-- Recovery: block the archive_restores switch to stop new checkouts. Rows are payment
-- evidence: keep them (billing_transactions holds the immutable copy).
CREATE TABLE restore_payments(
 id uuid PRIMARY KEY,
 request_id uuid NOT NULL,
 user_id uuid NOT NULL,
 provider_reference text NOT NULL UNIQUE CHECK(provider_reference ~ '^restore-[0-9a-f-]{36}$'),
 amount_minor bigint NOT NULL CHECK(amount_minor>0),
 paid_bytes bigint NOT NULL CHECK(paid_bytes>0),
 currency char(3) NOT NULL DEFAULT 'NGN',
 environment text NOT NULL CHECK(environment IN('TEST','LIVE')),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN('PENDING','PAID','FAILED','ABANDONED','REVIEW')),
 authorization_url text,
 provider_transaction_id text,
 paid_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(request_id,user_id) REFERENCES restore_requests(id,user_id),
 CHECK(status NOT IN('PAID','REVIEW') OR (provider_transaction_id IS NOT NULL AND paid_at IS NOT NULL))
);
-- At most one open checkout per restore request.
CREATE UNIQUE INDEX restore_payments_open ON restore_payments(request_id) WHERE status='PENDING';
CREATE UNIQUE INDEX restore_payments_paid ON restore_payments(request_id) WHERE status='PAID';
CREATE INDEX restore_payments_pending ON restore_payments(status,created_at);
