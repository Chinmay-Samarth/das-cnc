-- DasCNC database roles (least privilege).
-- Run as the postgres superuser BEFORE restoring data:
--   psql -U postgres -h 127.0.0.1 -v owner_pw="'...'" -v auth_pw="'...'" -f roles.sql
--
-- dascnc_owner   login     owns database + public schema, runs migrations/restore
-- authenticator  login     PostgREST connects as this; can only SET ROLE to dascnc_app
-- dascnc_app     nologin   CRUD on public tables; what the Node API actually runs as

\set ON_ERROR_STOP on

SET password_encryption = 'scram-sha-256';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dascnc_owner') THEN
    CREATE ROLE dascnc_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dascnc_app') THEN
    CREATE ROLE dascnc_app NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION;
  END IF;
END
$$;

ALTER ROLE dascnc_owner PASSWORD :owner_pw;
ALTER ROLE authenticator PASSWORD :auth_pw;

GRANT dascnc_app TO authenticator;

-- Database
SELECT 'CREATE DATABASE dascnc OWNER dascnc_owner ENCODING ''UTF8'' TEMPLATE template0'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'dascnc')
\gexec

REVOKE ALL ON DATABASE dascnc FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE dascnc TO dascnc_owner;
GRANT CONNECT ON DATABASE dascnc TO authenticator;

\connect dascnc
\ir db-setup.sql
