-- Merge one supplier into another, in a single transaction:
--   1. every row that points at the duplicate (any foreign key to suppliers, or any
--      public.*.supplier_id column) is moved to the supplier you keep
--   2. supplier_name text on those rows is renamed to the kept supplier's name
--   3. the duplicate is deleted
--   4. empty fields on the kept supplier (GSTIN, bank, address, ...) are filled from it
--
-- keep / merge accept a supplier id or a name. Names try an exact (case-sensitive)
-- match first, then case-insensitive; leading/trailing spaces are ignored.
-- Without -v apply=1 it only reports what it would do and rolls back.
--
--   psql -h 127.0.0.1 -U dascnc_owner -d dascnc -v keep="AGN ELECTRO COATS" -v merge="AGN ELECTROCOATS Invoice No" -f scripts/mergeSupplier.sql
--   ... -v apply=1 -f scripts/mergeSupplier.sql

\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply 0
\endif

BEGIN;

SELECT set_config('dascnc.keep', :'keep', true),
       set_config('dascnc.merge', :'merge', true);

DO $$
DECLARE
  keep_name  text := current_setting('dascnc.keep');
  merge_name text := current_setting('dascnc.merge');
  keep_row   public.suppliers%ROWTYPE;
  merge_row  public.suppliers%ROWTYPE;
  n          int;
  moved      int;
  dropped    int;
  ref        record;
  r          record;
  col        record;
  loser      jsonb;
  err_detail text;
