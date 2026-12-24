const { getDb } = require('../lib/db');
const { isValidUUID, validateMachineRecord } = require('./workCenterEngine');

const supabase = getDb();

const COMPONENT_MASTER_SLUG = 'component';
const MAX_CYCLE_TIME_SECONDS = 24 * 60 * 60;

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function componentMasterId() {
  const { data, error } = await supabase
    .from('masters')
    .select('id')
    .eq('slug', COMPONENT_MASTER_SLUG)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError("Component master (slug 'component') not found", 404);
  return data.id;
}

async function labelsFor(recordIds) {
  const ids = [...new Set((recordIds || []).filter(Boolean))];
  if (!ids.length) return {};
  const { data, error } = await supabase
    .from('v_master_lookup')
    .select('record_id, label')
    .in('record_id', ids);
  if (error) throw error;
  return Object.fromEntries((data || []).map((r) => [r.record_id, r.label]));
}

function parseCycleTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw httpError('Cycle time must be more than 0 seconds');
  if (n > MAX_CYCLE_TIME_SECONDS) throw httpError('Cycle time must be at most 24 hours');
  return Math.round(n * 100) / 100;
}

async function listCycleTimes(machineRecordId) {
  await validateMachineRecord(machineRecordId);
  const { data, error } = await supabase
    .from('machine_component_cycle_times')
    .select('id, component_record_id, cycle_time_seconds, sequence, updated_at')
    .eq('machine_record_id', machineRecordId)
    .order('sequence', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  const labels = await labelsFor((data || []).map((r) => r.component_record_id));
  return (data || []).map((r) => ({
    id: r.id,
    component_record_id: r.component_record_id,
    component_label: labels[r.component_record_id] || null,
    cycle_time_seconds: Number(r.cycle_time_seconds),
    sequence: r.sequence,
    updated_at: r.updated_at,
  }));
}

/** Replace the machine's component list; list order becomes `sequence`. */
async function setCycleTimes(machineRecordId, rows, actorEmployeeId = null) {
  await validateMachineRecord(machineRecordId);
  if (!Array.isArray(rows)) throw httpError('rows must be a list');

  const seen = new Set();
  const clean = [];
  for (const row of rows) {
    const componentId = String(row?.component_record_id || '').trim();
    if (!isValidUUID(componentId)) throw httpError('Invalid component_record_id');
    if (seen.has(componentId)) continue;
    seen.add(componentId);
    clean.push({ component_record_id: componentId, cycle_time_seconds: parseCycleTime(row.cycle_time_seconds) });
  }

  if (clean.length) {
    const masterId = await componentMasterId();
    const { data: found, error } = await supabase
      .from('master_records')
      .select('id')
      .eq('master_id', masterId)
      .in('id', clean.map((r) => r.component_record_id));
    if (error) throw error;
    if ((found || []).length !== clean.length) throw httpError('One or more components were not found', 404);
  }

  const { data: current, error: curErr } = await supabase
    .from('machine_component_cycle_times')
    .select('id, component_record_id')
    .eq('machine_record_id', machineRecordId);
  if (curErr) throw curErr;

  const removeIds = (current || []).filter((r) => !seen.has(r.component_record_id)).map((r) => r.id);
  if (removeIds.length) {
    const { error } = await supabase.from('machine_component_cycle_times').delete().in('id', removeIds);
    if (error) throw error;
  }

  if (clean.length) {
    const now = new Date().toISOString();
    const { error } = await supabase.from('machine_component_cycle_times').upsert(
      clean.map((r, i) => ({
        machine_record_id: machineRecordId,
        component_record_id: r.component_record_id,
        cycle_time_seconds: r.cycle_time_seconds,
        sequence: i + 1,
        updated_by: actorEmployeeId || null,
        updated_at: now,
      })),
      { onConflict: 'machine_record_id,component_record_id' }
    );
    if (error) throw error;
  }

  return listCycleTimes(machineRecordId);
}

/** Cycle time for one machine + component pair, or null when none is set. */
async function getCycleTime(machineRecordId, componentRecordId) {
  const { data, error } = await supabase
    .from('machine_component_cycle_times')
    .select('cycle_time_seconds')
    .eq('machine_record_id', machineRecordId)
    .eq('component_record_id', componentRecordId)
    .maybeSingle();
  if (error) throw error;
  return data ? Number(data.cycle_time_seconds) : null;
}

/** Every cycle-time row for the given machines. */
async function listCycleTimesForMachines(machineRecordIds) {
  const ids = [...new Set((machineRecordIds || []).filter(Boolean))];
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from('machine_component_cycle_times')
    .select('machine_record_id, component_record_id, cycle_time_seconds, sequence')
    .in('machine_record_id', ids)
    .order('sequence', { ascending: true });
  if (error) throw error;
  return (data || []).map((r) => ({ ...r, cycle_time_seconds: Number(r.cycle_time_seconds) }));
}

module.exports = {
  COMPONENT_MASTER_SLUG,
  listCycleTimes,
  setCycleTimes,
  getCycleTime,
  listCycleTimesForMachines,
  labelsFor,
};
