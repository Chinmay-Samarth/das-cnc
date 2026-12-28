-- Catch up lots made from the lot card kiosk / manual entry:
--   1. post the missing raw material backflush for each lot (one row per lot and raw material)
--   2. rebuild employee efficiency (worker_efficiency_entries) from measured entries
-- Safe to run more than once. Run through catch-up-kiosk-lots.ps1; psql variable :commit
-- decides whether the changes are kept (1) or rolled back after the report (0).

BEGIN;

-- Lots the kiosk / manual entry minted (first operation, no production card)
CREATE TEMP TABLE _kiosk_lots ON COMMIT DROP AS
SELECT s.production_lot_id                              AS lot_id,
       COALESCE(l.lot_number, s.lot_number)             AS lot_number,
       COALESCE(s.component_record_id, l.master_record_id) AS component_id,
       s.good_qty::numeric                              AS good,
       s.signed_at
FROM lot_card_signatures s
JOIN production_lots l ON l.id = s.production_lot_id
WHERE s.entry_kind = 'first_op'
  AND s.production_card_id IS NULL
  AND s.voided_at IS NULL
  AND s.good_qty > 0;

-- Raw material each lot needs from its component's active BOM, not yet backflushed.
-- counted = lot made before the month of the raw material's latest opening stock count
-- (that count already reflects it).
CREATE TEMP TABLE _plan ON COMMIT DROP AS
SELECT k.lot_id,
       k.lot_number,
       k.signed_at,
       e.child_element_id AS rm_id,
       round(sum(e.quantity::numeric * k.good), 4) AS need,
       k.signed_at < COALESCE((
         SELECT max(date_trunc('month', o.created_at AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')
         FROM inventory_ledger o
         WHERE o.item_category = 'raw_material'
           AND o.reason = 'opening_stock'
           AND o.lot_number IS NULL
           AND o.master_record_id = e.child_element_id
       ), '-infinity'::timestamptz) AS counted
FROM _kiosk_lots k
JOIN bom_versions v    ON v.master_record_id = k.component_id AND v.status = 'active'
JOIN bom_structure e   ON e.bom_version_id = v.id AND e.parent_element_id = k.component_id
JOIN v_master_lookup m ON m.record_id = e.child_element_id AND m.master_slug = 'raw-material'
WHERE NOT EXISTS (
  SELECT 1 FROM inventory_ledger b
  WHERE b.reason = 'backflush'
    AND b.reference_id = k.lot_id
    AND b.master_record_id = e.child_element_id
)
GROUP BY k.lot_id, k.lot_number, k.signed_at, e.child_element_id
HAVING round(sum(e.quantity::numeric * k.good), 4) > 0;

-- Oldest lots first; stop a raw material once its unlotted stock would go below zero.
CREATE TEMP TABLE _post ON COMMIT DROP AS
SELECT p.*,
       bal.available,
       sum(p.need) OVER (PARTITION BY p.rm_id ORDER BY p.signed_at, p.lot_number ROWS UNBOUNDED PRECEDING) AS running
FROM _plan p
JOIN LATERAL (
  SELECT COALESCE(sum(x.change_qty), 0)::numeric AS available
  FROM inventory_ledger x
  WHERE x.item_category = 'raw_material'
    AND x.master_record_id = p.rm_id
    AND x.lot_number IS NULL
) bal ON true
WHERE NOT p.counted;

INSERT INTO inventory_ledger (item_category, master_record_id, lot_number, change_qty, reason, reference_id, note, created_at)
SELECT 'raw_material', rm_id, NULL, -need, 'backflush', lot_id, 'Backflush lot ' || lot_number, signed_at
FROM _post
WHERE running <= available;

-- Stock rows follow the ledger
CREATE TEMP TABLE _rm_totals ON COMMIT DROP AS
SELECT x.master_record_id, round(sum(x.change_qty)::numeric, 4) AS total
FROM inventory_ledger x
WHERE x.item_category = 'raw_material'
  AND x.lot_number IS NULL
  AND x.master_record_id IN (SELECT rm_id FROM _post WHERE running <= available)
GROUP BY x.master_record_id;

UPDATE inventory_stock s
SET current_stock = t.total
FROM _rm_totals t
WHERE s.item_category = 'raw_material'
  AND s.lot_number IS NULL
  AND s.master_record_id = t.master_record_id;

INSERT INTO inventory_stock (item_category, master_record_id, lot_number, current_stock, unit)
SELECT 'raw_material', t.master_record_id, NULL, t.total, NULL
FROM _rm_totals t
WHERE NOT EXISTS (
  SELECT 1 FROM inventory_stock s
  WHERE s.item_category = 'raw_material'
    AND s.lot_number IS NULL
    AND s.master_record_id = t.master_record_id
);

-- Employee efficiency per employee / work center / work date: total good / total goal.
-- Work date = attendance shift date for live kiosk entries, else the plant date the work started.
CREATE TEMP TABLE _eff ON COMMIT DROP AS
SELECT s.employee_id,
       s.work_center_id,
       COALESCE(a.shift_date::date, (COALESCE(s.window_start, s.signed_at) AT TIME ZONE 'Asia/Kolkata')::date) AS work_date,
       sum(s.good_qty)::numeric AS good,
       sum(s.goal_qty)::numeric AS goal,
       count(*) AS entries,
       (array_agg(s.kiosk_manager_id ORDER BY s.signed_at DESC))[1] AS actor
FROM lot_card_signatures s
LEFT JOIN attendance_records a ON a.id = s.attendance_record_id
WHERE s.voided_at IS NULL
  AND s.goal_qty > 0
  AND s.employee_id IS NOT NULL
  AND s.work_center_id IS NOT NULL
GROUP BY 1, 2, 3;

INSERT INTO worker_efficiency_entries (work_center_id, work_date, employee_id, efficiency_pct, notes, entered_by)
SELECT work_center_id,
       work_date,
       employee_id,
       round(good / goal * 100, 1),
       'Lot card kiosk: ' || trim_scale(good) || ' good of ' || trim_scale(goal) || ' goal across '
         || entries || CASE WHEN entries = 1 THEN ' entry' ELSE ' entries' END,
       actor
FROM _eff
ON CONFLICT (work_center_id, work_date, employee_id) DO UPDATE
SET efficiency_pct = EXCLUDED.efficiency_pct,
    notes          = EXCLUDED.notes,
    entered_by     = EXCLUDED.entered_by;

-- Report
\echo
\echo '== Raw material backflush =='
SELECT p.lot_number                              AS lot,
       to_char(p.signed_at AT TIME ZONE 'Asia/Kolkata', 'DD/MM/YYYY') AS made_on,
       COALESCE(m.label, p.rm_id::text)          AS raw_material,
       p.need                                    AS qty,
       CASE
         WHEN p.counted THEN 'skipped: before the latest opening stock month'
         WHEN po.running <= po.available THEN 'backflushed'
         ELSE 'not enough stock (have ' || trim_scale(po.available) || ')'
       END                                       AS result
FROM _plan p
LEFT JOIN _post po ON po.lot_id = p.lot_id AND po.rm_id = p.rm_id
LEFT JOIN v_master_lookup m ON m.record_id = p.rm_id
ORDER BY p.signed_at, p.lot_number;

SELECT (SELECT count(*) FROM _kiosk_lots)                              AS kiosk_lots,
       (SELECT count(*) FROM _post WHERE running <= available)         AS lines_backflushed,
       (SELECT count(*) FROM _post WHERE running > available)          AS lines_short_of_stock,
       (SELECT count(*) FROM _plan WHERE counted)                      AS lines_skipped,
       (SELECT count(*) FROM _eff)                                     AS efficiency_days;

\echo '== Raw material stock after backflush =='
SELECT COALESCE(m.label, t.master_record_id::text) AS raw_material, t.total AS on_hand
FROM _rm_totals t
LEFT JOIN v_master_lookup m ON m.record_id = t.master_record_id
ORDER BY 1;

\if :commit
COMMIT;
\echo 'Changes saved.'
\else
ROLLBACK;
\echo 'Dry run: nothing was changed.'
\endif
