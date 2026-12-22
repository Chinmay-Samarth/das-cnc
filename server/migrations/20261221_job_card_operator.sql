-- Job card sessions: a daily card is started in My Today with the worker's employee code,
-- and that worker ends it at the lot card kiosk (which mints the lot and clears the session).
ALTER TABLE public.production_cards
  ADD COLUMN IF NOT EXISTS operator_employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS operator_started_at timestamptz;

CREATE INDEX IF NOT EXISTS production_cards_operator_employee_id_idx
  ON public.production_cards (operator_employee_id)
  WHERE operator_employee_id IS NOT NULL;
