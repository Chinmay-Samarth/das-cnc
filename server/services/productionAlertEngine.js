const { getDb } = require('../lib/db');
const {
  ensureNotification,
  ensureDailyRecurringNotification,
  dismissNotificationsForKeys,
} = require('./notificationStore');
const { listOverdueOperations, formatDueIst } = require('./operationDeadlineEngine');

const supabase = getDb();

const TZ = 'Asia/Kolkata';

function todayDateString() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = String(ymd)
    .split('-')
    .map((x) => Number(x));
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Op1 still open (READY/RUNNING) past delivery schedule due date.
 * Op1 = production_lot_id IS NULL.
 */
async function evaluateOp1ScheduleDelays() {
  const today = todayDateString();

  const { data: opRows, error } = await supabase
    .from('production_op_cards')
    .select(
      `
      id, parent_production_card_id, work_center_id, status,
      parent:production_cards!production_op_cards_parent_production_card_id_fkey(
        id, card_number, status, delivery_schedule_id, campaign_id, master_record_id,
        master:master_records!production_cards_master_record_id_fkey(id, name)
      )
    `
    )
    .is('production_lot_id', null)
    .in('status', ['READY', 'RUNNING']);
  if (error) throw error;

  const openParents = (opRows || []).filter((op) => {
    const p = op.parent;
    if (!p) return false;
    return ['READY', 'RUNNING', 'OVERDUE'].includes(String(p.status || '').toUpperCase());
  });
  if (!openParents.length) return { created: 0, checked: 0 };

  const scheduleIds = [
    ...new Set(openParents.map((op) => op.parent?.delivery_schedule_id).filter(Boolean)),
  ];
  const scheduleDueById = new Map();
  if (scheduleIds.length) {
    const { data: schedules, error: sErr } = await supabase
      .from('delivery_schedules')
      .select('id, due_date')
      .in('id', scheduleIds);
    if (sErr) throw sErr;
    for (const s of schedules || []) {
      if (s.due_date) scheduleDueById.set(s.id, String(s.due_date).slice(0, 10));
    }
  }

  const campaignIds = [
    ...new Set(
      openParents
        .filter((op) => !op.parent?.delivery_schedule_id && op.parent?.campaign_id)
        .map((op) => op.parent.campaign_id)
    ),
  ];
  const campaignEarliestDue = new Map();
  if (campaignIds.length) {
    const { data: cov, error: cErr } = await supabase
      .from('campaign_schedule_coverage')
      .select('campaign_id, schedule_qty, covered_qty, delivery_schedule_id')
      .in('campaign_id', campaignIds);
    if (cErr) throw cErr;
    const covScheduleIds = [...new Set((cov || []).map((r) => r.delivery_schedule_id).filter(Boolean))];
    const dueBySched = new Map();
    if (covScheduleIds.length) {
      const { data: scheds, error: dsErr } = await supabase
        .from('delivery_schedules')
        .select('id, due_date')
        .in('id', covScheduleIds);
      if (dsErr) throw dsErr;
      for (const s of scheds || []) {
        if (s.due_date) dueBySched.set(s.id, String(s.due_date).slice(0, 10));
      }
    }
    for (const row of cov || []) {
      if (toNumber(row.covered_qty) >= toNumber(row.schedule_qty)) continue;
      const due = dueBySched.get(row.delivery_schedule_id);
      if (!due) continue;
      const prev = campaignEarliestDue.get(row.campaign_id);
      if (!prev || due < prev) campaignEarliestDue.set(row.campaign_id, due);
    }
  }

  let created = 0;
  let checked = 0;
  for (const op of openParents) {
    const parent = op.parent;
    let dueDate = null;
    if (parent.delivery_schedule_id) {
      dueDate = scheduleDueById.get(parent.delivery_schedule_id) || null;
    } else if (parent.campaign_id) {
      dueDate = campaignEarliestDue.get(parent.campaign_id) || null;
    }
    if (!dueDate || dueDate >= today) continue;
    checked += 1;

    const cardLabel = parent.card_number || String(parent.id).slice(0, 8);
    const component = parent.master?.name || null;
    const result = await ensureNotification({
      category: 'production',
      type: 'op1_schedule_delay',
      severity: 'warning',
      priority: 2,
      title: 'Op1 past schedule due date',
      body: `Card ${cardLabel}${component ? ` (${component})` : ''} — Op1 still open; due ${dueDate}.`,
      dedupe_key: `prod:op1delay:${parent.id}:${dueDate}`,
      payload: {
        parent_card_id: parent.id,
        op_card_id: op.id,
        card_number: parent.card_number || null,
        component,
        due_date: dueDate,
        work_center_id: op.work_center_id || null,
        status: op.status,
        campaign_id: parent.campaign_id || null,
      },
    });
    if (result.created) created += 1;
  }

  return { created, checked };
}

