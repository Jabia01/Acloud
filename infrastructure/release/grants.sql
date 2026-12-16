-- Apply after every migration run, as the database owner (Supabase: postgres in the
-- SQL editor), with search_path=backup_beta. Safe to re-run.
-- Roles that do not exist in a given environment are skipped: staging has no
-- operator/auditreader roles, and production (production-database.sql) creates
-- migrator, runtime, worker and backup only.

DO $$
DECLARE r text;
BEGIN
 -- API runtime and background worker run the same application code.
 FOREACH r IN ARRAY ARRAY['backup_beta_runtime','backup_beta_worker'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT USAGE ON SCHEMA backup_beta TO %I',r);
   EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA backup_beta TO %I',r);
   EXECUTE format('REVOKE INSERT,UPDATE,DELETE ON backup_beta.schema_migrations,backup_beta.beta_environment,backup_beta.beta_acceptance FROM %I',r);
   EXECUTE format('REVOKE UPDATE,DELETE ON backup_beta.security_audit,backup_beta.internal_admin_audit,backup_beta.beta_admission_audit,backup_beta.auth_audit_events,backup_beta.upload_audit_events,backup_beta.billing_audit,backup_beta.local_cleanup_audit FROM %I',r);
  END IF;
 END LOOP;
 -- Read-only database backup login (infrastructure/backup): SELECT only.
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_backup') THEN
  GRANT USAGE ON SCHEMA backup_beta TO backup_beta_backup;
  GRANT SELECT ON ALL TABLES IN SCHEMA backup_beta TO backup_beta_backup;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_operator') THEN
  GRANT SELECT ON ALL TABLES IN SCHEMA backup_beta TO backup_beta_operator;
  GRANT INSERT,UPDATE ON backup_beta.beta_environment,backup_beta.beta_acceptance,backup_beta.staff_credentials,backup_beta.internal_admin_sessions TO backup_beta_operator;
  GRANT INSERT ON backup_beta.security_audit TO backup_beta_operator;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_auditreader') THEN
  GRANT SELECT ON backup_beta.security_audit,backup_beta.internal_admin_audit,backup_beta.beta_admission_audit TO backup_beta_auditreader;
 END IF;
END $$;
-- Reapply reviewed grants after additive migrations; do not grant ownership/BYPASSRLS
-- or blanket operator UPDATE on user/assets/object state. External IAM review required.
-- Derivative image bytes are customer data, not staff-console metadata.
DO $$ BEGIN
 IF to_regclass('backup_beta.saved_thumbnails') IS NOT NULL THEN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_operator') THEN REVOKE ALL ON backup_beta.saved_thumbnails FROM backup_beta_operator; END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_auditreader') THEN REVOKE ALL ON backup_beta.saved_thumbnails FROM backup_beta_auditreader; END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_runtime') THEN REVOKE UPDATE ON backup_beta.saved_thumbnails FROM backup_beta_runtime; END IF;
  -- Worker keeps exactly what migration 016 gives it: delete plus owner columns.
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='backup_beta_worker') THEN
   REVOKE ALL ON backup_beta.saved_thumbnails FROM backup_beta_worker;
   GRANT DELETE ON backup_beta.saved_thumbnails TO backup_beta_worker;
   GRANT SELECT(asset_id,user_id) ON backup_beta.saved_thumbnails TO backup_beta_worker;
  END IF;
 END IF;
END $$;
-- ACL-005 (migration 019): launch evidence is append-only for runtime and worker.
DO $$
DECLARE r text;
BEGIN
 IF to_regclass('backup_beta.billing_customer_releases') IS NOT NULL THEN
  FOREACH r IN ARRAY ARRAY['backup_beta_runtime','backup_beta_worker'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
    EXECUTE format('REVOKE UPDATE,DELETE ON backup_beta.billing_customer_releases FROM %I',r);
    EXECUTE format('REVOKE UPDATE ON backup_beta.notice_acceptances FROM %I',r);
   END IF;
  END LOOP;
 END IF;
END $$;
