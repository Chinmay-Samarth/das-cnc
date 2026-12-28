const { getDb } = require('../lib/db');
const { listMachinesForCenter } = require('./workCenterEngine');
const { getCycleTime, listCycleTimesForMachines, labelsFor } = require('./machineCycleTimeEngine');
const { getKioskSettings, loadShiftAttendance, plantDate } = require('./kioskSettingsEngine');
const {
  computeWorkWindow,
  manualWorkWindow,
  goalFor,
  efficiencyFor,
  parsePlantTime,
} = require('./kioskWorkWindow');
const { resolveFirstSchedulableNode } = require('./activityFlowRoute');
const { mintLotFromKiosk, lotCardLine } = require('./lotTravelerEngine');
const {
  verifyWorkerToken,
  loadKioskLot,
  signEntry,
  recordLotEntry,
  employeeNames,
  findEmployeeByCode,
} = require('./kioskEngine');
const { signatureWorkDate, trySyncKioskEfficiency } = require('./kioskEfficiencySync');

const supabase = getDb();

const MACHINING = 'machining';
const WAITING_LOT_STATUSES = ['staged', 'in_process', 'received'];

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function parsePieces(value, label) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw httpError(`${label} must be a whole number of 0 or more`);
  return n;
}

function plantDayStartIso() {
  return new Date(`${plantDate(0)}T00:00:00+05:30`).toISOString();
}

// ---------------------------------------------------------------------------
// Component routing at this work center
// ---------------------------------------------------------------------------

async function activeFlowVersionId(componentId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('id')
    .eq('master_record_id', componentId)
    .eq('status', 'active')
    .maybeSingle();
  if (error) throw error;
  return data?.id || null;
}

/** new_lot when this work center runs the component's first operation; otherwise existing_lot. */
async function componentRoute(workCenterId, componentId) {
  const versionId = await activeFlowVersionId(componentId);
  const firstNode = versionId ? await resolveFirstSchedulableNode(versionId) : null;
  const isFirstHere = !!firstNode && firstNode.work_center_id === workCenterId;
  return {
    flow_version_id: versionId,
    first_node: firstNode,
    mode: isFirstHere ? 'new_lot' : 'existing_lot',
  };
}

/**
 * Raw materials (and tool life) for a newly made lot, from the component's active BOM.
 * Throws when raw material stock is short so the entry can be rolled back.
 */
async function backflushLot(lot, componentId, goodQty) {
  const { getActiveBomVersionId } = require('./blanketPosEngine');
  const { backflushRawMaterials, backflushTools } = require('./backflushEngine');
  const bomVersionId = await getActiveBomVersionId(componentId);
  if (!bomVersionId) return { skipped: 'no_active_bom', lines: [] };
  const note = `Backflush lot ${lot.lot_number}`;
  const rm = await backflushRawMaterials({
    bomVersionId,
    deltaGood: goodQty,
    parentMasterRecordId: componentId,
    referenceId: lot.id,
    note,
  });
  await backflushTools({
    bomVersionId,
    deltaGood: goodQty,
    parentMasterRecordId: componentId,
    sourceType: 'production_lot',
    sourceId: lot.id,
    note,
  });
  return { lines: rm.lines || [] };
}

/** Remove a lot that was minted but could not be signed or backflushed. */
async function discardMintedLot(lotId) {
  const { reverseBackflush } = require('./backflushEngine');
  await reverseBackflush(lotId).catch(() => {});
  await supabase.from('lot_card_signatures').delete().eq('production_lot_id', lotId);
  await supabase.from('production_lot_op_completions').delete().eq('production_lot_id', lotId);
  await supabase.from('production_lots').delete().eq('id', lotId);
}

function resolveComponentName(id) {
  const { resolveComponentItemName } = require('./salesInvoiceEngine');
  return resolveComponentItemName(id).catch(() => null);
}

async function componentNames(ids) {
  const { resolveComponentItemName } = require('./salesInvoiceEngine');
  const pairs = await Promise.all(
    ids.map(async (id) => [id, await resolveComponentItemName(id).catch(() => null)])
  );
  return Object.fromEntries(pairs);
}

