-- Lot operation job cards: started in My Today with the worker's employee code,
-- ended by that worker at the lot card kiosk. Inspections are kiosk-only and never use these.
ALTER TABLE public.production_op_cards
  ADD COLUMN IF NOT EXISTS operator_employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS operator_started_at timestamptz;

CREATE INDEX IF NOT EXISTS production_op_cards_operator_employee_id_idx
  ON public.production_op_cards (operator_employee_id)
  WHERE operator_employee_id IS NOT NULL;
