-- Lot card numbers: 2 alphanumeric characters + 3 digits (e.g. AB123, 7K045).
-- The counter runs 001..999; after 999 the prefix advances (0-9 then A-Z on the
-- last character, carrying into the first): GX999 -> GY001, G9999 -> GA001, GZ999 -> H0001.

ALTER TABLE public.lot_number_series DROP CONSTRAINT IF EXISTS lot_number_series_prefix_check;
ALTER TABLE public.lot_number_series DROP CONSTRAINT IF EXISTS lot_number_series_next_value_check;

UPDATE public.lot_number_series
   SET next_value = 1, updated_at = now()
 WHERE id = 1 AND (next_value > 999 OR next_value < 1);

UPDATE public.lot_number_series
   SET prefix = left(prefix || 'A', 2), updated_at = now()
 WHERE id = 1 AND prefix !~ '^[A-Z0-9]{2}$';

ALTER TABLE public.lot_number_series
  ADD CONSTRAINT lot_number_series_prefix_check CHECK (prefix ~ '^[A-Z0-9]{2}$');
ALTER TABLE public.lot_number_series
  ADD CONSTRAINT lot_number_series_next_value_check CHECK (next_value BETWEEN 1 AND 999);

CREATE OR REPLACE FUNCTION public.next_lot_number()
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  chars constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  v_prefix text;
  v_value int;
  v_candidate text;
  i1 int;
  i2 int;
  guard int := 0;
BEGIN
  SELECT prefix, next_value INTO v_prefix, v_value
    FROM public.lot_number_series
   WHERE id = 1
   FOR UPDATE;

  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'lot_number_series is not initialised';
  END IF;

  LOOP
    v_candidate := v_prefix || lpad(v_value::text, 3, '0');

    -- advance the counter for the next call
    IF v_value < 999 THEN
      v_value := v_value + 1;
    ELSE
      i1 := strpos(chars, substr(v_prefix, 1, 1));
      i2 := strpos(chars, substr(v_prefix, 2, 1));
      IF i2 < 36 THEN
        v_prefix := substr(v_prefix, 1, 1) || substr(chars, i2 + 1, 1);
      ELSIF i1 < 36 THEN
        v_prefix := substr(chars, i1 + 1, 1) || '0';
      ELSE
        RAISE EXCEPTION 'Lot card numbers are used up (ZZ999). Set a new series in Company settings.';
      END IF;
      v_value := 1;
    END IF;

    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.production_lots WHERE lot_number = v_candidate
    );

    guard := guard + 1;
    IF guard > 5000 THEN
      RAISE EXCEPTION 'Could not find a free lot card number';
    END IF;
  END LOOP;

  UPDATE public.lot_number_series
     SET prefix = v_prefix, next_value = v_value, updated_at = now()
   WHERE id = 1;

  RETURN v_candidate;
END;
$$;

REVOKE ALL ON FUNCTION public.next_lot_number() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_lot_number() TO service_role;
