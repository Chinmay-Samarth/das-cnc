const { getDb } = require('../lib/db');
const { labelsFor } = require('./machineCycleTimeEngine');
const { employeeNames } = require('./kioskEngine');

const supabase = getDb();

const MAX_ROWS = 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_LABELS = {
  ready_for_dispatch: 'Ready for dispatch',
  dispatched: 'Dispatched',
  merged: 'Merged',
  consumed: 'Consumed',
};

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function plantDayIso(date, addDays = 0) {
  const d = new Date(`${date}T00:00:00+05:30`);
  d.setUTCDate(d.getUTCDate() + addDays);
  return d.toISOString();
}

async function componentNames(ids) {
  const { resolveComponentItemName } = require('./salesInvoiceEngine');
  const pairs = await Promise.all(
    ids.map(async (id) => [id, await resolveComponentItemName(id).catch(() => null)])
  );
  return Object.fromEntries(pairs);
}

async function byIds(table, columns, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  const { data, error } = await supabase.from(table).select(columns).in('id', unique);
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.id, r]));
}

/**
 * Production & inspection logs: one row per signed lot entry (Machining/Op1,
 * downstream operations, and inspections), newest first, with where the lot is now.
 */
async function listProducedLots({ from, to, work_center_id: workCenterId, operation, search } = {}) {
  if (from && !DATE_RE.test(from)) throw httpError('From date must be YYYY-MM-DD');
  if (to && !DATE_RE.test(to)) throw httpError('To date must be YYYY-MM-DD');
  if (workCenterId && !UUID_RE.test(workCenterId)) throw httpError('Invalid work center');

  let q = supabase
    .from('lot_card_signatures')
    .select(
      'id, production_lot_id, lot_number, entry_kind, signed_at, employee_id, work_center_id, machine_record_id, component_record_id, operation_label, good_qty, goal_qty, efficiency_pct, worked_seconds'
    )
    .is('voided_at', null)
    .order('signed_at', { ascending: false })
    .limit(MAX_ROWS);
  if (from) q = q.gte('signed_at', plantDayIso(from));
  if (to) q = q.lt('signed_at', plantDayIso(to, 1));
  if (workCenterId) q = q.eq('work_center_id', workCenterId);
  if (operation) q = q.eq('operation_label', operation);
  const { data: sigs, error } = await q;
  if (error) throw error;
  const rows = sigs || [];

  const lots = await byIds(
    'production_lots',
    'id, lot_number, master_record_id, status, quantity, scrap_qty, current_activity_flow_node_id',
    rows.map((r) => r.production_lot_id)
  );
  const componentIds = [
    ...new Set(rows.map((r) => r.component_record_id || lots[r.production_lot_id]?.master_record_id).filter(Boolean)),
  ];
  const [nodes, centers, employees, labels, names] = await Promise.all([
    byIds('activity_flow_nodes', 'id, label', Object.values(lots).map((l) => l.current_activity_flow_node_id)),
    byIds('work_centers', 'id, code, name', rows.map((r) => r.work_center_id)),
    employeeNames(rows.map((r) => r.employee_id)),
    labelsFor([...componentIds, ...rows.map((r) => r.machine_record_id)]),
    componentNames(componentIds),
  ]);

  let items = rows.map((r) => {
    const lot = lots[r.production_lot_id] || null;
    const componentId = r.component_record_id || lot?.master_record_id || null;
    const employee = employees[r.employee_id] || null;
    const center = centers[r.work_center_id] || null;
    const node = lot ? nodes[lot.current_activity_flow_node_id] : null;
    return {
      id: r.id,
      production_lot_id: r.production_lot_id,
      lot_number: lot?.lot_number || r.lot_number,
      entry_kind: r.entry_kind || null,
      signed_at: r.signed_at,
      component_id: componentId,
      component_number: componentId ? labels[componentId] || null : null,
      component_name: componentId ? names[componentId] || null : null,
      employee_name: employee?.full_name || null,
      employee_code: employee?.employee_code || null,
      work_center_code: center?.code || null,
      work_center_name: center?.name || null,
      machine_label: r.machine_record_id ? labels[r.machine_record_id] || null : null,
      operation_label: r.operation_label || null,
      good_qty: Number(r.good_qty) || 0,
      goal_qty: r.goal_qty == null ? null : Number(r.goal_qty),
      efficiency_pct: r.efficiency_pct == null ? null : Number(r.efficiency_pct),
      worked_seconds: r.worked_seconds == null ? null : Number(r.worked_seconds),
      lot_quantity: lot ? Number(lot.quantity) || 0 : null,
      lot_status: lot?.status || null,
      now_at: lot ? STATUS_LABELS[lot.status] || node?.label || null : null,
    };
  });

  const term = String(search || '').trim().toLowerCase();
  if (term) {
    items = items.filter((i) =>
      [
        i.lot_number,
        i.component_number,
        i.component_name,
        i.operation_label,
        i.employee_name,
        i.employee_code,
        i.machine_label,
        i.work_center_name,
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(term))
    );
  }

  const withGoal = items.filter((i) => i.goal_qty != null && i.goal_qty > 0);
  const goodWithGoal = withGoal.reduce((a, i) => a + i.good_qty, 0);
  const goalSum = withGoal.reduce((a, i) => a + i.goal_qty, 0);

  return {
    items,
    operations: [...new Set(rows.map((r) => r.operation_label).filter(Boolean))].sort(),
    truncated: rows.length === MAX_ROWS,
    totals: {
      entries: items.length,
      lots: new Set(items.map((i) => i.production_lot_id).filter(Boolean)).size,
      pieces: items.reduce((a, i) => a + i.good_qty, 0),
      efficiency_pct: goalSum > 0 ? Math.round((goodWithGoal / goalSum) * 1000) / 10 : null,
      operators: new Set(items.map((i) => i.employee_name).filter(Boolean)).size,
    },
  };
}

module.exports = { listProducedLots };
