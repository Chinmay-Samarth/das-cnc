/**
 * Two-phase node-cron biometric attendance sync (plant timezone, default Asia/Kolkata).
 *
 * Phase 1 — Busy hours (every 2 minutes):
 *   - 07:30 – 09:30 (morning shift punch-in)
 *   - 12:30 – 14:30 (lunch punch-out / punch-in)
 *   - 18:30 – 20:30 (evening / shift handover punch-out)
 *
 * Phase 2 — Silent hours (every 15 minutes):
 *   - All remaining hours of the day
 *
 * Also retains:
 *   - Overlap lock: never runs two syncs at once
 *   - Boot catch-up: syncs once immediately after server start
 *   - DownloadInOutPunchData double-check for punch-out + lunch
 */

const cron = require('node-cron');
const { syncBiometricData, recheckInOutPunchData } = require('./biometricSync');

const TZ = process.env.TIMEZONE || 'Asia/Kolkata';

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const BUSY_INTERVAL_MIN = envInt('BIOMETRIC_BUSY_INTERVAL_MIN', 2);
const SILENT_INTERVAL_MIN = envInt('BIOMETRIC_SILENT_INTERVAL_MIN', 15);
const BUSY_INTERVAL_MS = BUSY_INTERVAL_MIN * 60_000;
const SILENT_INTERVAL_MS = SILENT_INTERVAL_MIN * 60_000;
const INOUT_RECHECK_MS = envInt('BIOMETRIC_INOUT_RECHECK_MS', 10 * 60_000);

/** Busy windows in minutes since midnight (plant local time): [startMin, endMin). */
const BUSY_WINDOWS = [
  { label: '07:30–09:30', startMin: 7 * 60 + 30, endMin: 9 * 60 + 30 },
  { label: '12:30–14:30', startMin: 12 * 60 + 30, endMin: 14 * 60 + 30 },
  { label: '18:30–20:30', startMin: 18 * 60 + 30, endMin: 20 * 60 + 30 },
];

let running = false;
let busyCronTask = null;
let silentCronTask = null;
let inoutTimer = null;
let lastStartedAt = null;
let lastFinishedAt = null;
let lastResult = null;
let lastError = null;
let lastInOutRecheck = null;
let tickCount = 0;
let loggedLastPunchError = null;

/** The device API can stay down for hours; log when it breaks and when it recovers, not every poll. */
function logLastPunchIssue(message) {
  if (message === loggedLastPunchError) return;
  if (message) {
    console.warn(`[biometric-poller] DownloadLastPunchData unavailable, using INOUT: ${message}`);
  } else {
    console.log('[biometric-poller] DownloadLastPunchData working again');
  }
  loggedLastPunchError = message;
}

function plantMinutesNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  return hour * 60 + minute;
}

function plantDateYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function isBusyHours(date = new Date()) {
  const mins = plantMinutesNow(date);
  return BUSY_WINDOWS.some((w) => mins >= w.startMin && mins < w.endMin);
}

/** Back-compat alias for callers inspecting plant/busy hours. */
function isPlantHours(date = new Date()) {
  return isBusyHours(date);
}

function currentPhase(date = new Date()) {
  return isBusyHours(date) ? 'busy' : 'silent';
}

function currentIntervalMs(date = new Date()) {
  return isBusyHours(date) ? BUSY_INTERVAL_MS : SILENT_INTERVAL_MS;
}

async function runBiometricSyncTick(reason = 'poll') {
  if (running) {
    return { skipped: true, reason: 'overlap' };
  }
  running = true;
  lastStartedAt = new Date().toISOString();
  tickCount += 1;
  try {
    const result = await syncBiometricData();
    lastResult = {
      at: new Date().toISOString(),
      reason,
      message: result?.message || null,
      punchCount: result?.punchCount ?? 0,
      retriableFailures: result?.retriableFailures ?? 0,
      cursorAdvancedTo: result?.cursorAdvancedTo ?? null,
    };
    if (lastError) console.log('[biometric-poller] sync recovered');
    lastError = null;
    logLastPunchIssue(result?.lastPunchError || null);
    if (result?.newPunches > 0 || result?.inoutChanges > 0) {
      console.log(
        `[biometric-poller] ${result.newPunches || 0} new punch(es), ` +
          `${result.inoutChanges || 0} attendance update(s) from INOUT`
      );
    }
    return result;
  } catch (err) {
    const message = err?.message || String(err);
    if (message !== lastError) {
      console.error(`[biometric-poller] sync failed (repeats suppressed until it changes): ${message}`);
    }
    lastError = message;
    throw err;
  } finally {
    lastFinishedAt = new Date().toISOString();
    running = false;
  }
}

