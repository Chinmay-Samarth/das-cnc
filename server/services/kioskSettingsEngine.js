const { getDb } = require('../lib/db');

const supabase = getDb();
const PLANT_TZ = 'Asia/Kolkata';

const DEFAULT_SETTINGS = {
  good_min_pct: 80,
  ok_min_pct: 50,
  punch_out_grace_minutes: 30,
  open_break_cap_minutes: 60,
};

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function plantDate(offsetDays = 0) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + offsetDays * 86400000));
}

function normalizeSettings(row) {
  const s = { ...DEFAULT_SETTINGS, ...(row || {}) };
  return {
    good_min_pct: Number(s.good_min_pct),
    ok_min_pct: Number(s.ok_min_pct),
    punch_out_grace_minutes: Number(s.punch_out_grace_minutes),
    open_break_cap_minutes: Number(s.open_break_cap_minutes),
  };
}

async function getKioskSettings() {
  const { data, error } = await supabase.from('kiosk_settings').select('*').eq('id', 1).maybeSingle();
  if (error) throw error;
  return normalizeSettings(data);
}

function parseIntInRange(value, label, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(`${label} must be between ${min} and ${max}`);
  return Math.round(n);
}

async function updateKioskSettings(patch = {}) {
  const current = await getKioskSettings();
  const next = { ...current };
  if (patch.good_min_pct !== undefined) next.good_min_pct = parseIntInRange(patch.good_min_pct, 'Good from', 1, 200);
  if (patch.ok_min_pct !== undefined) next.ok_min_pct = parseIntInRange(patch.ok_min_pct, 'Steady from', 0, 199);
  if (patch.punch_out_grace_minutes !== undefined) {
    next.punch_out_grace_minutes = parseIntInRange(patch.punch_out_grace_minutes, 'Punch-out grace', 0, 720);
  }
  if (patch.open_break_cap_minutes !== undefined) {
    next.open_break_cap_minutes = parseIntInRange(patch.open_break_cap_minutes, 'Open lunch cap', 0, 480);
  }
  if (next.ok_min_pct >= next.good_min_pct) {
    throw httpError('"Steady" must start below "On track"');
  }
  const { data, error } = await supabase
    .from('kiosk_settings')
    .upsert({ id: 1, ...next, updated_at: new Date().toISOString() })
    .select('*')
    .single();
  if (error) throw error;
  return normalizeSettings(data);
}

/**
 * The worker's current shift attendance: an open punch (today or a night shift from yesterday),
 * otherwise today's closed record so punch-out grace can be applied.
 */
async function loadShiftAttendance(employeeId) {
  const { data, error } = await supabase
    .from('attendance_records')
    .select('id, shift_date, punched_in_at, punched_out_at, break_punch_out, break_punch_in')
    .eq('employee_id', employeeId)
    .in('shift_date', [plantDate(0), plantDate(-1)])
    .not('punched_in_at', 'is', null)
    .order('shift_date', { ascending: false });
  if (error) throw error;
  const rows = data || [];
  return rows.find((r) => !r.punched_out_at) || rows.find((r) => r.shift_date === plantDate(0)) || null;
}

module.exports = {
  DEFAULT_SETTINGS,
  plantDate,
  getKioskSettings,
  updateKioskSettings,
  loadShiftAttendance,
};
