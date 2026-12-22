-- Shop floor lot card kiosk:
--   * GX running lot numbers (single-row counter + atomic next_lot_number())
--   * lot_card_signatures: one signed row per kiosk entry, hash-chained per lot

CREATE TABLE IF NOT EXISTS public.lot_number_series (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  prefix text NOT NULL DEFAULT 'GX' CHECK (prefix ~ '^[A-Z]{1,6}$'),
  next_value bigint NOT NULL DEFAULT 11174 CHECK (next_value > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.lot_number_series (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.lot_number_series ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.next_lot_number()
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_prefix text;
  v_value bigint;
BEGIN
  UPDATE public.lot_number_series
     SET next_value = next_value + 1,
         updated_at = now()
   WHERE id = 1
  RETURNING prefix, next_value - 1 INTO v_prefix, v_value;

  IF v_value IS NULL THEN
    RAISE EXCEPTION 'lot_number_series is not initialised';
  END IF;

  RETURN v_prefix || v_value::text;
END;
$$;

REVOKE ALL ON FUNCTION public.next_lot_number() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_lot_number() TO service_role;

CREATE TABLE IF NOT EXISTS public.lot_card_signatures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  production_lot_id uuid NOT NULL REFERENCES public.production_lots (id) ON DELETE CASCADE,
  lot_number text NOT NULL,
  entry_kind text NOT NULL CHECK (entry_kind IN ('first_op', 'operation')),
  activity_flow_node_id uuid REFERENCES public.activity_flow_nodes (id) ON DELETE SET NULL,
  operation_label text,
  work_center_id uuid REFERENCES public.work_centers (id) ON DELETE SET NULL,
  employee_id uuid NOT NULL REFERENCES public.employees (id),
  kiosk_manager_id uuid REFERENCES public.employees (id),
  attendance_record_id uuid REFERENCES public.attendance_records (id) ON DELETE SET NULL,
  production_card_id uuid REFERENCES public.production_cards (id) ON DELETE SET NULL,
  production_op_card_id uuid REFERENCES public.production_op_cards (id) ON DELETE SET NULL,
  good_qty numeric NOT NULL CHECK (good_qty >= 0),
  scrap_qty numeric NOT NULL DEFAULT 0 CHECK (scrap_qty >= 0),
  signed_at timestamptz NOT NULL DEFAULT now(),
  prev_hash text,
  entry_hash text NOT NULL,
  voided_by uuid REFERENCES public.employees (id),
  voided_at timestamptz,
  void_reason text
);

CREATE INDEX IF NOT EXISTS idx_lot_card_signatures_lot
  ON public.lot_card_signatures (production_lot_id, signed_at);

CREATE INDEX IF NOT EXISTS idx_lot_card_signatures_wc_signed
  ON public.lot_card_signatures (work_center_id, signed_at DESC);

CREATE INDEX IF NOT EXISTS idx_lot_card_signatures_employee
  ON public.lot_card_signatures (employee_id, signed_at DESC);

ALTER TABLE public.lot_card_signatures ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
