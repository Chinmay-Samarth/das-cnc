-- Per-database setup (schemas, extensions, default privileges).
-- Run as postgres while connected to the target database. roles.sql includes it for
-- "dascnc"; restoreLocal.ps1 runs it for a rehearsal database.

\set ON_ERROR_STOP on

-- Supabase installs uuid-ossp / pgcrypto into an "extensions" schema and the dumped
-- column defaults call extensions.uuid_generate_v4(), so mirror that layout.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO dascnc_owner, dascnc_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO dascnc_owner, dascnc_app;

SELECT format('ALTER DATABASE %I SET search_path = public, extensions', current_database())
\gexec

ALTER SCHEMA public OWNER TO dascnc_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO dascnc_app;

-- Future objects created by the owner (restore + migrations) are usable by the app
ALTER DEFAULT PRIVILEGES FOR ROLE dascnc_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dascnc_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dascnc_owner IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO dascnc_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dascnc_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO dascnc_app;
