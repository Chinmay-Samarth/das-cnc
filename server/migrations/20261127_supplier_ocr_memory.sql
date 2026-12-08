-- Supplier OCR identity memory (learned from confirmed invoice reviews)

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS ocr_memory jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN suppliers.ocr_memory IS
  'Stable OCR identity memory for repeat invoices: name/GSTIN/bank/tax shape/document_type. Never stores invoice amounts.';
