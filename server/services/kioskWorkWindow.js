const PLANT_UTC_OFFSET = '+05:30';
const GROUP_WINDOW_MS = 15 * 60 * 1000;

/** attendance_records times are plant-local without a zone (e.g. "2026-12-24 09:20:00"). */
function parsePlantTime(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const s = String(value).trim();
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  const d = new Date(hasZone ? s : `${s.replace(' ', 'T')}${PLANT_UTC_OFFSET}`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function plantClock(date) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/**
 * Worked time for one kiosk entry.
 *
 * attendance: { punched_in_at, punched_out_at, break_punch_out, break_punch_in } (plant-local strings)
 * workerEntries: this worker's non-voided signatures since punch-in: { signed_at, machine_record_id, window_start }
 * machineEntries: non-voided signatures on this machine by other workers: { signed_at, employee_name }
 *
 * Returns { ok: true, window_start, window_end, worked_seconds, break_seconds, grouped }
 *      or { ok: false, blocker }.
 */
function computeWorkWindow({
  now = new Date(),
  attendance,
  machineId = null,
  workerEntries = [],
  machineEntries = [],
  graceMinutes = 30,
  openBreakCapMinutes = 60,
}) {
  const nowDate = toDate(now);
  const punchIn = parsePlantTime(attendance?.punched_in_at);
  if (!punchIn) return { ok: false, blocker: 'Punch in on the biometric first.' };

  let end = nowDate;
  const punchOut = parsePlantTime(attendance?.punched_out_at);
  if (punchOut) {
    if (nowDate - punchOut > graceMinutes * 60 * 1000) {
      return {
        ok: false,
        blocker: `You punched out at ${plantClock(punchOut)}. Lot cards can be signed up to ${graceMinutes} minutes after punch-out; ask your manager.`,
      };
    }
    end = punchOut;
  }

  const entries = workerEntries
    .map((e) => ({ ...e, signedAt: toDate(e.signed_at), windowStart: toDate(e.window_start) }))
    .filter((e) => e.signedAt && e.signedAt >= punchIn)
    .sort((a, b) => b.signedAt - a.signedAt);

  if (machineId) {
    const recentSame = entries.find(
      (e) => e.machine_record_id === machineId && nowDate - e.signedAt < GROUP_WINDOW_MS
    );
    if (recentSame) {
      return {
        ok: false,
        blocker: `You already signed a lot on this machine at ${plantClock(recentSame.signedAt)}.`,
      };
    }
  }

  const last = entries[0] || null;
  let start = punchIn;
  let grouped = false;
  if (last) {
    const withinGroup = nowDate - last.signedAt < GROUP_WINDOW_MS;
    if (withinGroup && last.machine_record_id && last.machine_record_id !== machineId && last.windowStart) {
      start = last.windowStart;
      grouped = true;
    } else {
      start = last.signedAt;
    }
  }
  if (start < punchIn) start = punchIn;

  if (machineId) {
    const other = machineEntries
      .map((e) => ({ ...e, signedAt: toDate(e.signed_at) }))
      .filter((e) => e.signedAt && e.signedAt > start && e.signedAt <= nowDate)
      .sort((a, b) => b.signedAt - a.signedAt)[0];
    if (other) {
      return {
        ok: false,
        blocker: `${other.employee_name || 'Another worker'} already signed on this machine at ${plantClock(other.signedAt)}. One worker per machine.`,
      };
    }
  }

  const spanMs = Math.max(0, end - start);
  let breakMs = 0;
  const breakOut = parsePlantTime(attendance?.break_punch_out);
  if (breakOut) {
    const breakIn = parsePlantTime(attendance?.break_punch_in);
    const capEnd = new Date(breakOut.getTime() + openBreakCapMinutes * 60 * 1000);
    const breakEnd = breakIn && breakIn > breakOut ? breakIn : new Date(Math.min(capEnd, end));
    const overlapStart = Math.max(start.getTime(), breakOut.getTime());
    const overlapEnd = Math.min(end.getTime(), breakEnd.getTime());
    breakMs = Math.max(0, overlapEnd - overlapStart);
  }

  return {
    ok: true,
    window_start: start.toISOString(),
    window_end: end.toISOString(),
    worked_seconds: Math.floor(Math.max(0, spanMs - breakMs) / 1000),
    break_seconds: Math.floor(breakMs / 1000),
    grouped,
  };
}

const MANUAL_SHIFT_START = '08:00:00';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Work window for a manually entered past day: the shift is taken to start at 08:00 plant time
 * and to last `hours`. Returns { ok, window_start, window_end, worked_seconds } or { ok: false, error }.
 */
function manualWorkWindow(date, hours, now = new Date()) {
  const day = String(date || '').trim();
  if (!DATE_RE.test(day)) return { ok: false, error: 'Enter the date as YYYY-MM-DD' };
  const start = new Date(`${day}T${MANUAL_SHIFT_START}${PLANT_UTC_OFFSET}`);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== day) {
    return { ok: false, error: 'Enter a real date' };
  }
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0 || h > 24) return { ok: false, error: 'Hours must be more than 0 and at most 24' };
  const workedSeconds = Math.round(h * 3600);
  const end = new Date(start.getTime() + workedSeconds * 1000);
  if (end > toDate(now)) return { ok: false, error: 'This date and hours end in the future' };
  return {
    ok: true,
    window_start: start.toISOString(),
    window_end: end.toISOString(),
    worked_seconds: workedSeconds,
  };
}

function goalFor(workedSeconds, cycleTimeSeconds) {
  const cycle = Number(cycleTimeSeconds);
  if (!(cycle > 0)) return 0;
  return Math.floor(Math.max(0, Number(workedSeconds) || 0) / cycle);
}

function efficiencyFor(good, goal) {
  if (!(goal > 0)) return null;
  return Math.round((Number(good) / goal) * 1000) / 10;
}

module.exports = {
  GROUP_WINDOW_MS,
  parsePlantTime,
  plantClock,
  computeWorkWindow,
  manualWorkWindow,
  goalFor,
  efficiencyFor,
};
