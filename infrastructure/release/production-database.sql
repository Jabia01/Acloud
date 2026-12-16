-- ACL-005 production database setup. Run ONCE, in the NEW production Supabase
-- project's SQL editor (signed in as the project owner, role postgres), on an
-- empty database, BEFORE the first migration. Never run it on staging.
--
-- Before you press Run, replace each of the four PASTE_NEW_PASSWORD_HERE values with
-- a different, newly generated password (letters and digits only, 32+ characters)
-- and save each one in your password manager. The script refuses placeholders,
-- short or repeated passwords. Afterwards delete this query from the SQL editor's
-- snippet list, and never save or commit the edited copy.
--
-- Logins created (Supabase pooler user names are <role>.<project ref>):
--   backup_beta_migrator  runs migrations only (Railway "migrate" service)
--   backup_beta_runtime   API service
--   backup_beta_worker    worker service
--   backup_beta_backup    read-only login for production-backups.yml
-- After migrations, apply grants.sql in the same SQL editor.

DO $$
DECLARE
 -- Replace only the text between the quotes on these four lines.
 migrator_password text := 'PASTE_NEW_PASSWORD_HERE';
 runtime_password  text := 'PASTE_NEW_PASSWORD_HERE';
 worker_password   text := 'PASTE_NEW_PASSWORD_HERE';
 backup_password   text := 'PASTE_NEW_PASSWORD_HERE';
 r record;
BEGIN
 FOR r IN SELECT * FROM (VALUES ('backup_beta_migrator',migrator_password),('backup_beta_runtime',runtime_password),('backup_beta_worker',worker_password),('backup_beta_backup',backup_password)) v(name,pw) LOOP
  IF r.pw LIKE 'PASTE%' OR length(r.pw)<32 OR r.pw !~ '^[A-Za-z0-9]+$' THEN
   RAISE EXCEPTION 'Set a new 32+ character letters-and-digits password for %', r.name;
  END IF;
 END LOOP;
 IF migrator_password IN (runtime_password,worker_password,backup_password) OR runtime_password IN (worker_password,backup_password) OR worker_password=backup_password THEN
  RAISE EXCEPTION 'Each login needs a different password';
 END IF;
 EXECUTE format('CREATE ROLE backup_beta_migrator LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',migrator_password);
 EXECUTE format('CREATE ROLE backup_beta_runtime LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',runtime_password);
 EXECUTE format('CREATE ROLE backup_beta_worker LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',worker_password);
 EXECUTE format('CREATE ROLE backup_beta_backup LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',backup_password);
END $$;

-- Lets the owner apply grants.sql to tables the migrator creates.
GRANT backup_beta_migrator TO CURRENT_USER;

CREATE SCHEMA backup_beta AUTHORIZATION backup_beta_migrator;
REVOKE ALL ON SCHEMA backup_beta FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA backup_beta TO backup_beta_runtime,backup_beta_worker,backup_beta_backup;

-- Unqualified table names in the app, migrations and triggers resolve here.
ALTER ROLE backup_beta_migrator SET search_path = backup_beta;
ALTER ROLE backup_beta_runtime  SET search_path = backup_beta;
ALTER ROLE backup_beta_worker   SET search_path = backup_beta;
ALTER ROLE backup_beta_backup   SET search_path = backup_beta;
ALTER ROLE backup_beta_backup   SET default_transaction_read_only = on;

-- Check: should list the four logins, none superuser.
SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname LIKE 'backup_beta_%' ORDER BY rolname;
