-- Expense suppliers (electricity, fuel pumps, restaurants) post to Tally as Journal vouchers:
-- Dr the supplier's expense ledger, Cr the supplier's own ledger.

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS tally_voucher_type text,
  ADD COLUMN IF NOT EXISTS tally_journal_ledger text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'suppliers_tally_voucher_type_check'
  ) THEN
    ALTER TABLE suppliers
      ADD CONSTRAINT suppliers_tally_voucher_type_check
      CHECK (tally_voucher_type IS NULL OR tally_voucher_type IN ('purchase', 'journal'));
  END IF;
END $$;

COMMENT ON COLUMN suppliers.tally_voucher_type IS
  'purchase | journal. NULL = auto: thermal slips and electricity bills post as Journal.';
COMMENT ON COLUMN suppliers.tally_journal_ledger IS
  'Tally expense ledger debited by Journal vouchers for this supplier (exact Tally spelling).';

-- Suppliers that already sent electricity bills or thermal slips are expense suppliers.
UPDATE suppliers s
SET tally_voucher_type = 'journal'
WHERE s.tally_voucher_type IS NULL
  AND EXISTS (
    SELECT 1 FROM invoices i
    WHERE i.supplier_id = s.id
      AND (
        i.raw_ocr_response->>'document_type' LIKE 'thermal%'
        OR i.raw_ocr_response->>'document_type' = 'electricity_bill'
      )
  );
