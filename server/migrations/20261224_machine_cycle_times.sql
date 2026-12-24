-- Lot kiosk output measurement:
--   * machine_component_cycle_times: seconds to make one piece of a component on a machine
--   * lot_card_signatures: goal / efficiency captured at signing (frozen, later rate edits don't rewrite history)
--   * kiosk_settings: mood thresholds + punch-out grace

CREATE TABLE IF NOT EXISTS public.machine_component_cycle_times (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_record_id uuid NOT NULL REFERENCES public.master_records (id) ON DELETE CASCADE,
  component_record_id uuid NOT NULL REFERENCES public.master_records (id) ON DELETE CASCADE,
  cycle_time_seconds numeric NOT NULL CHECK (cycle_time_seconds > 0),
  sequence integer NOT NULL DEFAULT 0,
  updated_by uuid REFERENCES public.employees (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (machine_record_id, component_record_id)
);

CREATE INDEX IF NOT EXISTS idx_mcct_component
  ON public.machine_component_cycle_times (component_record_id);

ALTER TABLE public.machine_component_cycle_times ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.lot_card_signatures
  ADD COLUMN IF NOT EXISTS machine_record_id uuid REFERENCES public.master_records (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS component_record_id uuid REFERENCES public.master_records (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cycle_time_seconds numeric,
  ADD COLUMN IF NOT EXISTS window_start timestamptz,
  ADD COLUMN IF NOT EXISTS window_end timestamptz,
  ADD COLUMN IF NOT EXISTS worked_seconds integer,
  ADD COLUMN IF NOT EXISTS goal_qty integer,
  ADD COLUMN IF NOT EXISTS efficiency_pct numeric;

CREATE INDEX IF NOT EXISTS idx_lot_card_signatures_machine_signed
  ON public.lot_card_signatures (machine_record_id, signed_at DESC);

CREATE TABLE IF NOT EXISTS public.kiosk_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  good_min_pct numeric NOT NULL DEFAULT 80 CHECK (good_min_pct > 0 AND good_min_pct <= 200),
  ok_min_pct numeric NOT NULL DEFAULT 50 CHECK (ok_min_pct >= 0),
  punch_out_grace_minutes integer NOT NULL DEFAULT 30 CHECK (punch_out_grace_minutes BETWEEN 0 AND 720),
  open_break_cap_minutes integer NOT NULL DEFAULT 60 CHECK (open_break_cap_minutes BETWEEN 0 AND 480),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ok_min_pct < good_min_pct)
);

INSERT INTO public.kiosk_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.kiosk_settings ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
