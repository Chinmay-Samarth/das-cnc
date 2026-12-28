const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getDb } = require('../lib/db');
const { normalizeLotNumberInput, LOT_NUMBER_RE } = require('./componentLotEngine');
const {
  getLotById,
  completeLotOp,
  completedNodeIdsForLot,
  listLotCardStops,
  lotCardLine,
} = require('./lotTravelerEngine');
const { resolveFirstSchedulableNode } = require('./activityFlowRoute');
const { getKioskSettings, loadShiftAttendance } = require('./kioskSettingsEngine');
const { parsePlantTime, plantClock } = require('./kioskWorkWindow');

const supabase = getDb();
// Distinct key so a worker token is never accepted as a normal login token.
const WORKER_TOKEN_SECRET = `${process.env.JWT_SECRET || 'change-me-in-env'}:kiosk-worker`;

const PLANT_TZ = 'Asia/Kolkata';
const WORKER_TOKEN_TTL_SECONDS = 5 * 60;
const VOID_WINDOW_MS = 10 * 60 * 1000;
const MAX_BAD_CODES = 5;
const BAD_CODE_LOCK_MS = 60 * 1000;
const OPEN_CARD_STATUSES = ['READY', 'RUNNING', 'OVERDUE'];
const OPEN_OP_CARD_STATUSES = ['READY', 'RUNNING'];
const QTY_EPSILON = 1e-9;

const LOT_BLOCKERS = {
  merged: 'This lot was merged into another lot.',
  dispatched: 'This lot has already been dispatched.',
  consumed: 'This lot has no pieces left.',
  ready_for_dispatch: 'This lot is ready for dispatch — no operation is left.',
  at_supplier: 'This lot is at the outsourcing supplier.',
  quarantine: 'This lot is on hold in quarantine.',
};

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

function plantDate(offsetDays = 0) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + offsetDays * 86400000));
}

function isInspectionType(activityType) {
  return String(activityType || '').includes('inspection');
}

// ---------------------------------------------------------------------------
// Unknown-code lockout (per work center + manager session)
// ---------------------------------------------------------------------------

const badCodeState = new Map();

function assertNotLocked(key) {
  const state = badCodeState.get(key);
  if (state?.lockedUntil && state.lockedUntil > Date.now()) {
    const secs = Math.ceil((state.lockedUntil - Date.now()) / 1000);
    throw httpError(`Too many unknown codes. Try again in ${secs}s.`, 429);
  }
}

function recordBadCode(key) {
  const state = badCodeState.get(key) || { fails: 0, lockedUntil: 0 };
  state.fails += 1;
  if (state.fails >= MAX_BAD_CODES) {
    state.fails = 0;
    state.lockedUntil = Date.now() + BAD_CODE_LOCK_MS;
  }
  badCodeState.set(key, state);
}

// ---------------------------------------------------------------------------
// Worker identity
// ---------------------------------------------------------------------------

function signWorkerToken({ employeeId, workCenterId, attendanceId, managerId }) {
  return jwt.sign(
    { kind: 'kiosk_worker', sub: employeeId, wc: workCenterId, att: attendanceId, mgr: managerId },
    WORKER_TOKEN_SECRET,
    { expiresIn: WORKER_TOKEN_TTL_SECONDS }
  );
}

function verifyWorkerToken(token, workCenterId, managerId) {
  let claims;
  try {
    claims = jwt.verify(String(token || ''), WORKER_TOKEN_SECRET);
  } catch {
    throw httpError('Your sign-in timed out. Enter your employee code again.', 401);
  }
  if (claims?.kind !== 'kiosk_worker' || claims.wc !== workCenterId || claims.mgr !== managerId) {
    throw httpError('Your sign-in is not valid for this kiosk. Enter your employee code again.', 401);
  }
  return { employeeId: claims.sub, attendanceId: claims.att || null };
}

async function findEmployeeByCode(code) {
  // Biometric codes are often stored zero-padded (e.g. 0273), so retry with a leading 0.
  for (const candidate of [code, `0${code}`]) {
    const { data: matches, error } = await supabase
      .from('employees')
      .select('id, full_name, employee_code, job_description, img_url, is_active, departments(name), shifts(name)')
      .ilike('employee_code', candidate.replace(/[\\%_]/g, (c) => `\\${c}`))
      .limit(2);
    if (error) throw error;
    const employee = (matches || []).find((e) => e.is_active !== false);
    if (employee) return employee;
  }
  return null;
}

