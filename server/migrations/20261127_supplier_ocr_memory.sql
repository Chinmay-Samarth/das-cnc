-- Supplier OCR identity memory (learned from confirmed invoice reviews)

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS ocr_memory jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN suppliers.ocr_memory IS
  'Stable OCR memory for repeat invoices: name/GSTIN/bank/tax shape/document_type plus layout.columns (0-1 x-ratios) and invoice number_label_pattern. Never stores invoice amounts.';
