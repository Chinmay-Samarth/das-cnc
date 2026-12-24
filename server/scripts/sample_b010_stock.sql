-- Sample stock for component B010 (every row tagged SAMPLE-B010). Safe to re-run: it clears the old sample first.
-- A lot's quantity sits on the last operation where it was logged.
-- Expected Stock tab:
--   Raw material 25 kgs | Step 1 Machining 90 | Step 2 Intermediate Inspection 60 | Step 4 Cleaning 40
--   | Step 10 Visual Inspection 50 | Step 11 Final Inspection 30 (partly logged) | Finished goods 150
--   Step 2 carries a red "40 overdue · 1d 6h late" badge (lot F, logged at Machining 54h ago, 1 lead day).
-- To remove the sample, run only the CLEANUP block. The LEAD DAYS block only fills steps that have none.

BEGIN;

-- ── CLEANUP ──────────────────────────────────────────────────────────────────
DELETE FROM production_op_cards WHERE op_card_number LIKE 'SAMPLE-B010-%';
DELETE FROM production_lot_op_completions
  WHERE production_lot_id IN (SELECT id FROM production_lots WHERE lot_number LIKE 'SAMPLE-B010-%');
DELETE FROM production_lots WHERE lot_number LIKE 'SAMPLE-B010-%';
DELETE FROM inventory_ledger WHERE note LIKE 'SAMPLE-B010%';
DELETE FROM inventory_stock WHERE lot_number LIKE 'SAMPLE-B010-%';
DELETE FROM production_cards WHERE card_number = 'SAMPLE-B010-01';
UPDATE inventory_stock s SET current_stock = COALESCE((
    SELECT SUM(change_qty) FROM inventory_ledger l
    WHERE l.item_category = 'raw_material' AND l.master_record_id = s.master_record_id AND l.lot_number IS NULL
  ), 0)
  WHERE s.item_category = 'raw_material' AND s.master_record_id = 'd7746665-2bc7-42f6-9504-a4e30c019826'
    AND s.lot_number IS NULL;
-- ── END CLEANUP ──────────────────────────────────────────────────────────────

-- ── LEAD DAYS: 1 day on every operation after Machining (step 1) that has none ──
UPDATE activity_flow_nodes SET lead_time_days = 1
WHERE flow_version_id = '7c102e1a-148e-4de7-bf2d-07e19f512e5d'
  AND activity_type IN ('machining', 'assembly', 'inspection', 'inward_inspection', 'packing', 'outsource')
  AND id <> 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e'
  AND lead_time_days IS NULL;

INSERT INTO production_cards (
  card_number, master_record_id, work_date, target_quantity, overdue_quantity,
  total_good_produced, total_scrap_produced, backflushed_good_qty, status,
  work_center_id, activity_flow_version_id, current_activity_flow_node_id, started_at
) VALUES (
  'SAMPLE-B010-01', '84651a18-1bfa-4860-8e73-875d92300920', CURRENT_DATE, 600, 0,
  380, 10, 380, 'RUNNING',
  'e31e14ef-d92a-44e0-8b08-4314facd642b', '7c102e1a-148e-4de7-bf2d-07e19f512e5d',
  'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', now()
);

INSERT INTO production_lots (
  lot_number, master_record_id, production_card_id, activity_flow_node_id,
  current_activity_flow_node_id, quantity, status, assignment_status
)
SELECT v.lot_number, '84651a18-1bfa-4860-8e73-875d92300920', c.id,
       'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', v.node_id::uuid, v.qty, v.status, 'unassigned'
FROM production_cards c, (VALUES
  -- logged at Machining, parked at Intermediate Inspection
  ('SAMPLE-B010-E', '78541d50-ecca-41a3-8b6d-1bc45414539d', 50,  'staged'),
  -- logged at Machining 54h ago, still not logged at Intermediate Inspection (overdue)
  ('SAMPLE-B010-F', '78541d50-ecca-41a3-8b6d-1bc45414539d', 40,  'staged'),
  -- logged up to Intermediate Inspection, parked at Reaming
  ('SAMPLE-B010-A', '2ecdde69-8dc4-4284-885f-490b888b34fc', 60,  'staged'),
  -- logged up to Cleaning, out at the Blackening supplier
  ('SAMPLE-B010-B', '476abff1-6052-4e5f-8337-8c3a4d87d69f', 40,  'at_supplier'),
  -- logged up to Visual Inspection, 30 of 80 logged so far at Final Inspection
  ('SAMPLE-B010-C', '05e7ca68-2216-436a-8f97-7a3da83f2726', 80,  'in_process'),
  -- all operations done
  ('SAMPLE-B010-D', '86f4f6fe-0702-48af-a335-cb183b5f3259', 150, 'ready_for_dispatch')
) AS v(lot_number, node_id, qty, status)
WHERE c.card_number = 'SAMPLE-B010-01';