/** Workers linked to the work center (Operators tab), plus its manager. */
async function isWorkCenterWorker(workCenterId, employeeId) {
  const [{ data: member, error: mErr }, { data: wc, error: wErr }] = await Promise.all([
    supabase
      .from('employee_work_centers')
      .select('id')
      .eq('work_center_id', workCenterId)
      .eq('employee_id', employeeId)
      .limit(1)
      .maybeSingle(),
    supabase.from('work_centers').select('manager_employee_id').eq('id', workCenterId).maybeSingle(),
  ]);
  if (mErr) throw mErr;
  if (wErr) throw wErr;
  return !!member || wc?.manager_employee_id === employeeId;
}

async function identifyWorker(workCenterId, managerId, rawCode) {
  const lockKey = `${workCenterId}:${managerId}`;
  assertNotLocked(lockKey);

  const code = String(rawCode || '').trim();
  if (!code) throw httpError('Enter your employee code');

  const employee = await findEmployeeByCode(code);
  if (!employee) {
    recordBadCode(lockKey);
    throw httpError('Employee code not found', 404);
  }
  badCodeState.delete(lockKey);

  if (!(await isWorkCenterWorker(workCenterId, employee.id))) {
    throw httpError(
      `${employee.full_name} is not a worker under this work center. Ask the manager to add them on the Operators tab.`,
      403
    );
  }

  const open = await loadShiftAttendance(employee.id);
  if (!open) {
    throw httpError(`${employee.full_name} has not punched in today. Punch in on the biometric first.`, 403);
  }
  if (open.punched_out_at) {
    const { punch_out_grace_minutes: grace } = await getKioskSettings();
    const punchedOut = parsePlantTime(open.punched_out_at);
    if (punchedOut && Date.now() - punchedOut.getTime() > grace * 60 * 1000) {
      throw httpError(
        `${employee.full_name} punched out at ${plantClock(punchedOut)}. Lot cards can be signed up to ${grace} minutes after punch-out; ask your manager.`,
        403
      );
    }
  }

  const { workerToday } = require('./kioskProductionEngine');
  const today = await workerToday(employee.id);

  return {
    worker_today: today,
    employee: {
      id: employee.id,
      full_name: employee.full_name,
      employee_code: employee.employee_code,
      job_description: employee.job_description,
      img_url: employee.img_url || null,
      department: employee.departments?.name || null,
      shift_name: employee.shifts?.name || null,
    },
    attendance: {
      id: open.id,
      shift_date: open.shift_date,
      punched_in_at: parsePlantTime(open.punched_in_at)?.toISOString() || null,
      punched_out_at: parsePlantTime(open.punched_out_at)?.toISOString() || null,
    },
    worker_token: signWorkerToken({
      employeeId: employee.id,
      workCenterId,
      attendanceId: open.id,
      managerId,
    }),
    expires_in: WORKER_TOKEN_TTL_SECONDS,
  };
}

// ---------------------------------------------------------------------------
// Lot lookup
// ---------------------------------------------------------------------------

async function employeeNames(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return {};
  const { data, error } = await supabase
    .from('employees')
    .select('id, full_name, employee_code')
    .in('id', unique);
  if (error) throw error;
  return Object.fromEntries((data || []).map((e) => [e.id, e]));
}

async function buildTimeline(lot) {
  const [stops, done, compsRes, sigsRes] = await Promise.all([
    listLotCardStops(lot),
    completedNodeIdsForLot(lot),
    supabase
      .from('production_lot_op_completions')
      .select('activity_flow_node_id, employee_id, good_qty, scrap_qty, completed_at')
      .eq('production_lot_id', lot.id)
      .order('completed_at', { ascending: true }),
    supabase
      .from('lot_card_signatures')
      .select('id, activity_flow_node_id, employee_id, good_qty, scrap_qty, signed_at, voided_at, entry_kind')
      .eq('production_lot_id', lot.id)
      .is('voided_at', null)
      .order('signed_at', { ascending: true }),
  ]);
  if (compsRes.error) throw compsRes.error;
  if (sigsRes.error) throw sigsRes.error;

  const comps = compsRes.data || [];
  const sigs = sigsRes.data || [];
  const names = await employeeNames([...comps, ...sigs].map((r) => r.employee_id));

  return stops.map((stop) => {
    const isCurrent = stop.id === lot.current_activity_flow_node_id;
    const rows = isCurrent
      ? sigs.filter((s) => s.activity_flow_node_id === stop.id && s.entry_kind === 'operation')
      : comps.filter((c) => c.activity_flow_node_id === stop.id);
    return {
      node_id: stop.id,
      label: stop.label,
      activity_type: stop.activity_type,
      done: done.has(stop.id) && !isCurrent,
      current: isCurrent,
      entries: rows.map((r) => ({
        employee_name: names[r.employee_id]?.full_name || null,
        good_qty: toNumber(r.good_qty),
        scrap_qty: toNumber(r.scrap_qty),
        at: r.signed_at || r.completed_at,
      })),
    };
  });
}

