-- Shared-folder purchase invoice import metadata
-- Apply in Supabase SQL editor (or migration tooling)

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS import_source text,
  ADD COLUMN IF NOT EXISTS import_filename text,
  ADD COLUMN IF NOT EXISTS import_path text,
  ADD COLUMN IF NOT EXISTS imported_at timestamptz,
  ADD COLUMN IF NOT EXISTS import_error text;

CREATE INDEX IF NOT EXISTS idx_invoices_import_filename
  ON invoices (import_filename)
  WHERE import_filename IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_register_serial
  ON invoices (register_serial)
  WHERE register_serial IS NOT NULL;