/**
 * Lot not logged at its current step within the step's lead days (outsource included).
 * P1, repeats daily while late, cleared once the step is logged.
 */
async function evaluateOverdueOperations() {
  const rows = await listOverdueOperations();

  let created = 0;
  const liveKeys = new Set();
  for (const r of rows) {
    const key = `prod:op_overdue:${r.lot_id}:${r.node_id}`;
    liveKeys.add(key);
    const stepName = `${r.step_no ? `Step ${r.step_no} ` : ''}${r.step_label}`;
    const result = await ensureDailyRecurringNotification({
      category: 'production',
      type: 'operation_overdue',
      severity: 'critical',
      priority: 1,
      title: 'Operation overdue',
      body:
        `Lot ${r.lot_number || String(r.lot_id).slice(0, 8)}` +
        `${r.component_name ? ` (${r.component_name})` : ''}: ${stepName}` +
        `${r.resource_label ? ` at ${r.resource_label}` : ''} was due ${formatDueIst(r.due_at)}` +
        ` and is ${r.late_label} late (${r.qty} pcs).`,
      dedupe_key: key,
      payload: {
        lot_id: r.lot_id,
        lot_number: r.lot_number,
        master_record_id: r.master_record_id,
        component: r.component_name,
        activity_flow_node_id: r.node_id,
        step_no: r.step_no,
        step_label: r.step_label,
        resource_label: r.resource_label,
        lead_time_days: r.lead_time_days,
        qty: r.qty,
        started_at: r.started_at,
        due_at: r.due_at,
      },
    });
    if (result.created) created += 1;
  }

  const { data: open, error } = await supabase
    .from('notifications')
    .select('dedupe_key')
    .eq('type', 'operation_overdue')
    .in('status', ['unread', 'read']);
  if (error) throw error;
  const stale = (open || []).map((n) => n.dedupe_key).filter((k) => k && !liveKeys.has(k));
  const { updated: cleared } = await dismissNotificationsForKeys(stale);

  return { created, checked: rows.length, cleared };
}

/**
 * Operation step stock outside its min / max range (active flows only).
 * Under-min only while the component has lots in production.
 * P1, repeats daily while out of range, cleared once back in range.
 */
