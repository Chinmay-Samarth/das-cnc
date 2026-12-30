-- Performance indexes & per-table autovacuum tuning for high-growth DasCNC tables.
-- Safe to re-run (idempotent) and compatible with deploy/postgres/apply-migrations.ps1
-- (no explicit BEGIN/COMMIT, no CONCURRENTLY).

-- 1. High-traffic indexes (verified against server/services/ query patterns)
DO $$
BEGIN
  IF to_regclass('public.biometric_logs') IS NOT NULL THEN
    -- Fast duplicate/lookup checks during biometric ingest (non-unique due to historical duplicates)
    CREATE INDEX IF NOT EXISTS idx_biometric_logs_code_punch
      ON public.biometric_logs (employee_code, punch_id);
    CREATE INDEX IF NOT EXISTS idx_biometric_logs_matched_captured
      ON public.biometric_logs (matched, captured_at DESC);

    ALTER TABLE public.biometric_logs SET (
      autovacuum_vacuum_scale_factor = 0.05,
      autovacuum_analyze_scale_factor = 0.02
    );
  END IF;

  IF to_regclass('public.attendance_records') IS NOT NULL THEN
    -- Fast daily attendance boards, employee history, and payroll range scans
    CREATE INDEX IF NOT EXISTS idx_attendance_records_shift_employee
      ON public.attendance_records (shift_date, employee_id);
    CREATE INDEX IF NOT EXISTS idx_attendance_records_employee_shift_desc
      ON public.attendance_records (employee_id, shift_date DESC);

    ALTER TABLE public.attendance_records SET (
      autovacuum_vacuum_scale_factor = 0.05,
      autovacuum_analyze_scale_factor = 0.02
    );
  END IF;

  IF to_regclass('public.inventory_ledger') IS NOT NULL THEN
    -- Fast last-movement lookups and component ledger history (inventoryQueryEngine.js)
    CREATE INDEX IF NOT EXISTS idx_inventory_ledger_record_cat_created
      ON public.inventory_ledger (master_record_id, item_category, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_inventory_ledger_reference_id
      ON public.inventory_ledger (reference_id)
      WHERE reference_id IS NOT NULL;

    ALTER TABLE public.inventory_ledger SET (
      autovacuum_vacuum_scale_factor = 0.05,
      autovacuum_analyze_scale_factor = 0.02
    );
  END IF;

  IF to_regclass('public.sync_state') IS NOT NULL THEN
    -- Tiny table updated every few minutes; vacuum frequently to prevent tuple bloat
    ALTER TABLE public.sync_state SET (
      autovacuum_vacuum_scale_factor = 0.0,
      autovacuum_vacuum_threshold = 25,
      autovacuum_analyze_scale_factor = 0.0,
      autovacuum_analyze_threshold = 25
    );
  END IF;

  IF to_regclass('public.production_cards') IS NOT NULL THEN
    ALTER TABLE public.production_cards SET (
      autovacuum_vacuum_scale_factor = 0.05,
      autovacuum_analyze_scale_factor = 0.02
    );
  END IF;

  IF to_regclass('public.invoices') IS NOT NULL THEN
    ALTER TABLE public.invoices SET (
      autovacuum_vacuum_scale_factor = 0.05,
      autovacuum_analyze_scale_factor = 0.02
    );
  END IF;
END
$$;