async function waitingLots(workCenterId, componentId = null) {
  let query = supabase
    .from('production_lots')
    .select('id, lot_number, master_record_id, quantity, status, current_activity_flow_node_id, created_at')
    .eq('work_center_id', workCenterId)
    .in('status', WAITING_LOT_STATUSES)
    .order('created_at', { ascending: true })
    .limit(200);
  if (componentId) query = query.eq('master_record_id', componentId);
  const { data: lots, error } = await query;
  if (error) throw error;
  if (!lots?.length) return [];

  const nodeIds = [...new Set(lots.map((l) => l.current_activity_flow_node_id).filter(Boolean))];
  const { data: nodes, error: nErr } = nodeIds.length
    ? await supabase.from('activity_flow_nodes').select('id, label, activity_type, work_center_id').in('id', nodeIds)
    : { data: [], error: null };
  if (nErr) throw nErr;
  const nodeById = Object.fromEntries((nodes || []).map((n) => [n.id, n]));

  return lots
    .map((l) => {
      const node = nodeById[l.current_activity_flow_node_id];
      return {
        lot_id: l.id,
        lot_number: l.lot_number,
        component_id: l.master_record_id,
        quantity: toNumber(l.quantity),
        status: l.status,
        operation_label: node?.label || null,
        activity_type: node?.activity_type || null,
        is_machining: node?.activity_type === MACHINING,
        node_work_center_id: node?.work_center_id || null,
      };
    })
    .filter((l) => l.node_work_center_id === workCenterId);
}

/**
 * Which operations of active flows this work center runs.
 * first_op_components: components whose first schedulable operation is here (the kiosk mints their lots).
 * runs_later_op: some non-first operation is here (the kiosk signs existing lots).
 */
async function workCenterFlowRoles(workCenterId) {
  const { data: nodes, error } = await supabase
    .from('activity_flow_nodes')
    .select('id, flow_version_id, activity_type')
    .eq('work_center_id', workCenterId);
  if (error) throw error;
  const versionIds = [...new Set((nodes || []).map((n) => n.flow_version_id).filter(Boolean))];
  if (!versionIds.length) return { first_op_components: [], runs_later_op: false, runs_operation: false };

  const { data: versions, error: vErr } = await supabase
    .from('activity_flow_versions')
    .select('id, master_record_id')
    .in('id', versionIds)
    .eq('status', 'active');
  if (vErr) throw vErr;

  const firstOpComponents = [];
  let runsLaterOp = false;
  let runsOperation = false;
  await Promise.all(
    (versions || []).map(async (v) => {
      const first = await resolveFirstSchedulableNode(v.id);
      const here = nodes.filter((n) => n.flow_version_id === v.id);
      if (first && first.work_center_id === workCenterId) firstOpComponents.push(v.master_record_id);
      if (here.some((n) => n.id !== first?.id)) runsLaterOp = true;
      if (here.some((n) => n.activity_type === MACHINING)) runsOperation = true;
    })
  );
  return { first_op_components: firstOpComponents, runs_later_op: runsLaterOp, runs_operation: runsOperation };
}

function machinesFor(rates, componentId) {
  return rates
    .filter((r) => r.component_record_id === componentId)
    .map((r) => ({ machine_id: r.machine_record_id, cycle_time_seconds: r.cycle_time_seconds }));
}

/**
 * What the kiosk offers here: components to start new lots for (first operation here)
 * and lot cards waiting here for a later operation.
 */
async function getKioskCatalog(workCenterId) {
  const machines = await listMachinesForCenter(workCenterId);
  const [rates, lots, roles] = await Promise.all([
    listCycleTimesForMachines(machines.map((m) => m.machine_record_id)),
    waitingLots(workCenterId),
    workCenterFlowRoles(workCenterId),
  ]);

  const newLotIds = roles.first_op_components;
  const componentIds = [...new Set([...newLotIds, ...lots.map((l) => l.component_id)])];
  const [labels, names, routes] = await Promise.all([
    labelsFor(componentIds),
    componentNames(componentIds),
    Promise.all(newLotIds.map(async (id) => [id, await componentRoute(workCenterId, id)])),
  ]);
  const routeById = Object.fromEntries(routes);
  const labelOf = (id) => names[id] || labels[id] || 'Component';

  const components = newLotIds
    .map((id) => {
      const route = routeById[id];
      return {
        id,
        number: labels[id] || null,
        name: names[id] || null,
        label: labelOf(id),
        mode: 'new_lot',
        has_flow: true,
        operation_label: route.first_node?.label || null,
        is_machining: route.first_node?.activity_type === MACHINING,
        machines: machinesFor(rates, id),
      };
    })
    .sort((a, b) => String(a.label).localeCompare(String(b.label)));

  return {
    machines: machines.map((m) => ({ id: m.machine_record_id, label: m.label })),
    runs_first_op: components.length > 0,
    runs_later_op: roles.runs_later_op || lots.length > 0,
    runs_operation: roles.runs_operation,
    components,
    lots: lots.map((l) => ({
      ...l,
      component_label: labelOf(l.component_id),
      component_number: labels[l.component_id] || null,
      machines: l.is_machining ? machinesFor(rates, l.component_id) : [],
    })),
  };
}