async function evaluateOperationStockRange() {
  const { STOCK_RANGE_TYPES } = require('../config/activityFlowTypes');
  const { getComponentPipeline } = require('./inventoryQueryEngine');

  const { data: nodes, error } = await supabase
    .from('activity_flow_nodes')
    .select(
      `
      id, label, activity_type, min_stock_qty, max_stock_qty,
      version:activity_flow_versions!inner(id, master_record_id, status)
    `
    )
    .eq('version.status', 'active')
    .in('activity_type', [...STOCK_RANGE_TYPES])
    .or('min_stock_qty.not.is.null,max_stock_qty.not.is.null');
  if (error) throw error;

  const nodesByComponent = new Map();
  for (const n of nodes || []) {
    const id = n.version?.master_record_id;
    if (!id) continue;
    if (!nodesByComponent.has(id)) nodesByComponent.set(id, []);
    nodesByComponent.get(id).push(n);
  }

  const componentIds = [...nodesByComponent.keys()];
  const { data: lookups, error: lookupErr } = componentIds.length
    ? await supabase.from('v_master_lookup').select('record_id, label').in('record_id', componentIds)
    : { data: [] };
  if (lookupErr) throw lookupErr;
  const nameById = new Map((lookups || []).map((l) => [l.record_id, l.label]));

  let created = 0;
  let checked = 0;
  const liveKeys = new Set();
  for (const [componentId, rangeNodes] of nodesByComponent) {
    const pipeline = await getComponentPipeline(componentId);
    const inProduction = pipeline.steps.some((s) => s.lots > 0);
    const stepByNode = new Map(pipeline.steps.map((s) => [s.node_id, s]));
    const component = nameById.get(componentId) || null;

    for (const node of rangeNodes) {
      const step = stepByNode.get(node.id);
      const qty = step ? step.qty : 0;
      const min = node.min_stock_qty != null ? Number(node.min_stock_qty) : null;
      const max = node.max_stock_qty != null ? Number(node.max_stock_qty) : null;
      checked += 1;

      let direction = null;
      if (max != null && qty > max) direction = 'over';
      else if (min != null && qty < min && inProduction) direction = 'under';
      if (!direction) continue;

      const key = `prod:stock_range:${node.id}:${direction}`;
      liveKeys.add(key);
      const stepName = `${step?.step ? `Step ${step.step} ` : ''}${node.label}`;
      const limitText = direction === 'over' ? `max ${max}` : `min ${min}`;
      const result = await ensureDailyRecurringNotification({
        category: 'production',
        type: 'operation_stock_range',
        severity: 'critical',
        priority: 1,
        title: direction === 'over' ? 'Operation stock above maximum' : 'Operation stock below minimum',
        body:
          `${component || 'Component'}: ${stepName} has ${qty} pcs ` +
          `(${limitText}).`,
        dedupe_key: key,
        payload: {
          master_record_id: componentId,
          component,
          activity_flow_node_id: node.id,
          step_no: step?.step ?? null,
          step_label: node.label,
          direction,
          qty,
          min_stock_qty: min,
          max_stock_qty: max,
        },
      });
      if (result.created) created += 1;
    }
  }

  const { data: open, error: openErr } = await supabase
    .from('notifications')
    .select('dedupe_key')
    .eq('type', 'operation_stock_range')
    .in('status', ['unread', 'read']);
  if (openErr) throw openErr;
  const stale = (open || []).map((n) => n.dedupe_key).filter((k) => k && !liveKeys.has(k));
  const { updated: cleared } = await dismissNotificationsForKeys(stale);

  return { created, checked, cleared };
}

/**
 * GIRN stuck in pending_inspection longer than 1 day.
 */
async function evaluateGirnPendingInspection() {
  const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const { data: rows, error } = await supabase
    .from('girns')
    .select(
      `
      id, girn_number, status, created_at, supplier_id,
      supplier:suppliers!girns_supplier_id_fkey(id, name)
    `
    )
    .eq('status', 'pending_inspection')
    .lt('created_at', cutoffIso);
  if (error) throw error;

  let created = 0;
  for (const girn of rows || []) {
    const label = girn.girn_number || String(girn.id).slice(0, 8);
    const ageDays = Math.floor(
      (Date.now() - new Date(girn.created_at).getTime()) / (24 * 60 * 60 * 1000)
    );
    const supplierName = girn.supplier?.name || null;
    const result = await ensureNotification({
      category: 'inventory',
      type: 'girn_pending_inspection',
      severity: 'warning',
      priority: 2,
      title: 'GIRN pending inspection',
      body: `${label}${supplierName ? ` (${supplierName})` : ''} awaiting inspection for ${ageDays}+ day(s).`,
      dedupe_key: `inv:girn_pending:${girn.id}`,
      payload: {
        girn_id: girn.id,
        girn_number: girn.girn_number || null,
        created_at: girn.created_at,
        supplier_id: girn.supplier_id || null,
        vendor_name: supplierName,
        age_days: ageDays,
      },
    });
    if (result.created) created += 1;
  }

  return { created, checked: (rows || []).length };
}

