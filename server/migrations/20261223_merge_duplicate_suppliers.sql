-- Merge duplicate supplier rows created by OCR:
--   "BESCOM GSTNN0:..."          -> "Bangalore Electricity Supply Company Limited"
--   "LIBRA PETRO SERVICES PVI"   -> "LIBRA PETRO SERVICES"
-- References move to the kept row; GSTIN / state / address are copied when the kept row lacks them.

CREATE OR REPLACE FUNCTION pg_temp.merge_supplier(keep_id uuid, loser_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  ref record;
  loser suppliers%ROWTYPE;
BEGIN
  IF keep_id IS NULL OR loser_id IS NULL OR keep_id = loser_id THEN
    RETURN;
  END IF;

  SELECT * INTO loser FROM suppliers WHERE id = loser_id;

  FOR ref IN
    SELECT unnest(ARRAY[
      'invoices', 'girns', 'purchase_orders', 'supplier_invoice_item_aliases',
      'rm_rate_history', 'outsource_shipments', 'outsource_batches', 'activity_flow_nodes'
    ]) AS tbl
  LOOP
    IF to_regclass('public.' || ref.tbl) IS NULL THEN
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format('UPDATE public.%I SET supplier_id = $1 WHERE supplier_id = $2', ref.tbl)
        USING keep_id, loser_id;
    EXCEPTION WHEN unique_violation THEN
      EXECUTE format('DELETE FROM public.%I WHERE supplier_id = $1', ref.tbl) USING loser_id;
    END;
  END LOOP;

  DELETE FROM suppliers WHERE id = loser_id;

  UPDATE suppliers
  SET "GSTIN" = COALESCE("GSTIN", loser."GSTIN"),
      state = COALESCE(state, loser.state),
      billing_address = CASE
        WHEN loser."GSTIN" IS NOT NULL AND "GSTIN" IS NULL THEN COALESCE(loser.billing_address, billing_address)
        ELSE COALESCE(billing_address, loser.billing_address)
      END,
      updated_at = now()
  WHERE id = keep_id;
END;
$$;

SELECT pg_temp.merge_supplier(
  (SELECT id FROM suppliers WHERE name = 'Bangalore Electricity Supply Company Limited' ORDER BY created_at LIMIT 1),
  (SELECT id FROM suppliers WHERE name ILIKE 'BESCOM%' ORDER BY created_at LIMIT 1)
);

SELECT pg_temp.merge_supplier(
  (SELECT id FROM suppliers WHERE name = 'LIBRA PETRO SERVICES' ORDER BY created_at LIMIT 1),
  (SELECT id FROM suppliers WHERE name = 'LIBRA PETRO SERVICES PVI' ORDER BY created_at LIMIT 1)
);
