-- Min / max stock per Operation step; P1 alert when the step's stock leaves the range.
ALTER TABLE activity_flow_nodes
  ADD COLUMN IF NOT EXISTS min_stock_qty numeric,
  ADD COLUMN IF NOT EXISTS max_stock_qty numeric;

ALTER TABLE activity_flow_nodes DROP CONSTRAINT IF EXISTS activity_flow_nodes_stock_range_check;
ALTER TABLE activity_flow_nodes ADD CONSTRAINT activity_flow_nodes_stock_range_check CHECK (
  (min_stock_qty IS NULL OR min_stock_qty >= 0)
  AND (max_stock_qty IS NULL OR max_stock_qty >= 0)
  AND (min_stock_qty IS NULL OR max_stock_qty IS NULL OR min_stock_qty <= max_stock_qty)
);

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
  'operation_stock_range',
  'outsource_lead_delay',
  'horizon_wave_renewed',
  'horizon_wave_stuck',
  'dispatch_shortfall_pending'
]::text[]));