/**
 * Wave locked/in_progress past horizon_end for more than 1 calendar day.
 */
async function evaluateStuckHorizonWaves() {
  const today = todayDateString();
  const stuckCutoff = addDaysYmd(today, -1);

  const { data: waves, error } = await supabase
    .from('production_horizon_waves')
    .select(
      `
      id, work_center_id, horizon_index, horizon_start, horizon_end, status,
      wc:work_centers!production_horizon_waves_work_center_id_fkey(id, code, name)
    `
    )
    .in('status', ['locked', 'in_progress'])
    .lt('horizon_end', stuckCutoff);
  if (error) throw error;

  let created = 0;
  for (const wave of waves || []) {
    const wcLabel = wave.wc?.code || wave.wc?.name || 'Work center';
    const result = await ensureNotification({
      category: 'production',
      type: 'horizon_wave_stuck',
      severity: 'warning',
      priority: 2,
      title: 'Horizon wave stuck',
      body: `${wcLabel} wave #${wave.horizon_index} ended ${wave.horizon_end} but is still ${wave.status}.`,
      dedupe_key: `prod:wave_stuck:${wave.id}`,
      payload: {
        wave_id: wave.id,
        work_center_id: wave.work_center_id,
        work_center_code: wave.wc?.code || null,
        work_center_name: wave.wc?.name || null,
        horizon_index: wave.horizon_index,
        horizon_start: wave.horizon_start,
        horizon_end: wave.horizon_end,
        status: wave.status,
      },
    });
    if (result.created) created += 1;
  }

  return { created, checked: (waves || []).length };
}

/**
 * Event: N+1 unlocked / regenerated after a wave completes.
 */
async function notifyHorizonWaveRenewed({
  workCenterId,
  workCenterLabel,
  oldHorizonEnd,
  newHorizonStart,
  newHorizonEnd,
  newHorizonIndex,
}) {
  if (!workCenterId || newHorizonIndex == null) return { created: false };
  const label = workCenterLabel || 'Work center';
  return ensureNotification({
    category: 'production',
    type: 'horizon_wave_renewed',
    severity: 'info',
    priority: 3,
    title: 'Horizon wave renewed',
    body: `${label}: planning window ${newHorizonStart} → ${newHorizonEnd} (wave #${newHorizonIndex}).`,
    dedupe_key: `prod:wave_renew:${workCenterId}:${newHorizonIndex}`,
    payload: {
      work_center_id: workCenterId,
      work_center_label: label,
      old_horizon_end: oldHorizonEnd || null,
      new_horizon_start: newHorizonStart,
      new_horizon_end: newHorizonEnd,
      new_horizon_index: newHorizonIndex,
    },
  });
}

async function evaluateProductionAlerts() {
  const [op1, overdue, stockRange, girn, stuck] = await Promise.all([
    evaluateOp1ScheduleDelays(),
    evaluateOverdueOperations(),
    evaluateOperationStockRange(),
    evaluateGirnPendingInspection(),
    evaluateStuckHorizonWaves(),
  ]);

  return {
    ok: true,
    created: {
      op1_schedule_delay: op1.created,
      operation_overdue: overdue.created,
      operation_stock_range: stockRange.created,
      girn_pending_inspection: girn.created,
      horizon_wave_stuck: stuck.created,
      total: op1.created + overdue.created + stockRange.created + girn.created + stuck.created,
    },
    checked: {
      op1_schedule_delay: op1.checked,
      operation_overdue: overdue.checked,
      operation_stock_range: stockRange.checked,
      girn_pending_inspection: girn.checked,
      horizon_wave_stuck: stuck.checked,
    },
    cleared: { operation_overdue: overdue.cleared, operation_stock_range: stockRange.cleared },
    evaluated_at: new Date().toISOString(),
  };
}

module.exports = {
  evaluateProductionAlerts,
  evaluateOp1ScheduleDelays,
  evaluateOverdueOperations,
  evaluateOperationStockRange,
  evaluateGirnPendingInspection,
  evaluateStuckHorizonWaves,
  notifyHorizonWaveRenewed,
};
