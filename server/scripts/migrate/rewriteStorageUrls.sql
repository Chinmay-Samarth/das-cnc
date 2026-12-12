-- Point stored file links at the local server instead of Supabase Storage.
--
--   https://nkfndshjskazetbigluy.supabase.co/storage/v1/object/public/<bucket>/<path>
--   becomes  /api/media/file/<bucket>/<path>
--
-- Scans every text / varchar / json / jsonb / text[] column in public, so links in
-- employees, suppliers, record_values (file_url and file_urls), GIRN documents,
-- invoices, purchase_orders, sales_invoices, company settings etc. are all covered.
-- Idempotent: rows already rewritten no longer match.
--
--   psql -h 127.0.0.1 -U dascnc_owner -d dascnc -f rewriteStorageUrls.sql
--   (rehearsal: -d dascnc_rehearsal)

\set ON_ERROR_STOP on
\set old_prefix 'https://nkfndshjskazetbigluy.supabase.co/storage/v1/object/public/'
\set new_prefix '/api/media/file/'

BEGIN;

CREATE TEMP TABLE _url_rewrite_log (tbl text, col text, rows_updated bigint) ON COMMIT DROP;

SELECT set_config('dascnc.old_prefix', :'old_prefix', true),
       set_config('dascnc.new_prefix', :'new_prefix', true);

DO $$
DECLARE
  old_prefix text := current_setting('dascnc.old_prefix');
  new_prefix text := current_setting('dascnc.new_prefix');
  r record;
  n bigint;
BEGIN
  FOR r IN
    SELECT c.table_name, c.column_name, c.data_type, c.udt_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb')
           OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
    ORDER BY c.table_name, c.column_name
  LOOP
    EXECUTE format(
      'UPDATE public.%I SET %I = replace(%I::text, $1, $2)::%s WHERE strpos(%I::text, $1) > 0',
      r.table_name, r.column_name, r.column_name,
      CASE
        WHEN r.data_type = 'ARRAY' THEN r.udt_name::regtype::text
        WHEN r.data_type = 'character varying' THEN 'varchar'
        ELSE r.data_type
      END,
      r.column_name
    ) USING old_prefix, new_prefix;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      INSERT INTO _url_rewrite_log VALUES (r.table_name, r.column_name, n);
    END IF;
  END LOOP;
END
$$;

SELECT tbl AS "table", col AS "column", rows_updated FROM _url_rewrite_log ORDER BY 1, 2;

-- Anything still pointing at Supabase Storage (signed/authenticated links, other projects)
DO $$
DECLARE
  r record;
  n bigint;
  leftover bigint := 0;
BEGIN
  FOR r IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb')
           OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE %I::text LIKE %L',
                   r.table_name, r.column_name, '%supabase.co/storage/%')
      INTO n;
    IF n > 0 THEN
      RAISE WARNING 'Still references Supabase Storage: %.% (% rows)', r.table_name, r.column_name, n;
      leftover := leftover + n;
    END IF;
  END LOOP;
  IF leftover = 0 THEN
    RAISE NOTICE 'No Supabase Storage links left.';
  END IF;
END
$$;

COMMIT;
