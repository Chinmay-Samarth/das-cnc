const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeWorkWindow,
  manualWorkWindow,
  goalFor,
  efficiencyFor,
  parsePlantTime,
} = require('./kioskWorkWindow');

const at = (hhmm) => new Date(`2026-12-24T${hhmm}:00+05:30`);
const attendance = { punched_in_at: '2026-12-24 08:00:00' };

test('plant-local attendance times are read as IST', () => {
  assert.equal(parsePlantTime('2026-12-24 08:00:00').toISOString(), '2026-12-24T02:30:00.000Z');
});

test('first entry runs from punch-in to now', () => {
  const r = computeWorkWindow({ now: at('12:00'), attendance, machineId: 'm1' });
  assert.equal(r.ok, true);
  assert.equal(r.worked_seconds, 4 * 3600);
  assert.equal(goalFor(r.worked_seconds, 45), 320);
});

test('no punch-in blocks', () => {
  const r = computeWorkWindow({ now: at('12:00'), attendance: {}, machineId: 'm1' });
  assert.equal(r.ok, false);
  assert.match(r.blocker, /Punch in/);
});

test('closed lunch punch is subtracted', () => {
  const r = computeWorkWindow({
    now: at('17:00'),
    attendance: { ...attendance, break_punch_out: '2026-12-24 12:30:00', break_punch_in: '2026-12-24 13:00:00' },
    machineId: 'm1',
  });
  assert.equal(r.worked_seconds, 8.5 * 3600);
});

test('open lunch with no return punch is capped', () => {
  const r = computeWorkWindow({
    now: at('17:00'),
    attendance: { ...attendance, break_punch_out: '2026-12-24 13:00:00' },
    machineId: 'm1',
    openBreakCapMinutes: 60,
  });
  assert.equal(r.worked_seconds, 8 * 3600);
});

test('later entry on a different machine after 15 min starts at the previous entry', () => {
  const r = computeWorkWindow({
    now: at('16:00'),
    attendance,
    machineId: 'm2',
    workerEntries: [{ signed_at: at('12:00'), machine_record_id: 'm1', window_start: at('08:00') }],
  });
  assert.equal(r.window_start, at('12:00').toISOString());
  assert.equal(r.worked_seconds, 4 * 3600);
});

test('second machine within 15 min reuses the same window', () => {
  const r = computeWorkWindow({
    now: at('17:10'),
    attendance,
    machineId: 'm2',
    workerEntries: [{ signed_at: at('17:00'), machine_record_id: 'm1', window_start: at('08:00') }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.grouped, true);
  assert.equal(r.window_start, at('08:00').toISOString());
});

test('same machine within 15 min is blocked', () => {
  const r = computeWorkWindow({
    now: at('17:10'),
    attendance,
    machineId: 'm1',
    workerEntries: [{ signed_at: at('17:00'), machine_record_id: 'm1', window_start: at('08:00') }],
  });
  assert.equal(r.ok, false);
});

test('another worker on the machine inside the window is blocked', () => {
  const r = computeWorkWindow({
    now: at('17:00'),
    attendance,
    machineId: 'm1',
    machineEntries: [{ signed_at: at('11:00'), employee_name: 'Ravi' }],
  });
  assert.equal(r.ok, false);
  assert.match(r.blocker, /Ravi/);
});

test('after punch-out: allowed within grace, window ends at punch-out', () => {
  const r = computeWorkWindow({
    now: at('17:20'),
    attendance: { ...attendance, punched_out_at: '2026-12-24 17:00:00' },
    machineId: 'm1',
    graceMinutes: 30,
  });
  assert.equal(r.ok, true);
  assert.equal(r.window_end, at('17:00').toISOString());
  assert.equal(r.worked_seconds, 9 * 3600);
});

test('after punch-out: blocked once grace is over', () => {
  const r = computeWorkWindow({
    now: at('17:45'),
    attendance: { ...attendance, punched_out_at: '2026-12-24 17:00:00' },
    machineId: 'm1',
    graceMinutes: 30,
  });
  assert.equal(r.ok, false);
});

test('efficiency is good / goal', () => {
  assert.equal(efficiencyFor(288, 320), 90);
  assert.equal(efficiencyFor(10, 0), null);
});

test('manual entry: shift starts 08:00 IST and lasts the entered hours', () => {
  const r = manualWorkWindow('2026-12-01', 8.5, at('12:00'));
  assert.equal(r.ok, true);
  assert.equal(r.window_start, '2026-12-01T02:30:00.000Z');
  assert.equal(r.window_end, '2026-12-01T11:00:00.000Z');
  assert.equal(r.worked_seconds, 8.5 * 3600);
  assert.equal(goalFor(r.worked_seconds, 60), 510);
});

test('manual entry rejects bad dates, bad hours and future windows', () => {
  const now = at('12:00');
  assert.equal(manualWorkWindow('01-12-2026', 8, now).ok, false);
  assert.equal(manualWorkWindow('2026-02-30', 8, now).ok, false);
  assert.equal(manualWorkWindow('2026-12-01', 0, now).ok, false);
  assert.equal(manualWorkWindow('2026-12-01', 25, now).ok, false);
  assert.equal(manualWorkWindow('2026-12-24', 8, now).ok, false);
  assert.equal(manualWorkWindow('2026-12-24', 3, now).ok, true);
});
