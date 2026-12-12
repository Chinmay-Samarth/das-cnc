-- Re-apply app grants after a restore or migration (idempotent).
-- Run as dascnc_owner against the dascnc database:
--   psql -U dascnc_owner -h 127.0.0.1 -d dascnc -f grants.sql

\set ON_ERROR_STOP on

GRANT USAGE ON SCHEMA public TO dascnc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dascnc_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO dascnc_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO dascnc_app;

-- These two had RLS on with no policies; only the Supabase service key bypassed it.
-- The database is never exposed to browsers, so RLS adds nothing here.
DO $$
BEGIN
  IF to_regclass('public.rm_rate_history') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.rm_rate_history DISABLE ROW LEVEL SECURITY';
  END IF;
  IF to_regclass('public.admin_activity_events') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.admin_activity_events DISABLE ROW LEVEL SECURITY';
  END IF;
END
$$;

-- Any other table that came over from Supabase with RLS enabled would block dascnc_app
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', r.relname);
    RAISE NOTICE 'Disabled RLS on %', r.relname;
  END LOOP;
END
$$;

-- Tell PostgREST to pick up new tables/columns/FKs
NOTIFY pgrst, 'reload schema';
