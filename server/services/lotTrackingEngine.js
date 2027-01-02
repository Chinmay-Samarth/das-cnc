const { getDb } = require('../lib/db');
const { SCHEDULABLE_TYPES, OUTSOURCE_TYPES, TERMINAL_DISPATCH_TYPES } = require('../config/activityFlowTypes');
const { labelsFor } = require('./machineCycleTimeEngine');

const supabase = getDb();

const ACTIVE_LOT_STATUSES = new Set(['in_process', 'received', 'staged', 'at_supplier', 'quarantine']);
const DISPATCHED_STATUSES = new Set(['ready_for_dispatch', 'dispatched', 'consumed']);

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

async function byIds(table, columns, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  const { data, error } = await supabase.from(table).select(columns).in('id', unique);
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.id, r]));
}

async function flowForLot(lot) {
  const { getVersionById } = require('./activityFlowEngine');
  const nodeId = lot.activity_flow_node_id || lot.current_activity_flow_node_id;
  if (!nodeId) return { nodes: [], edges: [] };
  const { data: node, error } = await supabase
    .from('activity_flow_nodes')
    .select('flow_version_id')
    .eq('id', nodeId)
    .maybeSingle();
  if (error) throw error;
  if (!node?.flow_version_id) return { nodes: [], edges: [] };
  const version = await getVersionById(node.flow_version_id, lot.master_record_id);
  return version ? { nodes: version.nodes || [], edges: version.edges || [] } : { nodes: [], edges: [] };
}

/**
 * Walk split_from_lot_id ancestors and production_lot_merges sources so a split or
 * merged lot carries forward all previous step completions and signatures.
 */
async function collectLineageLots(rootLots) {
  const lotMap = new Map();
  const queue = [];
  for (const l of rootLots) {
    if (l?.id && !lotMap.has(l.id)) {
      lotMap.set(l.id, l);
      queue.push(l);
    }
  }

  let depth = 0;
  while (queue.length && depth < 12) {
    depth++;
    const batch = queue.splice(0, queue.length);
    const parentIds = new Set();

    for (const l of batch) {
      if (l.split_from_lot_id && !lotMap.has(l.split_from_lot_id)) {
        parentIds.add(l.split_from_lot_id);
      }
    }

    const batchIds = batch.map((l) => l.id);
    const { data: merges, error: mErr } = await supabase
      .from('production_lot_merges')
      .select('source_lot_id')
      .in('result_lot_id', batchIds);
    if (mErr) throw mErr;
    for (const m of merges || []) {
      if (m.source_lot_id && !lotMap.has(m.source_lot_id)) {
        parentIds.add(m.source_lot_id);
      }
    }

    if (!parentIds.size) break;
    const { data: parents, error: pErr } = await supabase
      .from('production_lots')
      .select('*')
      .in('id', [...parentIds]);
    if (pErr) throw pErr;
    for (const p of parents || []) {
      if (!lotMap.has(p.id)) {
        lotMap.set(p.id, p);
        queue.push(p);
      }
    }
  }

  return lotMap;
}

/**
 * One lot's journey through its activity flow: the flow chart, a status per step
 * (from op completions and signed lot card entries), and the entries themselves.
 */