// ---------------------------------------------------------------------------
// Measuring the work window
// ---------------------------------------------------------------------------

async function machineLabel(machineId) {
  const labels = await labelsFor([machineId]);
  return labels[machineId] || null;
}

/**
 * Worked time, goal and efficiency for one entry on a machine.
 * Returns { ok: false, blocker } instead of throwing so the preview can show it inline.
 */
async function measure(workCenterId, employeeId, machineId, componentId, good = 0) {
  if (!machineId) return { ok: false, blocker: 'Pick the machine you worked on.' };
  const machines = await listMachinesForCenter(workCenterId);
  if (!machines.some((m) => m.machine_record_id === machineId)) {
    return { ok: false, blocker: 'This machine is not on this work center.' };
  }
  const cycle = await getCycleTime(machineId, componentId);
  if (!cycle) return { ok: false, blocker: 'No cycle time set for this machine; ask your manager.' };

  const [attendance, settings] = await Promise.all([loadShiftAttendance(employeeId), getKioskSettings()]);
  const punchIn = parsePlantTime(attendance?.punched_in_at);

  let workerEntries = [];
  let machineEntries = [];
  if (punchIn) {
    const sinceIso = punchIn.toISOString();
    const [mine, others] = await Promise.all([
      supabase
        .from('lot_card_signatures')
        .select('signed_at, machine_record_id, window_start')
        .eq('employee_id', employeeId)
        .is('voided_at', null)
        .gte('signed_at', sinceIso)
        .order('signed_at', { ascending: false }),
      supabase
        .from('lot_card_signatures')
        .select('signed_at, employee_id')
        .eq('machine_record_id', machineId)
        .neq('employee_id', employeeId)
        .is('voided_at', null)
        .gte('signed_at', sinceIso)
        .order('signed_at', { ascending: false }),
    ]);
    if (mine.error) throw mine.error;
    if (others.error) throw others.error;
    workerEntries = mine.data || [];
    const names = await employeeNames((others.data || []).map((r) => r.employee_id));
    machineEntries = (others.data || []).map((r) => ({
      signed_at: r.signed_at,
      employee_name: names[r.employee_id]?.full_name || null,
    }));
  }

  const window = computeWorkWindow({
    now: new Date(),
    attendance,
    machineId,
    workerEntries,
    machineEntries,
    graceMinutes: settings.punch_out_grace_minutes,
    openBreakCapMinutes: settings.open_break_cap_minutes,
  });
  if (!window.ok) return { ok: false, blocker: window.blocker, cycle_time_seconds: cycle };

  const goal = goalFor(window.worked_seconds, cycle);
  return {
    ok: true,
    attendance_record_id: attendance?.id || null,
    machine_record_id: machineId,
    component_record_id: componentId,
    cycle_time_seconds: cycle,
    window_start: window.window_start,
    window_end: window.window_end,
    worked_seconds: window.worked_seconds,
    break_seconds: window.break_seconds,
    grouped: window.grouped,
    goal_qty: goal,
    efficiency_pct: efficiencyFor(good, goal),
  };
}

function signatureMetrics(m) {
  return {
    machine_record_id: m.machine_record_id,
    component_record_id: m.component_record_id,
    cycle_time_seconds: m.cycle_time_seconds,
    window_start: m.window_start,
    window_end: m.window_end,
    worked_seconds: m.worked_seconds,
    goal_qty: m.goal_qty,
    efficiency_pct: m.efficiency_pct,
  };
}

function summarize(rows) {
  const good = rows.reduce((s, r) => s + toNumber(r.good_qty), 0);
  const goal = rows.reduce((s, r) => s + toNumber(r.goal_qty), 0);
  return { good, goal, entries: rows.length, efficiency_pct: efficiencyFor(good, goal) };
}