async function loadKioskLot(workCenterId, rawLotNumber) {
  const lotNumber = await normalizeLotNumberInput(rawLotNumber);
  if (!lotNumber) throw httpError('Enter the lot card number');
  if (!LOT_NUMBER_RE.test(lotNumber)) {
    throw httpError('Enter the full lot card number: 2 letters or digits, then 3 digits (e.g. AB123)');
  }

  const { data: row, error } = await supabase
    .from('production_lots')
    .select('id')
    .eq('lot_number', lotNumber)
    .maybeSingle();
  if (error) throw error;
  if (!row) throw httpError(`Lot ${lotNumber} was not found`, 404);

  const lot = await getLotById(row.id);

  const { data: node, error: nErr } = lot.current_activity_flow_node_id
    ? await supabase
        .from('activity_flow_nodes')
        .select('id, label, activity_type, work_center_id')
        .eq('id', lot.current_activity_flow_node_id)
        .maybeSingle()
    : { data: null, error: null };
  if (nErr) throw nErr;

  let blocker = LOT_BLOCKERS[lot.status] || null;
  if (!blocker && !node) blocker = 'This lot has no next operation.';
  if (!blocker && node.work_center_id !== workCenterId) {
    let where = 'another work center';
    if (node.work_center_id) {
      const { data: wc } = await supabase
        .from('work_centers')
        .select('code, name')
        .eq('id', node.work_center_id)
        .maybeSingle();
      if (wc) where = `${wc.code} — ${wc.name}`;
    } else if (node.activity_type === 'outsource') {
      where = 'outsourcing';
    }
    blocker = `This lot's next operation (${node.label}) is at ${where}, not here.`;
  }

  let opCard = null;
  if (node) {
    const { data: op, error: oErr } = await supabase
      .from('production_op_cards')
      .select('id, status, target_quantity, good_qty, scrap_qty')
      .eq('production_lot_id', lot.id)
      .eq('activity_flow_node_id', node.id)
      .in('status', OPEN_OP_CARD_STATUSES)
      .maybeSingle();
    if (oErr) throw oErr;
    opCard = op || null;
  }

  const target = opCard ? toNumber(opCard.target_quantity) : toNumber(lot.quantity);
  const doneGood = opCard ? toNumber(opCard.good_qty) : 0;
  const doneScrap = opCard ? toNumber(opCard.scrap_qty) : 0;
  const remaining = Math.max(0, target - doneGood - doneScrap);
  if (!blocker && remaining <= QTY_EPSILON) blocker = 'Every piece on this operation is already entered.';

  const { data: lastComp, error: lcErr } = await supabase
    .from('production_lot_op_completions')
    .select('activity_flow_node_id, good_qty')
    .eq('production_lot_id', lot.id)
    .order('completed_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (lcErr) throw lcErr;
  let previousOp = null;
  if (lastComp) {
    const { data: prevNode } = await supabase
      .from('activity_flow_nodes')
      .select('label')
      .eq('id', lastComp.activity_flow_node_id)
      .maybeSingle();
    previousOp = { label: prevNode?.label || 'Previous operation', good_qty: toNumber(lastComp.good_qty) };
  }

  return {
    lot: {
      id: lot.id,
      lot_number: lot.lot_number,
      status: lot.status,
      master_record_id: lot.master_record_id,
      component_label: lot.component_label,
      quantity: toNumber(lot.quantity),
      scrap_qty: toNumber(lot.scrap_qty),
      card_number: lot.card_number,
      production_card_id: lot.production_card_id,
    },
    operation: node
      ? {
          node_id: node.id,
          label: node.label,
          activity_type: node.activity_type,
          is_inspection: isInspectionType(node.activity_type),
        }
      : null,
    op_card: opCard ? { id: opCard.id, status: opCard.status } : null,
    target,
    done_good: doneGood,
    done_scrap: doneScrap,
    remaining,
    must_enter_whole_lot: !opCard,
    previous_op: previousOp,
    timeline: await buildTimeline(lot),
    can_enter: !blocker,
    blocker,
  };
}

// ---------------------------------------------------------------------------
// First-op jobs ("Start new lot")
// ---------------------------------------------------------------------------

async function listFirstOpJobs(workCenterId) {
  const today = plantDate(0);
  const cards = [];

  const { data: campaign, error: cErr } = await supabase
    .from('production_campaigns')
    .select('id')
    .eq('work_center_id', workCenterId)
    .eq('status', 'active')
    .maybeSingle();
  if (cErr) throw cErr;

  if (campaign) {
    const { data: campCards, error } = await supabase
      .from('production_cards')
      .select('*')
      .eq('campaign_id', campaign.id)
      .in('status', OPEN_CARD_STATUSES)
      .order('day_index', { ascending: true })
      .order('work_date', { ascending: true });
    if (error) throw error;
    // Only unfinished daily cards that are due; later days unlock once their date arrives.
    for (const c of campCards || []) {
      if (String(c.work_date || '').slice(0, 10) <= today) cards.push({ ...c, ahead_of_plan: false });
    }
  }

  const { data: legacy, error: lErr } = await supabase
    .from('production_cards')
    .select('*')
    .eq('work_center_id', workCenterId)
    .is('campaign_id', null)
    .in('status', OPEN_CARD_STATUSES)
    .lte('work_date', today)
    .order('work_date', { ascending: true })
    .limit(20);
  if (lErr) throw lErr;
  for (const c of legacy || []) cards.push({ ...c, ahead_of_plan: false });

  const firstNodeByVersion = new Map();
  const jobs = [];
  for (const card of cards) {
    if (!card.activity_flow_version_id) continue;
    if (!firstNodeByVersion.has(card.activity_flow_version_id)) {
      firstNodeByVersion.set(
        card.activity_flow_version_id,
        await resolveFirstSchedulableNode(card.activity_flow_version_id)
      );
    }
    const firstNode = firstNodeByVersion.get(card.activity_flow_version_id);
    const onFirstOp =
      !card.current_activity_flow_node_id ||
      (firstNode && card.current_activity_flow_node_id === firstNode.id);
    if (!onFirstOp) continue;
    jobs.push({ card, nodeId: card.current_activity_flow_node_id || firstNode?.id || null });
  }
  if (!jobs.length) return [];

  const recordIds = [...new Set(jobs.map((j) => j.card.master_record_id).filter(Boolean))];
  const nodeIds = [...new Set(jobs.map((j) => j.nodeId).filter(Boolean))];
  const [{ data: lookups }, { data: nodes }] = await Promise.all([
    recordIds.length
      ? supabase.from('v_master_lookup').select('record_id, label').in('record_id', recordIds)
      : Promise.resolve({ data: [] }),
    nodeIds.length
      ? supabase.from('activity_flow_nodes').select('id, label, activity_type').in('id', nodeIds)
      : Promise.resolve({ data: [] }),
  ]);
  const labelById = Object.fromEntries((lookups || []).map((l) => [l.record_id, l.label]));
  const nodeById = Object.fromEntries((nodes || []).map((n) => [n.id, n]));
  const { resolveComponentItemName } = require('./salesInvoiceEngine');
  const names = Object.fromEntries(
    await Promise.all(
      recordIds.map(async (id) => [id, await resolveComponentItemName(id).catch(() => null)])
    )
  );

  return jobs
    .map(({ card, nodeId }) => {
      const goal = toNumber(card.target_quantity) + toNumber(card.overdue_quantity);
      const good = toNumber(card.total_good_produced);
      const node = nodeById[nodeId];
      const componentNumber = labelById[card.master_record_id] || null;
      return {
        production_card_id: card.id,
        status: card.status,
        card_number: card.card_number || null,
        master_record_id: card.master_record_id,
        component_number: componentNumber,
        component_name: names[card.master_record_id] || null,
        component_label: names[card.master_record_id] || componentNumber || 'Component',
        operation_node_id: nodeId,
        operation_label: node?.label || 'First operation',
        is_inspection: isInspectionType(node?.activity_type),
        is_campaign: !!card.campaign_id,
        work_date: card.work_date,
        goal,
        good,
        remaining: Math.max(0, goal - good),
      };
    })
    .filter((job) => job.remaining > QTY_EPSILON);
}

/** First-operation cards make lots only at the kiosk, by the worker who did the job. */
async function assertNotKioskJob(cardId) {
  const { data: card, error } = await supabase
    .from('production_cards')
    .select('id, activity_flow_version_id, current_activity_flow_node_id')
    .eq('id', cardId)
    .maybeSingle();
  if (error) throw error;
  if (!card?.activity_flow_version_id) return;
  const firstNode = await resolveFirstSchedulableNode(card.activity_flow_version_id);
  const onFirstOp =
    !card.current_activity_flow_node_id ||
    (firstNode && card.current_activity_flow_node_id === firstNode.id);
  if (onFirstOp) {
    throw httpError(
      'Workers enter this daily commitment at the lot card kiosk with their punching code; that prints the lot card.',
      409
    );
  }
}

const BLOCKED_LOT_STATUSES = new Set(Object.keys(LOT_BLOCKERS));

/** My Today: lots waiting for an operation here. Inspections are left to the kiosk. */
async function listIncomingJobs(workCenterId) {
  const { listIncomingOpCardsForWorkCenter } = require('./productionOpCardEngine');
  const ops = (await listIncomingOpCardsForWorkCenter(workCenterId)).filter(
    (op) =>
      op.current_node_type &&
      !isInspectionType(op.current_node_type) &&
      !BLOCKED_LOT_STATUSES.has(op.lot_status)
  );
  return ops.map((op) => {
    const target = toNumber(op.target_quantity);
    const done = toNumber(op.good_qty) + toNumber(op.scrap_qty);
    return {
      op_card_id: op.id,
      op_card_number: op.op_card_number || null,
      parent_card_number: op.parent_card_number || null,
      lot_number: op.lot_number,
      component_label: op.component_label || null,
      operation_label: op.current_node_label || 'Operation',
      status: op.status,
      target,
      good: toNumber(op.good_qty),
      remaining: Math.max(0, target - done),
    };
  });
}

/** Lot operations and inspections are recorded only at the kiosk. */
async function assertNotKioskOpCard(opCardId) {
  const { data: op, error } = await supabase
    .from('production_op_cards')
    .select('id, production_lot_id')
    .eq('id', opCardId)
    .maybeSingle();
  if (error) throw error;
  if (op?.production_lot_id) {
    throw httpError(
      'Lot operations and inspections are entered by the worker at the lot card kiosk with their punching code.',
      409
    );
  }
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

function entryHash(fields) {
  const canonical = [
    fields.prev_hash || '',
    fields.production_lot_id,
    fields.lot_number,
    fields.entry_kind,
    fields.activity_flow_node_id || '',
    fields.work_center_id,
    fields.employee_id,
    fields.kiosk_manager_id || '',
    fields.good_qty,
    fields.scrap_qty,
    fields.signed_at,
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

async function signEntry(fields) {
  const { data: prev, error: pErr } = await supabase
    .from('lot_card_signatures')
    .select('entry_hash')
    .eq('production_lot_id', fields.production_lot_id)
    .order('signed_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (pErr) throw pErr;

  const row = {
    ...fields,
    signed_at: fields.signed_at || new Date().toISOString(),
    prev_hash: prev?.entry_hash || null,
  };
  row.entry_hash = entryHash(row);

  const { data, error } = await supabase.from('lot_card_signatures').insert(row).select('*').single();
  if (error) throw error;
  return data;
}

/** Recompute the hash chain for a lot; returns the first broken signature id, if any. */
async function verifyLotSignatureChain(lotId) {
  const { data, error } = await supabase
    .from('lot_card_signatures')
    .select('*')
    .eq('production_lot_id', lotId)
    .order('signed_at', { ascending: true });
  if (error) throw error;
  let prevHash = null;
  for (const sig of data || []) {
    if ((sig.prev_hash || null) !== prevHash) return { ok: false, broken_at: sig.id };
    const expected = entryHash({
      ...sig,
      good_qty: toNumber(sig.good_qty),
      scrap_qty: toNumber(sig.scrap_qty),
      signed_at: new Date(sig.signed_at).toISOString(),
    });
    if (expected !== sig.entry_hash) return { ok: false, broken_at: sig.id };
    prevHash = sig.entry_hash;
  }
  return { ok: true, count: (data || []).length };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/** A lot parked (staged) at this op is moved to in process before it can be completed. */
async function ensureLotInProcess(lotId) {
  const { data: lotRow, error } = await supabase
    .from('production_lots')
    .select('id, status')
    .eq('id', lotId)
    .single();
  if (error) throw error;
  if (lotRow.status !== 'staged') return;
  const { error: upErr } = await supabase
    .from('production_lots')
    .update({ status: 'in_process' })
    .eq('id', lotId)
    .eq('status', 'staged');
  if (upErr) throw upErr;
}

async function recordFirstOpEntry(workCenterId, managerId, worker, body, good, scrap) {
  const jobs = await listFirstOpJobs(workCenterId);
  const job = jobs.find((j) => j.production_card_id === body.production_card_id);
  if (!job) throw httpError('This daily commitment is already met or not due here today.', 409);
  if (good < 1) throw httpError('A new lot needs at least 1 good piece.');
  if (good - job.remaining > QTY_EPSILON) {
    throw httpError(`Only ${job.remaining} piece${job.remaining === 1 ? '' : 's'} are due today on this commitment.`, 409);
  }

  // Each worker entry becomes its own lot card; the daily card stays open until the goal is met.
  const { reportProgress } = require('./productionCardEngine');
  const card = await reportProgress(
    job.production_card_id,
    { good_qty: good, scrap_qty: scrap },
    worker.employeeId,
    { isManager: true, mintEachEntry: true }
  );
  const lot = card?.lot || card?.advance?.lot || null;
  if (!lot) throw httpError('No lot card was created — this job card is not on its first operation.', 409);

  const signature = await signEntry({
    production_lot_id: lot.id,
    lot_number: lot.lot_number,
    entry_kind: 'first_op',
    activity_flow_node_id: lot.activity_flow_node_id || job.operation_node_id,
    operation_label: job.operation_label,
    work_center_id: workCenterId,
    employee_id: worker.employeeId,
    kiosk_manager_id: managerId,
    attendance_record_id: worker.attendanceId,
    production_card_id: job.production_card_id,
    production_op_card_id: null,
    good_qty: good,
    scrap_qty: scrap,
  });

  const goodSoFar = toNumber(card?.total_good_produced ?? job.good + good);
  const print = await lotCardLine(lot, lot.activity_flow_node_id);

  return {
    new_lot: true,
    completed_operation: true,
    signature,
    lot: {
      id: lot.id,
      lot_number: lot.lot_number,
      quantity: toNumber(lot.quantity),
      component_label: job.component_label,
      component_number: job.component_number,
      next_operation_label: lot.current_node_label || null,
    },
    operation_label: job.operation_label,
    production_card_id: job.production_card_id,
    goal: job.goal,
    good_so_far: goodSoFar,
    due_left: Math.max(0, job.goal - goodSoFar),
    print: {
      card_operations: print.card_operations || [],
      card_line: print.card_line || null,
    },
  };
}

async function recordLotEntry(workCenterId, managerId, worker, body, good, scrap, extraSig = {}, preloaded = null) {
  const info = preloaded || (await loadKioskLot(workCenterId, body.lot_number));
  if (!info.can_enter) throw httpError(info.blocker, 409);

  const entered = good + scrap;
  if (entered - info.remaining > QTY_EPSILON) {
    throw httpError(
      `Only ${info.remaining} piece${info.remaining === 1 ? '' : 's'} left on this operation (good + rejected).`,
      409
    );
  }
  if (info.must_enter_whole_lot && Math.abs(entered - info.remaining) > QTY_EPSILON) {
    throw httpError(`Enter the whole lot here: good + rejected must equal ${info.remaining}.`, 409);
  }

  const lotId = info.lot.id;
  const nodeId = info.operation.node_id;
  const { startOpCard } = require('./productionOpCardEngine');
  let completed = false;
  let advance = null;

  if (info.op_card) {
    if (info.op_card.status === 'READY') {
      await startOpCard(info.op_card.id, worker.employeeId, { isManager: true });
    }
    const newGood = info.done_good + good;
    const newScrap = info.done_scrap + scrap;
    if (newGood + newScrap >= info.target - QTY_EPSILON) {
      await ensureLotInProcess(lotId);
      advance = await completeLotOp(
        lotId,
        { good_qty: newGood, scrap_qty: newScrap },
        worker.employeeId,
        { isManager: true }
      );
      completed = true;
    } else {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from('production_op_cards')
        .update({
          good_qty: newGood,
          scrap_qty: newScrap,
          status: 'RUNNING',
          updated_at: now,
        })
        .eq('id', info.op_card.id);
      if (error) throw error;
    }
  } else {
    await ensureLotInProcess(lotId);
    advance = await completeLotOp(
      lotId,
      { good_qty: good, scrap_qty: scrap },
      worker.employeeId,
      { isManager: true }
    );
    completed = true;
  }

  const signature = await signEntry({
    production_lot_id: lotId,
    lot_number: info.lot.lot_number,
    entry_kind: 'operation',
    activity_flow_node_id: nodeId,
    operation_label: info.operation.label,
    work_center_id: workCenterId,
    employee_id: worker.employeeId,
    kiosk_manager_id: managerId,
    attendance_record_id: worker.attendanceId,
    production_card_id: info.lot.production_card_id || null,
    production_op_card_id: info.op_card?.id || null,
    good_qty: good,
    scrap_qty: scrap,
    ...extraSig,
  });

  let nextLabel = null;
  if (completed && advance?.lot?.current_activity_flow_node_id) {
    const { data: next } = await supabase
      .from('activity_flow_nodes')
      .select('label')
      .eq('id', advance.lot.current_activity_flow_node_id)
      .maybeSingle();
    nextLabel = next?.label || null;
  }

  let print = null;
  if (completed) {
    const freshLot = await getLotById(lotId);
    const line = await lotCardLine(freshLot, nodeId);
    print = { card_operations: line.card_operations || [], card_line: line.card_line || null };
  }

  return {
    new_lot: false,
    print,
    completed_operation: completed,
    signature,
    lot: {
      id: lotId,
      lot_number: info.lot.lot_number,
      quantity: toNumber(advance?.lot?.quantity ?? info.lot.quantity),
      component_label: info.lot.component_label,
      next_operation_label: completed
        ? advance?.ready_for_dispatch
          ? 'Ready for dispatch'
          : nextLabel
        : info.operation.label,
    },
    operation_label: info.operation.label,
    remaining_after: completed ? 0 : Math.max(0, info.remaining - good - scrap),
    production_card_id: info.lot.production_card_id || null,
  };
}

async function recordEntry(workCenterId, managerId, body = {}) {
  const worker = verifyWorkerToken(body.worker_token, workCenterId, managerId);
  const good = parsePieces(body.good_qty, 'Good quantity');
  const scrap = parsePieces(body.scrap_qty, 'Rejected quantity');
  if (good + scrap <= 0) throw httpError('Enter the good or rejected quantity');

  const result = body.production_card_id
    ? await recordFirstOpEntry(workCenterId, managerId, worker, body, good, scrap)
    : await recordLotEntry(workCenterId, managerId, worker, body, good, scrap);

  const names = await employeeNames([worker.employeeId]);
  return { ...result, employee: names[worker.employeeId] || null };
}

async function voidEntry(workCenterId, managerId, signatureId, reason = '') {
  const { data: sig, error } = await supabase
    .from('lot_card_signatures')
    .select('*')
    .eq('id', signatureId)
    .maybeSingle();
  if (error) throw error;
  if (!sig || sig.work_center_id !== workCenterId) throw httpError('Entry not found', 404);
  if (sig.voided_at) throw httpError('This entry is already undone', 409);
  if (Date.now() - new Date(sig.signed_at).getTime() > VOID_WINDOW_MS) {
    throw httpError('Entries can only be undone within 10 minutes of signing', 409);
  }

  const cannotUndo = httpError(
    'This entry already moved the lot on, so it cannot be undone here. Ask a supervisor to correct it.',
    409
  );
  if (sig.entry_kind !== 'operation' || !sig.production_op_card_id) throw cannotUndo;

  const { data: latest } = await supabase
    .from('lot_card_signatures')
    .select('id')
    .eq('production_lot_id', sig.production_lot_id)
    .is('voided_at', null)
    .order('signed_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest?.id !== sig.id) throw httpError('Only the latest entry on a lot can be undone', 409);

  const { data: op, error: opErr } = await supabase
    .from('production_op_cards')
    .select('id, status, good_qty, scrap_qty, production_lot_id, activity_flow_node_id')
    .eq('id', sig.production_op_card_id)
    .maybeSingle();
  if (opErr) throw opErr;
  if (!op || !OPEN_OP_CARD_STATUSES.includes(op.status)) throw cannotUndo;

  const now = new Date().toISOString();
  const { error: upErr } = await supabase
    .from('production_op_cards')
    .update({
      good_qty: Math.max(0, toNumber(op.good_qty) - toNumber(sig.good_qty)),
      scrap_qty: Math.max(0, toNumber(op.scrap_qty) - toNumber(sig.scrap_qty)),
      updated_at: now,
    })
    .eq('id', op.id);
  if (upErr) throw upErr;

  const { data: voided, error: vErr } = await supabase
    .from('lot_card_signatures')
    .update({ voided_by: managerId, voided_at: now, void_reason: String(reason || '').slice(0, 300) || null })
    .eq('id', sig.id)
    .select('*')
    .single();
  if (vErr) throw vErr;

  if (sig.goal_qty != null) {
    const { signatureWorkDate, trySyncKioskEfficiency } = require('./kioskEfficiencySync');
    await trySyncKioskEfficiency({
      employeeId: sig.employee_id,
      workCenterId: sig.work_center_id,
      workDate: await signatureWorkDate(sig),
      actorId: managerId,
    });
  }
  return voided;
}

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

async function listRecentEntries(workCenterId, limit = 5) {
  const { data, error } = await supabase
    .from('lot_card_signatures')
    .select(
      'id, lot_number, entry_kind, operation_label, employee_id, good_qty, scrap_qty, signed_at, voided_at'
    )
    .eq('work_center_id', workCenterId)
    .order('signed_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  const names = await employeeNames((data || []).map((r) => r.employee_id));
  return (data || []).map((r) => ({
    ...r,
    good_qty: toNumber(r.good_qty),
    scrap_qty: toNumber(r.scrap_qty),
    employee_name: names[r.employee_id]?.full_name || null,
    employee_code: names[r.employee_id]?.employee_code || null,
    can_undo:
      !r.voided_at &&
      r.entry_kind === 'operation' &&
      Date.now() - new Date(r.signed_at).getTime() <= VOID_WINDOW_MS,
  }));
}

async function getKioskBoard(workCenterId) {
  const { getWCCommand } = require('./productionCampaignEngine');
  const { workCenterToday } = require('./kioskProductionEngine');
  const [cmd, recent, settings, wcToday] = await Promise.all([
    getWCCommand(workCenterId),
    listRecentEntries(workCenterId, 5),
    getKioskSettings(),
    workCenterToday(workCenterId),
  ]);
  const todayCard = cmd.today_card || null;
  return {
    work_center: cmd.work_center
      ? { id: cmd.work_center.id, code: cmd.work_center.code, name: cmd.work_center.name }
      : null,
    efficiency_index_pct: toNumber(cmd.efficiency_index_pct),
    today_good_qty: toNumber(cmd.today_good_qty),
    today_goal_qty: toNumber(cmd.today_goal_qty),
    ops_completed_today: toNumber(cmd.ops_completed_today),
    has_active:
      (!!todayCard && todayCard.status !== 'COMPLETED') || (cmd.incoming_ops || []).length > 0,
    recent,
    settings,
    wc_today: wcToday,
  };
}

module.exports = {
  plantDate,
  isInspectionType,
  employeeNames,
  signEntry,
  recordLotEntry,
  identifyWorker,
  findEmployeeByCode,
  verifyWorkerToken,
  loadKioskLot,
  listFirstOpJobs,
  assertNotKioskJob,
  listIncomingJobs,
  assertNotKioskOpCard,
  recordEntry,
  voidEntry,
  listRecentEntries,
  getKioskBoard,
  verifyLotSignatureChain,
};
