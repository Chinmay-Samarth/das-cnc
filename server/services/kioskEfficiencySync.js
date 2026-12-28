const { getDb } = require('../lib/db');
const { efficiencyFor } = require('./kioskWorkWindow');

const supabase = getDb();

const PLANT_TZ = 'Asia/Kolkata';
const PLANT_UTC_OFFSET = '+05:30';
/** worker_efficiency_entries rows written here start with this, so they can be told apart from manager entries. */
const KIOSK_NOTE_PREFIX = 'Lot card kiosk';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function plantDateOf(value) {
  const d = value ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function addDays(ymd, delta) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

async function shiftDates(attendanceIds) {
  const ids = [...new Set(attendanceIds.filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('attendance_records')
      .select('id, shift_date')
      .in('id', ids.slice(i, i + 200));
    if (error) throw error;
    for (const r of data || []) out[r.id] = String(r.shift_date).slice(0, 10);
  }
  return out;
}

/**
 * Work date of a measured signature: the attendance shift date for live kiosk entries
 * (so night shifts stay on one day), otherwise the plant date the work window started.
 */
function workDateOf(sig, shiftDateById) {
  return (
    (sig.attendance_record_id && shiftDateById[sig.attendance_record_id]) ||
    plantDateOf(sig.window_start || sig.signed_at)
  );
}

/** Work date for a signature row as returned by signEntry / voidEntry. */
async function signatureWorkDate(sig) {
  const byId = await shiftDates([sig?.attendance_record_id]);
  return workDateOf(sig || {}, byId);
}

/**
 * Recompute one employee's efficiency at a work center for one work date from their
 * non-voided measured lot card entries (kiosk + manual) and store it in worker_efficiency_entries.
 * efficiency = total good / total goal across the day's entries.
 */
async function syncKioskEfficiency({ employeeId, workCenterId, workDate, actorId = null }) {
  if (!employeeId || !workCenterId || !DATE_RE.test(String(workDate || ''))) return null;

  const { data: sigs, error } = await supabase
    .from('lot_card_signatures')
    .select('good_qty, goal_qty, signed_at, window_start, attendance_record_id')
    .eq('employee_id', employeeId)
    .eq('work_center_id', workCenterId)
    .is('voided_at', null)
    .not('goal_qty', 'is', null)
    .gte('signed_at', new Date(`${addDays(workDate, -1)}T00:00:00${PLANT_UTC_OFFSET}`).toISOString())
    .lt('signed_at', new Date(`${addDays(workDate, 2)}T00:00:00${PLANT_UTC_OFFSET}`).toISOString());
  if (error) throw error;

  const byId = await shiftDates((sigs || []).map((s) => s.attendance_record_id));
  const day = (sigs || []).filter((s) => workDateOf(s, byId) === workDate && toNumber(s.goal_qty) > 0);
  const good = day.reduce((s, r) => s + toNumber(r.good_qty), 0);
  const goal = day.reduce((s, r) => s + toNumber(r.goal_qty), 0);
  const pct = efficiencyFor(good, goal);

  const { data: existing, error: exErr } = await supabase
    .from('worker_efficiency_entries')
    .select('id, notes')
    .eq('work_center_id', workCenterId)
    .eq('employee_id', employeeId)
    .eq('work_date', workDate)
    .maybeSingle();
  if (exErr) throw exErr;

  if (pct == null) {
    if (existing && String(existing.notes || '').startsWith(KIOSK_NOTE_PREFIX)) {
      const { error: delErr } = await supabase.from('worker_efficiency_entries').delete().eq('id', existing.id);
      if (delErr) throw delErr;
    }
    return null;
  }

  const { data, error: upErr } = await supabase
    .from('worker_efficiency_entries')
    .upsert(
      {
        work_center_id: workCenterId,
        work_date: workDate,
        employee_id: employeeId,
        efficiency_pct: pct,
        notes: `${KIOSK_NOTE_PREFIX}: ${good} good of ${goal} goal across ${day.length} entr${day.length === 1 ? 'y' : 'ies'}`,
        entered_by: actorId,
      },
      { onConflict: 'work_center_id,work_date,employee_id' }
    )
    .select('*')
    .single();
  if (upErr) throw upErr;
  return data;
}

/** Same as syncKioskEfficiency but never throws; a failed sync must not undo a signed entry. */
async function trySyncKioskEfficiency(args) {
  try {
    return await syncKioskEfficiency(args);
  } catch (err) {
    console.error('Kiosk efficiency sync failed:', err.message);
    return null;
  }
}

/**
 * Recompute every employee/work center/day that has measured lot card entries.
 * Optional { from, to } (YYYY-MM-DD) limit by signed date.
 */
async function backfillKioskEfficiency({ from = null, to = null, dryRun = false } = {}) {
  const pageSize = 1000;
  const sigs = [];
  for (let offset = 0; ; offset += pageSize) {
    let query = supabase
      .from('lot_card_signatures')
      .select('employee_id, work_center_id, kiosk_manager_id, signed_at, window_start, attendance_record_id')
      .is('voided_at', null)
      .not('goal_qty', 'is', null)
      .order('signed_at', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (from) query = query.gte('signed_at', new Date(`${from}T00:00:00${PLANT_UTC_OFFSET}`).toISOString());
    if (to) query = query.lt('signed_at', new Date(`${addDays(to, 1)}T00:00:00${PLANT_UTC_OFFSET}`).toISOString());
    const { data, error } = await query;
    if (error) throw error;
    sigs.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }

  const byId = await shiftDates(sigs.map((s) => s.attendance_record_id));
  const keys = new Map();
  for (const s of sigs) {
    const workDate = workDateOf(s, byId);
    if (!workDate || !s.employee_id || !s.work_center_id) continue;
    const key = `${s.employee_id}|${s.work_center_id}|${workDate}`;
    keys.set(key, { employeeId: s.employee_id, workCenterId: s.work_center_id, workDate, actorId: s.kiosk_manager_id || null });
  }

  const results = [];
  for (const args of keys.values()) {
    if (dryRun) {
      results.push({ ...args, efficiency_pct: null });
      continue;
    }
    const row = await syncKioskEfficiency(args);
    results.push({ ...args, efficiency_pct: row?.efficiency_pct ?? null });
  }
  return { days: results.length, results };
}

module.exports = {
  KIOSK_NOTE_PREFIX,
  signatureWorkDate,
  syncKioskEfficiency,
  trySyncKioskEfficiency,
  backfillKioskEfficiency,
};
