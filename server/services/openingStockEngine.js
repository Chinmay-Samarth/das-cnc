const { getDb } = require('../lib/db');
const { syncStockFromLedger } = require('./backflushEngine');
const { emitInventoryUpdated } = require('../socket/emitter');
const { triggerReorderAlertEvaluation } = require('./reorderAlertEngine');

const supabase = getDb();

const OPENING_REASON = 'opening_stock';
const PLANT_TZ = 'Asia/Kolkata';
const PLANT_UTC_OFFSET = '+05:30';

/**
 * Raw material takes a monthly opening stock that overrides all of its stock (every lot).
 * Finished components keep a one-off initial setup on unlotted stock. No per-step WIP either way.
 */
const OPENING_CATEGORIES = {
  raw_material: { masterSlug: 'raw-material', defaultUnit: 'kg', integer: false, monthly: true },
  component: { masterSlug: 'component', defaultUnit: 'nos', integer: true, monthly: false },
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

function roundQty(value) {
  return Math.round(toNumber(value) * 10000) / 10000;
}

function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(str || ''));
}

function categoryConfig(itemCategory) {
  const cfg = OPENING_CATEGORIES[itemCategory];
  if (!cfg) throw httpError('Opening stock is only available for raw material and components');
  return cfg;
}

function sumQty(entries) {
  return roundQty(entries.reduce((s, e) => s + toNumber(e.change_qty), 0));
}

/** Current month in plant time. */
function currentPeriod(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year').value);
  const month = Number(parts.find((p) => p.type === 'month').value);
  const ymd = (y, m) => `${y}-${String(m).padStart(2, '0')}-01`;
  const startDate = ymd(year, month);
  const start = new Date(`${startDate}T00:00:00${PLANT_UTC_OFFSET}`);
  const end = new Date(
    `${month === 12 ? ymd(year + 1, 1) : ymd(year, month + 1)}T00:00:00${PLANT_UTC_OFFSET}`
  );
  const label = new Intl.DateTimeFormat('en-IN', {
    timeZone: PLANT_TZ,
    month: 'long',
    year: 'numeric',
  }).format(start);
  return { period: startDate.slice(0, 7), startDate, start, end, label };
}