/**
 * Double-check today's punch-out / lunch via DownloadInOutPunchData only.
 * Does not replace live LastPunchData sync.
 */
async function runInOutRecheckTick(reason = 'inout') {
  try {
    const today = plantDateYmd();
    const summary = await recheckInOutPunchData({
      fromDate: today,
      toDate: today,
      repair: true,
      lookbackDays: 3,
    });
    lastInOutRecheck = {
      at: new Date().toISOString(),
      reason,
      scanned: summary?.scanned ?? 0,
      missingOut: summary?.missingOut?.length ?? 0,
      eveningOutApplied: summary?.apply?.eveningOutApplied ?? 0,
      lunchBreakOutApplied: summary?.apply?.lunchBreakOutApplied ?? 0,
    };
    // People still inside always show as "missing out"; only real fixes are worth a log line
    const evening = summary?.apply?.eveningOutApplied || 0;
    const lunch = summary?.apply?.lunchBreakOutApplied || 0;
    if (evening > 0 || lunch > 0) {
      console.log(`[biometric-poller] INOUT check fixed ${evening} punch-out(s), ${lunch} lunch-out(s)`);
    }
    return summary;
  } catch (err) {
    console.error(`[biometric-poller] ${reason} failed:`, err?.message || err);
    lastInOutRecheck = {
      at: new Date().toISOString(),
      reason,
      error: err?.message || String(err),
    };
    return null;
  }
}

function scheduleInOutRecheck() {
  if (inoutTimer) clearTimeout(inoutTimer);
  inoutTimer = setTimeout(async () => {
    if (isBusyHours()) {
      await runInOutRecheckTick('inout-busy');
    }
    scheduleInOutRecheck();
  }, INOUT_RECHECK_MS);
  if (typeof inoutTimer.unref === 'function') inoutTimer.unref();
}

function startBiometricPoller() {
  if (busyCronTask || silentCronTask) return getBiometricPollerStatus();

  const busyExpr = `*/${BUSY_INTERVAL_MIN} * * * *`;
  const silentExpr = `*/${SILENT_INTERVAL_MIN} * * * *`;

  busyCronTask = cron.schedule(
    busyExpr,
    async () => {
      if (!isBusyHours()) return;
      try {
        await runBiometricSyncTick('busy-hours');
      } catch {
        /* logged in tick */
      }
    },
    { timezone: TZ }
  );

  silentCronTask = cron.schedule(
    silentExpr,
    async () => {
      if (isBusyHours()) return;
      try {
        await runBiometricSyncTick('silent-hours');
      } catch {
        /* logged in tick */
      }
    },
    { timezone: TZ }
  );

  console.log(
    `[biometric-poller] started two-phase node-cron (${TZ}) — ` +
      `busy (${BUSY_WINDOWS.map((w) => w.label).join(', ')}): every ${BUSY_INTERVAL_MIN} min; ` +
      `silent (remaining hours): every ${SILENT_INTERVAL_MIN} min; ` +
      `inout double-check: every ${INOUT_RECHECK_MS}ms`
  );

  // Immediate catch-up after boot.
  setTimeout(() => {
    runBiometricSyncTick('boot')
      .catch(() => {})
      .finally(() => {
        runInOutRecheckTick('inout-boot').catch(() => {});
      });
  }, 2500);

  scheduleInOutRecheck();
  return getBiometricPollerStatus();
}

function stopBiometricPoller() {
  if (busyCronTask) {
    busyCronTask.stop();
    busyCronTask = null;
  }
  if (silentCronTask) {
    silentCronTask.stop();
    silentCronTask = null;
  }
  if (inoutTimer) clearTimeout(inoutTimer);
  inoutTimer = null;
}

function getBiometricPollerStatus() {
  const busy = isBusyHours();
  return {
    running,
    phase: busy ? 'busy' : 'silent',
    busyHours: busy,
    plantHours: busy,
    busyWindows: BUSY_WINDOWS.map((w) => w.label),
    busyIntervalMin: BUSY_INTERVAL_MIN,
    silentIntervalMin: SILENT_INTERVAL_MIN,
    nextIntervalMs: currentIntervalMs(),
    inoutRecheckIntervalMs: INOUT_RECHECK_MS,
    timezone: TZ,
    tickCount,
    lastStartedAt,
    lastFinishedAt,
    lastResult,
    lastInOutRecheck,
    lastError,
  };
}

module.exports = {
  startBiometricPoller,
  stopBiometricPoller,
  runBiometricSyncTick,
  runInOutRecheckTick,
  getBiometricPollerStatus,
  isBusyHours,
  isPlantHours,
  currentPhase,
  currentIntervalMs,
  BUSY_WINDOWS,
};
