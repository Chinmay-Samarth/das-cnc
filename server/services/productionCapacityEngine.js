function parseDateOnly(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) throw new Error('Invalid date format (YYYY-MM-DD)');
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function toDateString(date) {
  return date.toISOString().slice(0, 10);
}

/** Mon–Sat working days (UTC). */
function listWorkingDays(fromStr, toStr) {
  const start = parseDateOnly(fromStr);
  const end = parseDateOnly(toStr);
  if (end < start) return [];
  const days = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    if (cursor.getUTCDay() !== 0) days.push(toDateString(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function clampHoursPerDay(hours) {
  const h = toNumber(hours) || 9;
  return Math.min(10, Math.max(8, h));
}

/**
 * Split a campaign's target into daily commitments of `dailyGoal` pieces (last day takes the rest).
 */
function estimateCampaignCapacity({ targetQuantity, dailyGoal }) {
  const target = toNumber(targetQuantity);
  const perDay = Math.floor(toNumber(dailyGoal));

  if (!(target > 0)) {
    return { error: 'target_quantity must be > 0', totalHours: 0, productionDays: 0, dailyPlan: [] };
  }
  if (!(perDay > 0)) {
    return { error: 'Set a daily goal for this component', totalHours: 0, productionDays: 0, dailyPlan: [] };
  }

  const dailyPlan = [];
  let remaining = target;
  while (remaining > 0) {
    const dayQty = Math.min(remaining, perDay);
    dailyPlan.push({ day_index: dailyPlan.length + 1, committed_qty: dayQty });
    remaining = Math.round((remaining - dayQty) * 10000) / 10000;
  }

  return {
    error: null,
    totalHours: 0,
    productionDays: dailyPlan.length,
    pcsPerFullDay: perDay,
    dailyPlan,
  };
}

/** Starting point for the daily goal slider: spread the demand evenly over the horizon's working days. */
function suggestDailyGoal(targetQuantity, workingDays) {
  const target = toNumber(targetQuantity);
  if (!(target > 0)) return 1;
  return Math.max(1, Math.ceil(target / Math.max(1, toNumber(workingDays))));
}

function addMonths(dateStr, months) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).slice(0, 10));
  if (!m) throw new Error('Invalid date');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + months, Number(m[3])));
  return d.toISOString().slice(0, 10);
}

function nextHorizonWindow(horizonEnd, months = 5) {
  const clamped = Math.min(6, Math.max(4, months));
  const start = addMonths(horizonEnd, 0);
  const endDate = new Date(`${start}T00:00:00.000Z`);
  endDate.setUTCDate(endDate.getUTCDate() + 1);
  const nextStart = endDate.toISOString().slice(0, 10);
  const nextEnd = addMonths(nextStart, clamped);
  return { horizon_start: nextStart, horizon_end: nextEnd };
}

function scheduleCommitmentDates(fromStr, nDays) {
  const end = new Date(`${fromStr}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + Math.max(nDays * 2, 30));
  const working = listWorkingDays(fromStr, end.toISOString().slice(0, 10));
  return working.slice(0, nDays);
}

/**
 * Advance by n working days (Mon–Sat). n=0 returns fromStr.
 * After n production days starting on fromStr, the next start is addDaysWorking(fromStr, n).
 */
function addDaysWorking(fromStr, nWorkingDays) {
  const n = Math.max(0, Math.floor(toNumber(nWorkingDays)));
  if (n === 0) return String(fromStr).slice(0, 10);
  const dates = scheduleCommitmentDates(fromStr, n + 1);
  return dates[Math.min(n, dates.length - 1)] || String(fromStr).slice(0, 10);
}

module.exports = {
  toNumber,
  clampHoursPerDay,
  estimateCampaignCapacity,
  suggestDailyGoal,
  addMonths,
  nextHorizonWindow,
  scheduleCommitmentDates,
  listWorkingDays,
  addDaysWorking,
  parseDateOnly,
  toDateString,
};
