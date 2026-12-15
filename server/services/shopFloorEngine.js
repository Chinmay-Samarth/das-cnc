/**
 * Shop Floor monitor: group active work centers onto floors B / G / 1 / 2 by the
 * majority Location of their machines, and attach currently RUNNING cards.
 *
 * Floor is always derived from machines — never stored. Tile positions (percent of
 * the canvas) live in shop_floor_layout.
 */

const { getDb } = require('../lib/db');

const supabase = getDb();

const LOCATION_TO_FLOOR = {
  Basement: 'B',
  'Ground Floor': 'G',
  '1st Floor': '1',
  '2nd Floor': '2',
};

/** Building order, lowest first — used for tie-breaks and the unplaced tray. */
const FLOOR_ORDER = ['B', 'G', '1', '2'];
const FLOOR_LABELS = {
  B: 'Basement',
  G: 'Ground Floor',
  1: '1st Floor',
  2: '2nd Floor',
};

let cachedLocationFieldId = null;

function todayDateString() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.TIMEZONE || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clampPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n * 100) / 100));
}

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function locationFieldId() {
  if (cachedLocationFieldId) return cachedLocationFieldId;
  const { data, error } = await supabase
    .from('v_master_schema')
    .select('field_id')
    .eq('master_slug', 'machine')
    .eq('field_slug', 'location')
    .maybeSingle();
  if (error) throw error;
  if (!data?.field_id) throw httpError("Machine master has no 'location' field", 500);
  cachedLocationFieldId = data.field_id;
  return cachedLocationFieldId;
}

/** Read Location for many machine records → Map<recordId, floorKey|'?'> */
async function loadMachineFloors(recordIds) {
  const map = new Map();
  if (!recordIds.length) return map;
  const fieldId = await locationFieldId();
  const { data, error } = await supabase
    .from('record_values')
    .select('record_id, value')
    .eq('field_id', fieldId)
    .in('record_id', recordIds);
  if (error) throw error;
  for (const row of data || []) {
    const raw = typeof row.value === 'object' && row.value !== null
      ? row.value.value ?? row.value
      : row.value;
    const floor = LOCATION_TO_FLOOR[String(raw || '').trim()] || null;
    if (floor) map.set(row.record_id, floor);
  }
  return map;
}

/**
 * Majority floor for a list of floor keys. Ties go to the lower floor (B < G < 1 < 2).
 * Returns null when nothing is located.
 */
function majorityFloor(floors) {
  if (!floors.length) return null;
  const counts = { B: 0, G: 0, 1: 0, 2: 0 };
  for (const f of floors) {
    if (counts[f] != null) counts[f] += 1;
  }
  let best = null;
  let bestCount = -1;
  for (const f of FLOOR_ORDER) {
    if (counts[f] > bestCount) {
      best = f;
      bestCount = counts[f];
    }
  }
  return bestCount > 0 ? best : null;
}

/** Default tile grid so new work centers don't pile on (0,0). */
function defaultPosition(index) {
  const cols = 3;
  const col = index % cols;
  const row = Math.floor(index / cols);
  return {
    pos_x: 8 + col * 30,
    pos_y: 10 + row * 28,
  };
}

async function loadLayouts() {
  const { data, error } = await supabase.from('shop_floor_layout').select('work_center_id, pos_x, pos_y');
  if (error) {
    // Table not applied yet — treat as empty so the page still loads
    if (/shop_floor_layout|schema cache|does not exist/i.test(error.message || '')) {
      return new Map();
    }
    throw error;
  }
  return new Map((data || []).map((r) => [r.work_center_id, { pos_x: r.pos_x, pos_y: r.pos_y }]));
}

/**
 * Acting managers already recorded for today — never auto-creates contingencies
 * (the board path does that; the monitor must stay read-only).
 */
async function loadActingManagers(workCenterIds, workDate) {
  const map = new Map();
  if (!workCenterIds.length) return map;
  const { data, error } = await supabase
    .from('wc_day_contingencies')
    .select('work_center_id, acting_employee_id')
    .eq('work_date', workDate)
    .in('work_center_id', workCenterIds)
    .not('acting_employee_id', 'is', null);
  if (error) throw error;
  for (const row of data || []) {
    map.set(row.work_center_id, row.acting_employee_id);
  }
  return map;
}

