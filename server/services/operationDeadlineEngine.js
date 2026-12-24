/**
 * Per-step deadlines from activity-flow lead days.
 * A lot's clock at its current step starts when it was last logged at a different step
 * (falling back to when the lot was minted) and runs for N whole days at the same time of day,
 * skipping Sundays only. Days are counted in Asia/Kolkata.
 */
const { getDb } = require('../lib/db');
const { TRAVELER_STOP_TYPES, PATH_GATE_TYPES } = require('../config/activityFlowTypes');
const { walkPrimaryPath } = require('./activityFlowRoute');

const supabase = getDb();

const ACTIVE_LOT_STATUSES = ['in_process', 'staged', 'at_supplier', 'received', 'quarantine'];
const IST_OFFSET_MS = 330 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const IN_CHUNK = 200;

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function roundQty(n) {
  return Math.round(toNumber(n) * 10000) / 10000;
}

async function selectIn(table, columns, column, values, applyFilters = (q) => q) {
  const unique = [...new Set(values.filter(Boolean))];
  const rows = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const { data, error } = await applyFilters(
      supabase.from(table).select(columns).in(column, unique.slice(i, i + IN_CHUNK))
    );
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

/** Start time plus `days` working days (Sundays skipped, holidays count), same IST time of day. */
function addWorkingDays(startIso, days) {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return null;
  const local = new Date(start.getTime() + IST_OFFSET_MS);
  let remaining = Math.max(0, Math.floor(toNumber(days)));
  while (remaining > 0) {
    local.setUTCDate(local.getUTCDate() + 1);
    if (local.getUTCDay() !== 0) remaining -= 1;
  }
  return new Date(local.getTime() - IST_OFFSET_MS);
}

/** "2d 5h", "6h", "<1h" */
function formatLateBy(ms) {
  const hours = Math.floor(Math.max(0, ms) / HOUR_MS);
  if (hours < 1) return '<1h';
  const d = Math.floor(hours / 24);
  const h = hours % 24;
  if (!d) return `${h}h`;
  return h ? `${d}d ${h}h` : `${d}d`;
}

function formatDueIst(date) {
  return new Date(date).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/** Step numbers (traveler stops on the primary path) per flow version. */
async function loadStepNumbers(versionIds) {
  const [nodes, edges] = await Promise.all([
    selectIn('activity_flow_nodes', 'id, activity_type, sequence, flow_version_id', 'flow_version_id', versionIds),
    selectIn('activity_flow_edges', 'from_node_id, to_node_id, edge_kind, flow_version_id', 'flow_version_id', versionIds),
  ]);
  const stepNo = new Map();
  for (const versionId of new Set(versionIds)) {
    const path = walkPrimaryPath(
      nodes.filter((n) => n.flow_version_id === versionId),
      edges.filter((e) => e.flow_version_id === versionId)
    ).filter((n) => TRAVELER_STOP_TYPES.has(n.activity_type));
    path.forEach((n, i) => stepNo.set(n.id, i + 1));
  }
  return stepNo;
}

/**
 * Lots past the deadline at their current step, most overdue first.
 * `qty` is the part of the lot not yet logged at that step.
 */
async function listOverdueOperations({ masterRecordId = null, now = new Date() } = {}) {
  let lotQuery = supabase
    .from('production_lots')
    .select('id, lot_number, master_record_id, quantity, status, created_at, current_activity_flow_node_id')
    .in('status', ACTIVE_LOT_STATUSES)
    .not('current_activity_flow_node_id', 'is', null);
  if (masterRecordId) lotQuery = lotQuery.eq('master_record_id', masterRecordId);
  const { data: lots, error: lotErr } = await lotQuery;
  if (lotErr) throw lotErr;
  if (!lots?.length) return [];

  const nodes = await selectIn(
    'activity_flow_nodes',
    'id, label, activity_type, lead_time_days, work_center_id, supplier_id, flow_version_id',
    'id',
    lots.map((l) => l.current_activity_flow_node_id)
  );
  const nodeById = new Map(
    nodes
      .filter((n) => PATH_GATE_TYPES.has(n.activity_type) && toNumber(n.lead_time_days) >= 1)
      .map((n) => [n.id, n])
  );
  const timedLots = lots.filter((l) => nodeById.has(l.current_activity_flow_node_id));
  if (!timedLots.length) return [];

  const lotIds = timedLots.map((l) => l.id);
  const [completions, opCards] = await Promise.all([
    selectIn(
      'production_lot_op_completions',
      'production_lot_id, activity_flow_node_id, completed_at',
      'production_lot_id',
      lotIds
    ),
    selectIn(
      'production_op_cards',
      'production_lot_id, activity_flow_node_id, good_qty, scrap_qty',
      'production_lot_id',
      lotIds,
      (q) => q.eq('status', 'RUNNING')
    ),
  ]);

  const completionsByLot = new Map();
  for (const c of completions) {
    if (!completionsByLot.has(c.production_lot_id)) completionsByLot.set(c.production_lot_id, []);
    completionsByLot.get(c.production_lot_id).push(c);
  }

  const nowMs = new Date(now).getTime();
  const overdue = [];
  for (const lot of timedLots) {
    const node = nodeById.get(lot.current_activity_flow_node_id);
    const history = (completionsByLot.get(lot.id) || [])
      .filter((c) => c.completed_at)
      .sort((a, b) => new Date(b.completed_at) - new Date(a.completed_at));
    // Already logged at this step; it is waiting to move on, not late.
    if (history[0]?.activity_flow_node_id === node.id) continue;

    const startedAt = history.find((c) => c.activity_flow_node_id !== node.id)?.completed_at || lot.created_at;
    const due = addWorkingDays(startedAt, node.lead_time_days);
    if (!due || nowMs <= due.getTime()) continue;

    const partial = opCards.find(
      (o) => o.production_lot_id === lot.id && o.activity_flow_node_id === node.id
    );
    const qty = toNumber(lot.quantity);
    const pending = partial
      ? Math.max(0, qty - Math.min(qty, toNumber(partial.good_qty)) - toNumber(partial.scrap_qty))
      : qty;
    if (!(pending > 0)) continue;

    overdue.push({ lot, node, startedAt, due, pending });
  }
  if (!overdue.length) return [];

  const [components, workCenters, suppliers, stepNo] = await Promise.all([
    selectIn('v_master_lookup', 'record_id, label', 'record_id', overdue.map((o) => o.lot.master_record_id)),
    selectIn('work_centers', 'id, code, name', 'id', overdue.map((o) => o.node.work_center_id)),
    selectIn('suppliers', 'id, name', 'id', overdue.map((o) => o.node.supplier_id)),
    loadStepNumbers(overdue.map((o) => o.node.flow_version_id)),
  ]);
  const componentById = new Map(components.map((c) => [c.record_id, c.label]));
  const wcById = new Map(workCenters.map((w) => [w.id, w]));
  const supplierById = new Map(suppliers.map((s) => [s.id, s]));

  return overdue
    .map(({ lot, node, startedAt, due, pending }) => {
      const wc = node.work_center_id ? wcById.get(node.work_center_id) : null;
      const supplier = node.supplier_id ? supplierById.get(node.supplier_id) : null;
      const lateMs = nowMs - due.getTime();
      return {
        lot_id: lot.id,
        lot_number: lot.lot_number,
        lot_status: lot.status,
        master_record_id: lot.master_record_id,
        component_name: componentById.get(lot.master_record_id) || null,
        node_id: node.id,
        step_label: node.label,
        step_no: stepNo.get(node.id) ?? null,
        activity_type: node.activity_type,
        resource_label: wc ? wc.code || wc.name : supplier?.name || null,
        lead_time_days: toNumber(node.lead_time_days),
        qty: roundQty(pending),
        started_at: new Date(startedAt).toISOString(),
        due_at: due.toISOString(),
        late_ms: lateMs,
        late_hours: Math.floor(lateMs / HOUR_MS),
        late_label: formatLateBy(lateMs),
      };
    })
    .sort((a, b) => b.late_ms - a.late_ms);
}

/** Overdue work for one component, keyed by the late step (the lots' current node). */
async function getStepDeadlines(masterRecordId) {
  const rows = await listOverdueOperations({ masterRecordId });
  const byNode = new Map();
  for (const r of rows) {
    const entry = byNode.get(r.node_id) || { qty: 0, lots: 0, max_late_ms: 0, rows: [] };
    entry.qty = roundQty(entry.qty + r.qty);
    entry.lots += 1;
    entry.max_late_ms = Math.max(entry.max_late_ms, r.late_ms);
    entry.rows.push(r);
    byNode.set(r.node_id, entry);
  }
  return byNode;
}

module.exports = {
  addWorkingDays,
  formatLateBy,
  formatDueIst,
  listOverdueOperations,
  getStepDeadlines,
};