/** The worker's measured output this shift (entries with a goal). */
async function workerToday(employeeId) {
  const attendance = await loadShiftAttendance(employeeId);
  const punchIn = parsePlantTime(attendance?.punched_in_at);
  if (!punchIn) return summarize([]);
  const { data, error } = await supabase
    .from('lot_card_signatures')
    .select('good_qty, goal_qty')
    .eq('employee_id', employeeId)
    .is('voided_at', null)
    .not('goal_qty', 'is', null)
    .gte('signed_at', punchIn.toISOString());
  if (error) throw error;
  return summarize(data || []);
}

async function workCenterToday(workCenterId) {
  const { data, error } = await supabase
    .from('lot_card_signatures')
    .select('good_qty, goal_qty')
    .eq('work_center_id', workCenterId)
    .is('voided_at', null)
    .not('goal_qty', 'is', null)
    .gte('signed_at', plantDayStartIso());
  if (error) throw error;
  return summarize(data || []);
}

// ---------------------------------------------------------------------------
// Preview + entry
// ---------------------------------------------------------------------------

async function previewEntry(workCenterId, managerId, body = {}) {
  const worker = verifyWorkerToken(body.worker_token, workCenterId, managerId);
  let componentId = String(body.component_id || '');
  let result;
  let isMachining = false;

  if (body.lot_number) {
    const info = await loadKioskLot(workCenterId, body.lot_number);
    componentId = info.lot.master_record_id;
    isMachining = info.operation?.activity_type === MACHINING;
    const machines = await listMachinesForCenter(workCenterId);
    const rates = isMachining
      ? await listCycleTimesForMachines(machines.map((m) => m.machine_record_id))
      : [];
    const [labels, name] = await Promise.all([
      labelsFor([componentId]),
      resolveComponentName(componentId),
    ]);
    result = {
      mode: 'existing_lot',
      has_flow: true,
      lot: {
        ...info,
        component_number: labels[componentId] || null,
        component_name: name || info.lot.component_label || labels[componentId] || null,
        machines: machinesFor(rates, componentId),
      },
    };
  } else {
    if (!componentId) throw httpError('Pick the component');
    const route = await componentRoute(workCenterId, componentId);
    if (route.mode !== 'new_lot') {
      throw httpError('This work center does not start lots of this component. Find the lot card instead.', 409);
    }
    result = {
      mode: 'new_lot',
      has_flow: !!route.flow_version_id,
      operation: {
        label: route.first_node?.label || null,
        is_machining: route.first_node?.activity_type === MACHINING,
      },
    };
    isMachining = result.operation.is_machining;
  }

  result.needs_machine = isMachining;
  if (isMachining && body.machine_id) {
    result.measure = await measure(workCenterId, worker.employeeId, body.machine_id, componentId, 0);
  }
  result.worker_today = await workerToday(worker.employeeId);
  return result;
}

async function requireMeasure(workCenterId, employeeId, machineId, componentId, good) {
  const m = await measure(workCenterId, employeeId, machineId, componentId, good);
  if (!m.ok) throw httpError(m.blocker, 409);
  return m;
}

