-- Supplier TDS applicability flag

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS tds boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN suppliers.tds IS
  'When true, TDS applies to this supplier.';