BEGIN
  -- Resolve both suppliers: by id, else exact name, else case-insensitive name.
  -- List look-alikes (with ids) when that still is not exactly one row.
  FOR r IN SELECT unnest(ARRAY[keep_name, merge_name]) AS want LOOP
    SELECT count(*) INTO n FROM public.suppliers WHERE id::text = lower(trim(r.want));
    IF n = 0 THEN
      SELECT count(*) INTO n FROM public.suppliers WHERE trim(name) = trim(r.want);
    END IF;
    IF n = 0 THEN
      SELECT count(*) INTO n FROM public.suppliers WHERE lower(trim(name)) = lower(trim(r.want));
    END IF;
    IF n <> 1 THEN
      RAISE NOTICE 'Suppliers with a similar name (pass the id instead of the name if names repeat):';
      FOR col IN
        SELECT id, name FROM public.suppliers
        WHERE name ILIKE '%' || split_part(trim(r.want), ' ', 1) || '%'
        ORDER BY name LIMIT 30
      LOOP
        RAISE NOTICE '  %  "%"', col.id, col.name;
      END LOOP;
      RAISE EXCEPTION 'Expected exactly 1 supplier for "%", found %.', r.want, n;
    END IF;
  END LOOP;

  SELECT * INTO keep_row FROM public.suppliers
  WHERE id::text = lower(trim(keep_name))
     OR (trim(name) = trim(keep_name)
         AND NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id::text = lower(trim(keep_name))))
  ORDER BY (id::text = lower(trim(keep_name))) DESC LIMIT 1;
  IF keep_row.id IS NULL THEN
    SELECT * INTO keep_row FROM public.suppliers WHERE lower(trim(name)) = lower(trim(keep_name));
  END IF;
  SELECT * INTO merge_row FROM public.suppliers
  WHERE id::text = lower(trim(merge_name))
     OR (trim(name) = trim(merge_name)
         AND NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id::text = lower(trim(merge_name))))
  ORDER BY (id::text = lower(trim(merge_name))) DESC LIMIT 1;
  IF merge_row.id IS NULL THEN
    SELECT * INTO merge_row FROM public.suppliers WHERE lower(trim(name)) = lower(trim(merge_name));
  END IF;
  IF keep_row.id = merge_row.id THEN
    RAISE EXCEPTION 'Both names point to the same supplier.';
  END IF;
  RAISE NOTICE 'Keep:  "%" (%)', keep_row.name, keep_row.id;
  RAISE NOTICE 'Merge: "%" (%)', merge_row.name, merge_row.id;

  -- 1. Move references
  FOR ref IN
    SELECT DISTINCT tbl, colname FROM (
      SELECT c.conrelid::regclass::text AS tbl, a.attname::text AS colname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f'
        AND c.confrelid = 'public.suppliers'::regclass
        AND array_length(c.conkey, 1) = 1
      UNION
      SELECT format('%I.%I', cl.table_schema, cl.table_name)::regclass::text, cl.column_name::text
      FROM information_schema.columns cl
      JOIN information_schema.tables t
        ON t.table_schema = cl.table_schema AND t.table_name = cl.table_name
      WHERE cl.table_schema = 'public'
        AND cl.column_name = 'supplier_id'
        AND cl.table_name <> 'suppliers'
        AND t.table_type = 'BASE TABLE'
    ) refs
    ORDER BY tbl
  LOOP
    BEGIN
      EXECUTE format('UPDATE %s SET %I = %L WHERE %I = %L',
                     ref.tbl, ref.colname, keep_row.id, ref.colname, merge_row.id);
      GET DIAGNOSTICS moved = ROW_COUNT;
      IF moved > 0 THEN
        RAISE NOTICE 'moved % row(s) in %.%', moved, ref.tbl, ref.colname;
      END IF;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS err_detail = PG_EXCEPTION_DETAIL;
      -- Learned OCR aliases are safe to drop when the kept supplier already has the same one
      IF ref.tbl IN ('supplier_invoice_item_aliases', 'public.supplier_invoice_item_aliases') THEN
        moved := 0;
        dropped := 0;
        FOR r IN EXECUTE format('SELECT ctid FROM %s WHERE %I = %L', ref.tbl, ref.colname, merge_row.id) LOOP
          BEGIN
            EXECUTE format('UPDATE %s SET %I = %L WHERE ctid = %L', ref.tbl, ref.colname, keep_row.id, r.ctid);
            moved := moved + 1;
          EXCEPTION WHEN unique_violation THEN
            EXECUTE format('DELETE FROM %s WHERE ctid = %L', ref.tbl, r.ctid);
            dropped := dropped + 1;
          END;
        END LOOP;
        RAISE NOTICE 'moved % row(s) in %.%, dropped % duplicate alias(es)', moved, ref.tbl, ref.colname, dropped;
      ELSE
        RAISE EXCEPTION 'Both suppliers have rows in % that would clash (%) Nothing was changed; fix or delete one of those rows first.',
          ref.tbl, err_detail;
      END IF;
    END;
  END LOOP;

  -- 2. Rename denormalised supplier_name text on rows now owned by the kept supplier
  FOR ref IN
    SELECT format('%I.%I', a.table_schema, a.table_name)::regclass::text AS tbl
    FROM information_schema.columns a
    JOIN information_schema.columns b
      ON b.table_schema = a.table_schema AND b.table_name = a.table_name AND b.column_name = 'supplier_id'
    JOIN information_schema.tables t
      ON t.table_schema = a.table_schema AND t.table_name = a.table_name
    WHERE a.table_schema = 'public' AND a.column_name = 'supplier_name' AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('UPDATE %s SET supplier_name = %L WHERE supplier_id = %L AND lower(trim(supplier_name)) = lower(trim(%L))',
                   ref.tbl, keep_row.name, keep_row.id, merge_row.name);
    GET DIAGNOSTICS moved = ROW_COUNT;
    IF moved > 0 THEN
      RAISE NOTICE 'renamed supplier_name on % row(s) in %', moved, ref.tbl;
    END IF;
  END LOOP;

  -- 3. Delete the duplicate (after its references moved, so nothing cascades)
  loser := to_jsonb(merge_row);
  DELETE FROM public.suppliers WHERE id = merge_row.id;

  -- 4. Fill empty fields on the kept supplier
  FOR col IN
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'suppliers'
      AND column_name NOT IN ('id', 'name', 'created_at', 'updated_at')
      AND is_generated = 'NEVER'
  LOOP
    IF loser -> col.column_name IS NULL OR loser -> col.column_name = 'null'::jsonb THEN CONTINUE; END IF;
    EXECUTE format(
      'UPDATE public.suppliers SET %1$I = (jsonb_populate_record(NULL::public.suppliers, $1)).%1$I WHERE id = $2 AND %1$I IS NULL',
      col.column_name) USING loser, keep_row.id;
    GET DIAGNOSTICS moved = ROW_COUNT;
    IF moved > 0 THEN
      RAISE NOTICE 'filled suppliers.% from the duplicate', col.column_name;
    END IF;
  END LOOP;

  RAISE NOTICE 'Done: "%" merged into "%".', merge_row.name, keep_row.name;
END
$$;

\if :apply
COMMIT;
\echo 'Merged and committed.'
\else
ROLLBACK;
\echo 'Dry run: nothing was changed. Re-run with -v apply=1 to merge.'
\endif
