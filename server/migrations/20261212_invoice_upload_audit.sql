-- Purchase invoice upload audit: who uploaded the file
-- Apply in Supabase SQL editor (or migration tooling)

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS uploaded_by uuid REFERENCES employees(id);

CREATE INDEX IF NOT EXISTS idx_invoices_uploaded_by
  ON invoices (uploaded_by);
