-- TDS percentage on suppliers (used when tds = true; default 1%)

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS tds_percent numeric NOT NULL DEFAULT 1;

COMMENT ON COLUMN suppliers.tds_percent IS
  'TDS rate percent applied to invoice taxable (base) amount when tds is true. Default 1.';

UPDATE suppliers
SET tds_percent = 1
WHERE tds_percent IS NULL OR tds_percent <= 0;