async function getShopFloorState() {
  const workDate = todayDateString();

  const { data: centers, error: wcErr } = await supabase
    .from('work_centers')
    .select('id, name, code, manager_employee_id, is_active')
    .eq('is_active', true)
    .order('code', { ascending: true });
  if (wcErr) throw wcErr;

  const active = centers || [];
  const centerIds = active.map((c) => c.id);

  const [{ data: machineRows, error: mErr }, layouts, actingByWc, { data: runningRows, error: runErr }] =
    await Promise.all([
      centerIds.length
        ? supabase
            .from('work_center_machines')
            .select('work_center_id, machine_record_id, sequence')
            .in('work_center_id', centerIds)
            .order('sequence', { ascending: true })
        : Promise.resolve({ data: [] }),
      loadLayouts(),
      loadActingManagers(centerIds, workDate),
      centerIds.length
        ? supabase
            .from('production_cards')
            .select(
              'id, card_number, status, started_at, work_center_id, master_record_id, assigned_employee_id, target_quantity, overdue_quantity, total_good_produced'
            )
            .eq('status', 'RUNNING')
            .in('work_center_id', centerIds)
        : Promise.resolve({ data: [] }),
    ]);
  if (mErr) throw mErr;
  if (runErr) throw runErr;

  const machinesByWc = new Map();
  for (const row of machineRows || []) {
    if (!machinesByWc.has(row.work_center_id)) machinesByWc.set(row.work_center_id, []);
    machinesByWc.get(row.work_center_id).push(row.machine_record_id);
  }

  const allMachineIds = [...new Set((machineRows || []).map((r) => r.machine_record_id))];
  const floorByMachine = await loadMachineFloors(allMachineIds);

  // Names: managers + operators + components
  const empIds = new Set();
  const componentIds = new Set();
  for (const c of active) {
    if (c.manager_employee_id) empIds.add(c.manager_employee_id);
    const acting = actingByWc.get(c.id);
    if (acting) empIds.add(acting);
  }
  for (const card of runningRows || []) {
    if (card.assigned_employee_id) empIds.add(card.assigned_employee_id);
    if (card.master_record_id) componentIds.add(card.master_record_id);
  }

  const [{ data: employees }, { data: lookups }] = await Promise.all([
    empIds.size
      ? supabase.from('employees').select('id, full_name, employee_code').in('id', [...empIds])
      : Promise.resolve({ data: [] }),
    componentIds.size
      ? supabase.from('v_master_lookup').select('record_id, label').in('record_id', [...componentIds])
      : Promise.resolve({ data: [] }),
  ]);
  const empById = new Map((employees || []).map((e) => [e.id, e]));
  const labelById = new Map((lookups || []).map((l) => [l.record_id, l.label]));

  const cardsByWc = new Map();
  for (const row of runningRows || []) {
    const goal = toNumber(row.target_quantity) + toNumber(row.overdue_quantity);
    const produced = toNumber(row.total_good_produced);
    const op = empById.get(row.assigned_employee_id);
    const card = {
      id: row.id,
      card_number: row.card_number,
      component_label: labelById.get(row.master_record_id) || null,
      started_at: row.started_at,
      goal,
      produced,
      remaining: Math.max(0, goal - produced),
      operator_id: row.assigned_employee_id || null,
      operator_name: op?.full_name || null,
      operator_code: op?.employee_code || null,
    };
    if (!cardsByWc.has(row.work_center_id)) cardsByWc.set(row.work_center_id, []);
    cardsByWc.get(row.work_center_id).push(card);
  }

  const floors = { B: [], G: [], 1: [], 2: [] };
  const unplaced = [];
  const indexByFloor = { B: 0, G: 0, 1: 0, 2: 0, unplaced: 0 };

  for (const wc of active) {
    const machineIds = machinesByWc.get(wc.id) || [];
    const located = machineIds.map((id) => floorByMachine.get(id)).filter(Boolean);
    const floor = majorityFloor(located);

    const actingId = actingByWc.get(wc.id) || null;
    const effectiveId = actingId || wc.manager_employee_id || null;
    const manager = empById.get(effectiveId);
    const primary = empById.get(wc.manager_employee_id);

    const saved = layouts.get(wc.id);
    const slot = floor || 'unplaced';
    const pos = saved || defaultPosition(indexByFloor[slot]++);

    const tile = {
      id: wc.id,
      name: wc.name,
      code: wc.code,
      floor,
      machine_count: machineIds.length,
      located_machine_count: located.length,
      manager_id: effectiveId,
      manager_name: manager?.full_name || null,
      manager_code: manager?.employee_code || null,
      acting: Boolean(actingId),
      primary_manager_name: primary?.full_name || null,
      pos_x: clampPercent(pos.pos_x),
      pos_y: clampPercent(pos.pos_y),
      position_saved: Boolean(saved),
      running: cardsByWc.get(wc.id) || [],
    };

    if (floor) floors[floor].push(tile);
    else unplaced.push(tile);
  }

  return {
    work_date: workDate,
    floors: FLOOR_ORDER.map((key) => ({
      key,
      label: FLOOR_LABELS[key],
      work_centers: floors[key],
    })),
    unplaced,
    generated_at: new Date().toISOString(),
  };
}

async function saveShopFloorPosition(workCenterId, posX, posY) {
  if (!/^[0-9a-f-]{36}$/i.test(String(workCenterId || ''))) {
    throw httpError('Invalid work center id');
  }
  const { data: wc, error: wcErr } = await supabase
    .from('work_centers')
    .select('id')
    .eq('id', workCenterId)
    .maybeSingle();
  if (wcErr) throw wcErr;
  if (!wc) throw httpError('Work center not found', 404);

  const row = {
    work_center_id: workCenterId,
    pos_x: clampPercent(posX),
    pos_y: clampPercent(posY),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from('shop_floor_layout')
    .upsert(row, { onConflict: 'work_center_id' })
    .select('work_center_id, pos_x, pos_y, updated_at')
    .single();
  if (error) {
    if (/shop_floor_layout|schema cache|does not exist/i.test(error.message || '')) {
      throw httpError(
        'shop_floor_layout table is missing — apply migration 20261215_shop_floor_layout.sql',
        503
      );
    }
    throw error;
  }
  return data;
}

module.exports = {
  FLOOR_ORDER,
  FLOOR_LABELS,
  LOCATION_TO_FLOOR,
  majorityFloor,
  getShopFloorState,
  saveShopFloorPosition,
};