async function recordProductionEntry(workCenterId, managerId, body = {}) {
  const worker = verifyWorkerToken(body.worker_token, workCenterId, managerId);
  let componentId = String(body.component_id || '');
  const machineId = body.machine_id ? String(body.machine_id) : null;
  const good = parsePieces(body.good_qty, 'Produced quantity');

  let result;
  let metrics = null;

  if (!body.lot_number) {
    if (!componentId) throw httpError('Pick the component');
    const route = await componentRoute(workCenterId, componentId);
    if (route.mode !== 'new_lot') {
      throw httpError('This work center does not start lots of this component. Find the lot card instead.', 409);
    }
    const node = route.first_node;
    if (!route.flow_version_id || !node) throw httpError('This component has no active activity flow.', 409);
    if (good < 1) throw httpError('A new lot needs at least 1 good piece.');
    if (node.activity_type === MACHINING) {
      metrics = await requireMeasure(workCenterId, worker.employeeId, machineId, componentId, good);
    }

    const minted = await mintLotFromKiosk({
      masterRecordId: componentId,
      flowVersionId: route.flow_version_id,
      sourceNodeId: node.id,
      workCenterId,
      quantity: good,
      actorEmployeeId: worker.employeeId,
    });
    const lot = minted.lot;

    let signature;
    let backflush;
    try {
      signature = await signEntry({
        production_lot_id: lot.id,
        lot_number: lot.lot_number,
        entry_kind: 'first_op',
        activity_flow_node_id: node.id,
        operation_label: node.label,
        work_center_id: workCenterId,
        employee_id: worker.employeeId,
        kiosk_manager_id: managerId,
        attendance_record_id: worker.attendanceId,
        production_card_id: null,
        production_op_card_id: null,
        good_qty: good,
        scrap_qty: 0,
        ...(metrics ? signatureMetrics(metrics) : { component_record_id: componentId }),
      });
      backflush = await backflushLot(lot, componentId, good);
    } catch (err) {
      // An unsigned or un-backflushed lot must not exist; drop the freshly minted one.
      await discardMintedLot(lot.id);
      throw err;
    }
    const print = await lotCardLine(lot, node.id);

    result = {
      new_lot: true,
      completed_operation: true,
      signature,
      backflush,
      lot: {
        id: lot.id,
        lot_number: lot.lot_number,
        quantity: toNumber(lot.quantity),
        next_operation_label: minted.ready_for_dispatch ? 'Ready for dispatch' : minted.next_node?.label || null,
      },
      operation_label: node.label,
      print: { card_operations: print.card_operations || [], card_line: print.card_line || null },
    };
  } else {
    const info = await loadKioskLot(workCenterId, body.lot_number);
    if (!info.can_enter) throw httpError(info.blocker, 409);
    componentId = info.lot.master_record_id;
    const isMachining = info.operation?.activity_type === MACHINING;
    const scrap = isMachining ? 0 : parsePieces(body.scrap_qty, 'Rejected quantity');
    if (good + scrap <= 0) throw httpError('Enter the quantity');
    if (isMachining) {
      metrics = await requireMeasure(workCenterId, worker.employeeId, machineId, componentId, good);
    }
    result = await recordLotEntry(
      workCenterId,
      managerId,
      worker,
      { lot_number: info.lot.lot_number },
      good,
      scrap,
      metrics ? signatureMetrics(metrics) : { component_record_id: componentId },
      info
    );
  }

  if (metrics && result.signature) {
    await trySyncKioskEfficiency({
      employeeId: worker.employeeId,
      workCenterId,
      workDate: await signatureWorkDate(result.signature),
      actorId: managerId,
    });
  }

  const [names, today, labels] = await Promise.all([
    employeeNames([worker.employeeId]),
    workerToday(worker.employeeId),
    labelsFor([componentId, machineId].filter(Boolean)),
  ]);
  const componentName = await resolveComponentName(componentId);

  return {
    ...result,
    lot: {
      ...result.lot,
      component_label: componentName || labels[componentId] || result.lot?.component_label || null,
      component_number: labels[componentId] || null,
    },
    employee: names[worker.employeeId] || null,
    machine_label: machineId ? labels[machineId] || (await machineLabel(machineId)) : null,
    metrics: metrics
      ? {
          cycle_time_seconds: metrics.cycle_time_seconds,
          window_start: metrics.window_start,
          window_end: metrics.window_end,
          worked_seconds: metrics.worked_seconds,
          break_seconds: metrics.break_seconds,
          goal_qty: metrics.goal_qty,
          efficiency_pct: metrics.efficiency_pct,
        }
      : null,
    worker_today: today,
  };
}

// ---------------------------------------------------------------------------
// Manual entry: past production recorded from paper (one employee, component and machine)
// ---------------------------------------------------------------------------

const MANUAL_MAX_ROWS = 100;
const MANUAL_LOT_RE = /^[A-Z0-9]{2}\d{3}$/;

async function lookupEmployee(rawCode) {
  const code = String(rawCode || '').trim();
  if (!code) throw httpError('Enter the employee code');
  const employee = await findEmployeeByCode(code);
  if (!employee) throw httpError(`No active employee with code ${code}`, 404);
  return { id: employee.id, full_name: employee.full_name, employee_code: employee.employee_code };
}

