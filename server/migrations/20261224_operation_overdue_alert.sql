-- Overdue operation P1 alerts (lead days per activity-flow step).
-- Also lists alert types the server already writes that the old constraint rejected.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;

ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type = ANY (ARRAY[
  'open_punch_out',
  'low_attendance',
  'consecutive_absent',
  'leave_request_pending',
  'insufficient_stock',
  'reorder_purchase_required',
  'predictive_reorder',
  'tool_life_low',
  'girn_pending_inspection',
  'girn_ready_for_approval',
  'girn_approved',
  'invoice_overdue',
  'purchase_invoice_overdue',
  'purchase_invoice_tally_unsynced',
  'sales_invoice_tally_unsynced',
  'rm_rate_increase',
  'op1_schedule_delay',
  'operation_overdue',
  'outsource_lead_delay',
  'horizon_wave_renewed',
  'horizon_wave_stuck',
  'dispatch_shortfall_pending'
]::text[]));
