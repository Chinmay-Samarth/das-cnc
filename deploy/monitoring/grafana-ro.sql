-- Read-only monitoring user for postgres_exporter and Grafana PostgreSQL datasource.
-- Run as postgres superuser against the dascnc database:
--   psql -h 127.0.0.1 -U postgres -d dascnc -v grafana_pw="'STRONG_PASSWORD'" -f grafana-ro.sql

\set ON_ERROR_STOP on

SET password_encryption = 'scram-sha-256';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    CREATE ROLE grafana_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

ALTER ROLE grafana_ro PASSWORD :grafana_pw;

GRANT CONNECT ON DATABASE dascnc TO grafana_ro;
GRANT pg_monitor TO grafana_ro;
GRANT USAGE ON SCHEMA public, extensions TO grafana_ro;

-- Allow Grafana to display applied migrations from deploy/postgres/apply-migrations.ps1
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    GRANT SELECT ON TABLE public.schema_migrations TO grafana_ro;
  END IF;
END
$$;