async function recordManualEntries(workCenterId, managerId, body = {}) {
  const employee = await lookupEmployee(body.employee_code);
  const componentId = String(body.component_id || '');
  const machineId = String(body.machine_id || '');
  if (!componentId) throw httpError('Pick the component');
  if (!machineId) throw httpError('Pick the machine');

  const route = await componentRoute(workCenterId, componentId);
  if (route.mode !== 'new_lot' || !route.first_node) {
    throw httpError('This work center does not start lots of this component.', 409);
  }
  const machines = await listMachinesForCenter(workCenterId);
  if (!machines.some((m) => m.machine_record_id === machineId)) {
    throw httpError('This machine is not on this work center.', 409);
  }
  const cycle = await getCycleTime(machineId, componentId);
  if (!cycle) throw httpError('No cycle time set for this machine and component; set it on the machine first.', 409);

  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw httpError('Add at least one row');
  if (rows.length > MANUAL_MAX_ROWS) throw httpError(`At most ${MANUAL_MAX_ROWS} rows at a time`);

  const node = route.first_node;
  const isMachining = node.activity_type === MACHINING;
  const seen = new Set();
  const results = [];

  for (const row of rows) {
    const lotNumber = String(row?.lot_number || '').trim().toUpperCase().replace(/\s+/g, '');
    try {
      if (!MANUAL_LOT_RE.test(lotNumber)) throw httpError('Lot no. must be 2 letters or digits, then 3 digits (e.g. AB123)');
      if (seen.has(lotNumber)) throw httpError('This lot no. is repeated in the list');
      seen.add(lotNumber);
      const good = parsePieces(row.good_qty, 'Produced qty');
      if (good < 1) throw httpError('Produced qty must be at least 1');
      const win = manualWorkWindow(row.date, row.hours);
      if (!win.ok) throw httpError(win.error);

      const { data: existing, error: exErr } = await supabase
        .from('production_lots')
        .select('id')
        .eq('lot_number', lotNumber)
        .maybeSingle();
      if (exErr) throw exErr;
      if (existing) throw httpError(`Lot ${lotNumber} already exists`, 409);

      const goal = goalFor(win.worked_seconds, cycle);
      const efficiency = efficiencyFor(good, goal);
      const minted = await mintLotFromKiosk({
        masterRecordId: componentId,
        flowVersionId: route.flow_version_id,
        sourceNodeId: node.id,
        workCenterId,
        quantity: good,
        actorEmployeeId: employee.id,
        lotNumber,
        completedAt: win.window_end,
      });
      const lot = minted.lot;
      try {
        await signEntry({
          production_lot_id: lot.id,
          lot_number: lot.lot_number,
          entry_kind: 'first_op',
          activity_flow_node_id: node.id,
          operation_label: node.label,
          work_center_id: workCenterId,
          employee_id: employee.id,
          kiosk_manager_id: managerId,
          attendance_record_id: null,
          production_card_id: null,
          production_op_card_id: null,
          good_qty: good,
          scrap_qty: 0,
          signed_at: win.window_end,
          component_record_id: componentId,
          ...(isMachining
            ? {
                machine_record_id: machineId,
                cycle_time_seconds: cycle,
                window_start: win.window_start,
                window_end: win.window_end,
                worked_seconds: win.worked_seconds,
                goal_qty: goal,
                efficiency_pct: efficiency,
              }
            : {}),
        });
        await backflushLot(lot, componentId, good);
      } catch (err) {
        await discardMintedLot(lot.id);
        throw err;
      }
      results.push({
        ok: true,
        lot_number: lot.lot_number,
        date: row.date,
        good_qty: good,
        goal_qty: isMachining ? goal : null,
        efficiency_pct: isMachining ? efficiency : null,
        next_operation_label: minted.ready_for_dispatch ? 'Ready for dispatch' : minted.next_node?.label || null,
      });
    } catch (err) {
      results.push({ ok: false, lot_number: lotNumber || null, date: row?.date || null, error: err.message });
    }
  }

  if (isMachining) {
    const days = [...new Set(results.filter((r) => r.ok).map((r) => String(r.date).trim()))];
    for (const workDate of days) {
      await trySyncKioskEfficiency({ employeeId: employee.id, workCenterId, workDate, actorId: managerId });
    }
  }

  return {
    employee,
    cycle_time_seconds: cycle,
    recorded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

module.exports = {
  lookupEmployee,
  recordManualEntries,
  getKioskCatalog,
  previewEntry,
  recordProductionEntry,
  workerToday,
  workCenterToday,
};
