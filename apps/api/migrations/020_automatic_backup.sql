-- ACL-006 automatic backup. Additive only; no customer data changes.
-- A named kill switch that pauses automatic queueing on every device without an
-- app update. It starts blocked: staff open it with the audited
-- POST /internal/beta/switch endpoint once the release checks pass.
-- Recovery: set blocked=true again (or delete the row) to stop automatic queueing.
INSERT INTO beta_switches(name,blocked) VALUES('automatic_backup',true) ON CONFLICT(name) DO NOTHING;