INSERT INTO production_lot_op_completions (production_lot_id, activity_flow_node_id, good_qty, scrap_qty, completed_at)
SELECT l.id, v.node_id::uuid, l.quantity, 0, now() - (v.mins_ago || ' minutes')::interval
FROM production_lots l
JOIN (VALUES
  ('SAMPLE-B010-E', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 10),
  ('SAMPLE-B010-F', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 3240),
  ('SAMPLE-B010-A', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 60),
  ('SAMPLE-B010-A', '78541d50-ecca-41a3-8b6d-1bc45414539d', 30),
  ('SAMPLE-B010-B', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 120),
  ('SAMPLE-B010-B', '2ecdde69-8dc4-4284-885f-490b888b34fc', 90),
  ('SAMPLE-B010-B', 'cb68d1ae-9be0-44f2-8611-248d30f5ef56', 70),
  ('SAMPLE-B010-C', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 300),
  ('SAMPLE-B010-C', '29e9d170-3a61-49a5-b6c3-dcabb1e4dcf9', 40),
  ('SAMPLE-B010-D', 'badfa4e2-7437-42e9-85a1-3dcfa310ad9e', 600),
  ('SAMPLE-B010-D', '88079f41-eea4-4cef-9ea1-bebb7a7a368d', 100),
  ('SAMPLE-B010-D', '11c74e4e-0cc2-4cea-aa88-673d64b938c3', 80)
) AS v(lot_number, node_id, mins_ago) ON v.lot_number = l.lot_number;

INSERT INTO production_op_cards (
  op_card_number, parent_production_card_id, production_lot_id, activity_flow_node_id,
  target_quantity, good_qty, scrap_qty, status
)
SELECT 'SAMPLE-B010-OP1', l.production_card_id, l.id, '05e7ca68-2216-436a-8f97-7a3da83f2726', 80, 30, 0, 'RUNNING'
FROM production_lots l WHERE l.lot_number = 'SAMPLE-B010-C';

INSERT INTO inventory_ledger (item_category, master_record_id, lot_number, change_qty, reason, reference_id, note)
SELECT 'raw_material', 'd7746665-2bc7-42f6-9504-a4e30c019826', NULL, -0.38, 'backflush', c.id, 'SAMPLE-B010 backflush'
FROM production_cards c WHERE c.card_number = 'SAMPLE-B010-01';

INSERT INTO inventory_ledger (item_category, master_record_id, lot_number, change_qty, reason, note) VALUES
  ('raw_material', 'd7746665-2bc7-42f6-9504-a4e30c019826', NULL, 25.38, 'adjustment', 'SAMPLE-B010 opening RM'),
  ('component', '84651a18-1bfa-4860-8e73-875d92300920', 'SAMPLE-B010-D', 150, 'production_fg_receive', 'SAMPLE-B010 ready for dispatch');

INSERT INTO inventory_stock (item_category, master_record_id, lot_number, current_stock, unit)
VALUES ('component', '84651a18-1bfa-4860-8e73-875d92300920', 'SAMPLE-B010-D', 150, 'nos');

UPDATE inventory_stock SET current_stock = current_stock + 25
WHERE item_category = 'raw_material' AND master_record_id = 'd7746665-2bc7-42f6-9504-a4e30c019826'
  AND lot_number IS NULL;

INSERT INTO inventory_stock (item_category, master_record_id, lot_number, current_stock, unit)
SELECT 'raw_material', 'd7746665-2bc7-42f6-9504-a4e30c019826', NULL, 25, 'kgs'
WHERE NOT EXISTS (
  SELECT 1 FROM inventory_stock WHERE item_category = 'raw_material'
    AND master_record_id = 'd7746665-2bc7-42f6-9504-a4e30c019826' AND lot_number IS NULL
);

COMMIT;