async function getLotTrackingDetail(lotId) {
  const { data: lot, error } = await supabase.from('production_lots').select('*').eq('id', lotId).maybeSingle();
  if (error) throw error;
  if (!lot) throw httpError('Lot not found', 404);

  let live = lot;
  if (lot.status === 'merged' && lot.merged_into_lot_id) {
    const { data: succ } = await supabase
      .from('production_lots')
      .select('*')
      .eq('id', lot.merged_into_lot_id)
      .maybeSingle();
    if (succ) live = succ;
  }

  const lineageMap = await collectLineageLots([lot, live]);
  const lotIds = [...lineageMap.keys()];
  const directLotIds = new Set([lot.id, live.id]);

  const [flow, compRes, sigRes] = await Promise.all([
    flowForLot(lot),
    supabase
      .from('production_lot_op_completions')
      .select('*')
      .in('production_lot_id', lotIds)
      .order('completed_at', { ascending: true }),
    supabase
      .from('lot_card_signatures')
      .select(
        'id, production_lot_id, lot_number, activity_flow_node_id, entry_kind, operation_label, employee_id, work_center_id, machine_record_id, good_qty, scrap_qty, goal_qty, efficiency_pct, worked_seconds, signed_at'
      )
      .in('production_lot_id', lotIds)
      .is('voided_at', null)
      .order('signed_at', { ascending: true }),
  ]);
  if (compRes.error) throw compRes.error;
  if (sigRes.error) throw sigRes.error;
  const completions = compRes.data || [];
  const signatures = sigRes.data || [];

  const { walkPrimaryPath } = require('./activityFlowRoute');
  const pathOrdered = walkPrimaryPath(flow.nodes, flow.edges || []);
  const onPath = new Set(pathOrdered.map((n) => n.id));
  const flowNodes = pathOrdered.length ? [...pathOrdered, ...flow.nodes.filter((n) => !onPath.has(n.id))] : flow.nodes;
  const seqById = Object.fromEntries(flowNodes.map((n, i) => [n.id, i]));

  const [employees, centers, labels] = await Promise.all([
    byIds(
      'employees',
      'id, full_name, employee_code',
      [...completions.map((c) => c.employee_id), ...signatures.map((s) => s.employee_id), live.assigned_employee_id]
    ),
    byIds(
      'work_centers',
      'id, code, name',
      [...completions.map((c) => c.work_center_id), ...signatures.map((s) => s.work_center_id), ...flowNodes.map((n) => n.work_center_id), live.work_center_id]
    ),
    labelsFor([lot.master_record_id, ...signatures.map((s) => s.machine_record_id)]),
  ]);

  const completionByNode = {};
  for (const c of completions) {
    const prev = completionByNode[c.activity_flow_node_id];
    const isDirect = directLotIds.has(c.production_lot_id);
    const prevDirect = prev ? directLotIds.has(prev.production_lot_id) : false;
    if (
      !prev ||
      (isDirect && !prevDirect) ||
      (isDirect === prevDirect && String(c.completed_at) > String(prev.completed_at))
    ) {
      completionByNode[c.activity_flow_node_id] = c;
    }
  }
  const sigsByNode = {};
  for (const s of signatures) (sigsByNode[s.activity_flow_node_id] ||= []).push(s);
  // On nodes where the lot itself has entries, use its own entries rather than summing ancestor splits
  for (const [nodeId, list] of Object.entries(sigsByNode)) {
    const direct = list.filter((s) => directLotIds.has(s.production_lot_id));
    if (direct.length) sigsByNode[nodeId] = direct;
  }

  const pointerId = live.current_activity_flow_node_id || null;
  const pointerSeq = pointerId != null && seqById[pointerId] != null ? seqById[pointerId] : null;
  const isActive = ACTIVE_LOT_STATUSES.has(String(live.status));
  const isDispatched = DISPATCHED_STATUSES.has(String(live.status));

  const tracking = flowNodes.map((n) => {
    const pathOp = SCHEDULABLE_TYPES.has(n.activity_type) || OUTSOURCE_TYPES.has(n.activity_type);
    const isDispatch = TERMINAL_DISPATCH_TYPES.has(n.activity_type);
    const completion = completionByNode[n.id] || null;
    const sigs = sigsByNode[n.id] || [];
    const seq = seqById[n.id];
    const behindPointer = pointerSeq != null && seq < pointerSeq;

    let status = 'pending';
    let phase = null;
    if (!pathOp || isDispatch) {
      status = 'info';
      const passed = isDispatch ? isDispatched : completion || behindPointer || isDispatched;
      phase = passed ? 'passed' : 'ahead';
    } else if (completion || sigs.length || behindPointer || isDispatched) {
      status = n.id === pointerId && isActive ? 'running' : 'done';
    } else if (n.id === pointerId && isActive) {
      status = 'running';
    }

    const good = sigs.length ? sigs.reduce((a, s) => a + toNumber(s.good_qty), 0) : toNumber(completion?.good_qty);
    const scrap = sigs.length ? sigs.reduce((a, s) => a + toNumber(s.scrap_qty), 0) : toNumber(completion?.scrap_qty);
    const measured = sigs.filter((s) => s.goal_qty != null && toNumber(s.goal_qty) > 0);
    const goal = measured.reduce((a, s) => a + toNumber(s.goal_qty), 0);
    const goodMeasured = measured.reduce((a, s) => a + toNumber(s.good_qty), 0);
    const lastSig = sigs[sigs.length - 1] || null;
    const operatorId =
      lastSig?.employee_id || completion?.employee_id || (status === 'running' ? live.assigned_employee_id : null);
    const operator = operatorId ? employees[operatorId] : null;
    const wc = centers[n.work_center_id || lastSig?.work_center_id || completion?.work_center_id] || null;

    return {
      node_id: n.id,
      status,
      phase,
      schedulable: SCHEDULABLE_TYPES.has(n.activity_type),
      outsource: OUTSOURCE_TYPES.has(n.activity_type),
      activity_type: n.activity_type,
      label: n.label,
      sequence: seq,
      work_center_id: wc?.id || null,
      work_center_code: wc?.code || null,
      work_center_name: wc?.name || null,
      operator_id: operatorId || null,
      operator_name: operator?.full_name || null,
      operator_code: operator?.employee_code || null,
      machine_label: lastSig?.machine_record_id ? labels[lastSig.machine_record_id] || null : null,
      good_qty: good,
      scrap_qty: scrap,
      goal_qty: goal > 0 ? goal : null,
      efficiency_pct: goal > 0 ? Math.round((goodMeasured / goal) * 1000) / 10 : null,
      completed_at: lastSig?.signed_at || completion?.completed_at || null,
    };
  });

  let componentName = null;
  try {
    const { resolveComponentItemName } = require('./salesInvoiceEngine');
    componentName = await resolveComponentItemName(lot.master_record_id);
  } catch {
    componentName = null;
  }
  const pointerNode = pointerId ? flowNodes.find((n) => n.id === pointerId) : null;
  const wc = centers[live.work_center_id] || null;

  const parentLot = lot.split_from_lot_id ? lineageMap.get(lot.split_from_lot_id) || null : null;

  return {
    lot: {
      id: lot.id,
      lot_number: lot.lot_number,
      status: live.status,
      quantity: toNumber(live.quantity),
      scrap_qty: toNumber(live.scrap_qty),
      created_at: lot.created_at,
      master_record_id: lot.master_record_id,
      component_number: labels[lot.master_record_id] || null,
      component_name: componentName,
      merged_into_lot_number: live.id !== lot.id ? live.lot_number : null,
      split_from_lot_number: parentLot?.lot_number || null,
      current_node_label: pointerNode?.label || null,
      work_center_code: wc?.code || null,
    },
    flow,
    tracking,
    entries: signatures.map((s) => {
      const emp = employees[s.employee_id] || null;
      const center = centers[s.work_center_id] || null;
      const srcLot = lineageMap.get(s.production_lot_id) || null;
      return {
        id: s.id,
        lot_number: srcLot?.lot_number || s.lot_number || lot.lot_number,
        operation_label: s.operation_label,
        entry_kind: s.entry_kind,
        employee_name: emp?.full_name || null,
        employee_code: emp?.employee_code || null,
        work_center_code: center?.code || null,
        machine_label: s.machine_record_id ? labels[s.machine_record_id] || null : null,
        good_qty: toNumber(s.good_qty),
        scrap_qty: toNumber(s.scrap_qty),
        goal_qty: s.goal_qty == null ? null : toNumber(s.goal_qty),
        efficiency_pct: s.efficiency_pct == null ? null : toNumber(s.efficiency_pct),
        worked_seconds: s.worked_seconds == null ? null : toNumber(s.worked_seconds),
        signed_at: s.signed_at,
      };
    }),
  };
}

module.exports = { getLotTrackingDetail };