async function assertMasterRecord(itemCategory, masterRecordId) {
  if (!isValidUUID(masterRecordId)) throw httpError('Invalid record id');
  const cfg = categoryConfig(itemCategory);

  const { data, error } = await supabase
    .from('v_master_lookup')
    .select('record_id, label, master_slug')
    .eq('record_id', masterRecordId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Record not found', 404);
  if (data.master_slug !== cfg.masterSlug) {
    throw httpError(`Record is not a ${itemCategory.replace('_', ' ')}`);
  }
  return data;
}

async function loadLedger(itemCategory, masterRecordId) {
  const { data, error } = await supabase
    .from('inventory_ledger')
    .select('change_qty, reason, lot_number, note, created_at')
    .eq('item_category', itemCategory)
    .eq('master_record_id', masterRecordId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

async function loadUnit(itemCategory, masterRecordId) {
  const { data, error } = await supabase
    .from('inventory_stock')
    .select('unit')
    .eq('item_category', itemCategory)
    .eq('master_record_id', masterRecordId)
    .not('unit', 'is', null)
    .limit(1);
  if (error) throw error;
  return data?.[0]?.unit || categoryConfig(itemCategory).defaultUnit;
}

function summarize(entries) {
  const unlotted = entries.filter((e) => !e.lot_number);
  const opening = unlotted.filter((e) => e.reason === OPENING_REASON);
  const last = opening[opening.length - 1] || null;
  return {
    opening_qty: sumQty(opening),
    unlotted_on_hand: sumQty(unlotted),
    total_on_hand: sumQty(entries),
    is_set: opening.length > 0,
    last_set_at: last?.created_at || null,
    last_note: last?.note || null,
  };
}

/** Non-zero balance per lot, for lots that the override has to clear. */
function lotBalances(entries) {
  const byLot = new Map();
  for (const e of entries) {
    if (!e.lot_number) continue;
    byLot.set(e.lot_number, (byLot.get(e.lot_number) || 0) + toNumber(e.change_qty));
  }
  return [...byLot]
    .map(([lot_number, qty]) => ({ lot_number, qty: roundQty(qty) }))
    .filter((l) => Math.abs(l.qty) >= 0.0001);
}

/**
 * Monthly view: the opening is the latest unlotted opening_stock entry posted this month,
 * and its quantity is the total balance (all lots) right after it was posted.
 */
function summarizeMonth(entries, period) {
  const at = (e) => new Date(e.created_at).getTime();
  const startMs = period.start.getTime();
  const endMs = period.end.getTime();
  const counts = entries.filter(
    (e) => !e.lot_number && e.reason === OPENING_REASON && at(e) >= startMs && at(e) < endMs
  );
  const last = counts[counts.length - 1] || null;
  const lots = lotBalances(entries);
  return {
    period: period.period,
    period_label: period.label,
    period_start: period.startDate,
    opening_qty: last ? sumQty(entries.filter((e) => at(e) <= at(last))) : null,
    unlotted_on_hand: sumQty(entries.filter((e) => !e.lot_number)),
    lot_on_hand: sumQty(lots.map((l) => ({ change_qty: l.qty }))),
    lot_count: lots.length,
    total_on_hand: sumQty(entries),
    is_set: Boolean(last),
    last_set_at: last?.created_at || null,
    last_note: last?.note || null,
  };
}

async function getOpeningStock({ itemCategory, masterRecordId }) {
  const cfg = categoryConfig(itemCategory);
  await assertMasterRecord(itemCategory, masterRecordId);
  const [entries, unit] = await Promise.all([
    loadLedger(itemCategory, masterRecordId),
    loadUnit(itemCategory, masterRecordId),
  ]);
  return {
    item_category: itemCategory,
    master_record_id: masterRecordId,
    unit,
    integer_only: cfg.integer,
    monthly: cfg.monthly,
    ...(cfg.monthly ? summarizeMonth(entries, currentPeriod()) : summarize(entries)),
  };
}

function parseTarget(cfg, quantity) {
  const target = Number(quantity);
  if (quantity === '' || quantity == null || !Number.isFinite(target) || target < 0) {
    throw httpError('Quantity must be zero or a positive number');
  }
  if (cfg.integer && !Number.isInteger(target)) {
    throw httpError('Component quantity must be a whole number');
  }
  return target;
}

/**
 * Component initial setup: posts the difference from the current opening total as an
 * `opening_stock` entry, so receipts and consumption already on the ledger are preserved.
 */
async function buildInitialSetupRows({ itemCategory, masterRecordId, target, who, unit, extra }) {
  const before = summarize(await loadLedger(itemCategory, masterRecordId));
  const delta = roundQty(target - before.opening_qty);
  if (Math.abs(delta) < 0.0001) return [];
  if (before.unlotted_on_hand + delta < -0.0001) {
    const consumed = roundQty(Math.max(0, before.opening_qty - before.unlotted_on_hand));
    throw httpError(
      `Opening quantity cannot be below ${consumed} — that much has already been consumed`,
      409
    );
  }
  return [{
    lot_number: null,
    change_qty: delta,
    note: `Initial setup by ${who}: opening ${before.opening_qty} → ${target} ${unit}${extra}`,
  }];
}

/**
 * Raw material monthly opening: overrides stock so the item's total on hand equals the
 * counted quantity. Every lot balance is cleared and the full count sits on unlotted stock,
 * which is what production backflush consumes.
 */
async function buildMonthlyOverrideRows({ itemCategory, masterRecordId, target, who, unit, extra }) {
  const period = currentPeriod();
  const entries = await loadLedger(itemCategory, masterRecordId);
  const before = summarizeMonth(entries, period);
  const lots = lotBalances(entries);
  const delta = roundQty(target - before.unlotted_on_hand);

  if (before.is_set && !lots.length && Math.abs(delta) < 0.0001) return [];

  const label = `Opening stock ${period.label}`;
  const lotRows = lots.map((l) => ({
    lot_number: l.lot_number,
    change_qty: -l.qty,
    note: `${label} by ${who}: lot cleared (was ${l.qty} ${unit})`,
  }));
  return [
    ...lotRows,
    {
      lot_number: null,
      change_qty: delta,
      note: `${label} by ${who}: ${target} ${unit} (was ${before.total_on_hand} ${unit})${extra}`,
    },
  ];
}

async function setOpeningStock({ itemCategory, masterRecordId, quantity, note, user }) {
  const cfg = categoryConfig(itemCategory);
  const record = await assertMasterRecord(itemCategory, masterRecordId);
  const target = parseTarget(cfg, quantity);

  const unit = await loadUnit(itemCategory, masterRecordId);
  const who = user?.employee_code || user?.sub || 'admin';
  const extraText = String(note || '').trim().slice(0, 200);
  const extra = extraText ? ` · ${extraText}` : '';
  const build = cfg.monthly ? buildMonthlyOverrideRows : buildInitialSetupRows;
  const rows = await build({ itemCategory, masterRecordId, target, who, unit, extra });

  if (!rows.length) {
    return { changed: false, ...(await getOpeningStock({ itemCategory, masterRecordId })) };
  }

  // One shared timestamp keeps the lot clears and the unlotted count together in the ledger.
  const postedAt = new Date().toISOString();
  const referenceId = isValidUUID(user?.sub) ? user.sub : null;
  const { error: ledErr } = await supabase.from('inventory_ledger').insert(
    rows.map((r) => ({
      item_category: itemCategory,
      master_record_id: masterRecordId,
      lot_number: r.lot_number,
      change_qty: r.change_qty,
      reason: OPENING_REASON,
      reference_id: referenceId,
      note: r.note,
      created_at: postedAt,
    }))
  );
  if (ledErr) throw ledErr;

  for (const r of rows) {
    const synced = await syncStockFromLedger(itemCategory, masterRecordId, r.lot_number);
    if (!r.lot_number && synced?.id) {
      await supabase.from('inventory_stock').update({ unit }).eq('id', synced.id).is('unit', null);
    }
    try {
      emitInventoryUpdated({
        action: 'opening_stock',
        stockId: synced?.id || null,
        itemCategory,
        masterRecordId,
        item_category: itemCategory,
        master_record_id: masterRecordId,
        lot_number: r.lot_number,
      });
    } catch {
      /* socket optional */
    }
  }
  triggerReorderAlertEvaluation();

  return {
    changed: true,
    label: record.label,
    ...(await getOpeningStock({ itemCategory, masterRecordId })),
  };
}

module.exports = {
  OPENING_REASON,
  OPENING_CATEGORIES,
  getOpeningStock,
  setOpeningStock,
};
