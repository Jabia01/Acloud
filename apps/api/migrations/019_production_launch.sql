-- ACL-005 production launch admission. Additive only; no customer data changes.
-- Evidence scope keeps private-beta acceptance from satisfying production gates.
ALTER TABLE beta_environment ADD COLUMN scope text NOT NULL DEFAULT 'BETA' CHECK(scope IN('BETA','LAUNCH'));
-- One row per accepted notice version. Append-only evidence of what a customer agreed to.
CREATE TABLE notice_acceptances(
 user_id uuid NOT NULL REFERENCES users(id),
 notice_version date NOT NULL,
 accepted_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,notice_version)
);
CREATE FUNCTION append_only_launch_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Launch evidence is append-only'; END $$;
CREATE TRIGGER notice_acceptance_immutable BEFORE UPDATE ON notice_acceptances FOR EACH ROW EXECUTE FUNCTION append_only_launch_row();
-- A deleted account's Paystack customer can be re-linked to a new account with the
-- same email. The previous link is kept here as billing evidence.
CREATE TABLE billing_customer_releases(
 id uuid PRIMARY KEY,
 provider text NOT NULL DEFAULT 'PAYSTACK' CHECK(provider='PAYSTACK'),
 provider_customer_id text NOT NULL,
 previous_user_id uuid NOT NULL REFERENCES users(id),
 new_user_id uuid NOT NULL REFERENCES users(id),
 released_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_customer_releases_customer ON billing_customer_releases(provider_customer_id);
CREATE TRIGGER billing_customer_release_immutable BEFORE UPDATE OR DELETE ON billing_customer_releases FOR EACH ROW EXECUTE FUNCTION append_only_launch_row();
