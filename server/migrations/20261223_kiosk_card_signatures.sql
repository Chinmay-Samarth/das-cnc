-- Kiosk first-operation entries are recorded on the daily job card until the day's goal is met;
-- the lot card is only created then. Those earlier entries are signed against the job card.

ALTER TABLE public.lot_card_signatures
  ALTER COLUMN production_lot_id DROP NOT NULL,
  ALTER COLUMN lot_number DROP NOT NULL;

ALTER TABLE public.lot_card_signatures
  DROP CONSTRAINT IF EXISTS lot_card_signatures_target_chk;

ALTER TABLE public.lot_card_signatures
  ADD CONSTRAINT lot_card_signatures_target_chk
  CHECK (production_lot_id IS NOT NULL OR production_card_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_lot_card_signatures_card
  ON public.lot_card_signatures (production_card_id, signed_at)
  WHERE production_lot_id IS NULL;
