const { getDb } = require('../lib/db');
const { syncStockFromLedger } = require('./backflushEngine');
const { emitInventoryUpdated } = require('../socket/emitter');
const { triggerReorderAlertEvaluation } = require('./reorderAlertEngine');

const supabase = getDb();

const OPENING_REASON = 'opening_stock';
const PLANT_TZ = 'Asia/Kolkata';
const PLANT_UTC_OFFSET = '+05:30';

/**
 * Raw material takes a monthly opening stock (physical count dated to the 1st of the month).
 * Finished components keep a one-off initial setup. No per-step WIP either way.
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

/** Current month in plant time; its opening is stamped at 00:00 on the 1st. */
function currentPeriod(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PLANT_TZ,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  const startDate = `${year}-${month}-01`;
  const start = new Date(`${startDate}T00:00:00${PLANT_UTC_OFFSET}`);
  const label = new Intl.DateTimeFormat('en-IN', {
    timeZone: PLANT_TZ,
    month: 'long',
    year: 'numeric',
  }).format(start);
  return { period: `${year}-${month}`, startDate, start, label };
}

function plantDateLabel(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: PLANT_TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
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

/**
 * Monthly view: book stock is everything posted before the 1st; this month's counts are
 * the opening_stock entries stamped exactly at the period start.
 */
function summarizeMonth(entries, period) {
  const startMs = period.start.getTime();
  const at = (e) => new Date(e.created_at).getTime();
  const unlotted = entries.filter((e) => !e.lot_number);
  const counts = unlotted.filter((e) => e.reason === OPENING_REASON && at(e) === startMs);
  const book = sumQty(unlotted.filter((e) => at(e) < startMs));
  const last = counts[counts.length - 1] || null;
  return {
    period: period.period,
    period_label: period.label,
    period_start: period.startDate,
    book_opening_qty: book,
    opening_qty: roundQty(book + sumQty(counts)),
    unlotted_on_hand: sumQty(unlotted),
    total_on_hand: sumQty(entries),
    is_set: counts.length > 0,
    last_set_at: null,
    last_note: last?.note || null,
  };
}

function summarizeFor(cfg, entries) {
  return cfg.monthly ? summarizeMonth(entries, currentPeriod()) : summarize(entries);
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
    ...summarizeFor(cfg, entries),
  };
}

/**
 * Set the opening quantity for an item's unlotted stock.
 * Posts the difference from the current opening as an `opening_stock` ledger entry,
 * so receipts and consumption already on the ledger are preserved.
 * Raw material: the entry is dated to 00:00 on the 1st of the current month, so the
 * counted quantity becomes the balance at month start and this month's movements apply on top.
 */
async function setOpeningStock({ itemCategory, masterRecordId, quantity, note, user }) {
  const cfg = categoryConfig(itemCategory);
  const record = await assertMasterRecord(itemCategory, masterRecordId);

  const target = Number(quantity);
  if (quantity === '' || quantity == null || !Number.isFinite(target) || target < 0) {
    throw httpError('Quantity must be zero or a positive number');
  }
  if (cfg.integer && !Number.isInteger(target)) {
    throw httpError('Component quantity must be a whole number');
  }

  const period = cfg.monthly ? currentPeriod() : null;
  const entries = await loadLedger(itemCategory, masterRecordId);
  const before = period ? summarizeMonth(entries, period) : summarize(entries);
  const delta = roundQty(target - before.opening_qty);

  // A monthly count equal to book stock is still recorded so the month shows as counted.
  if (Math.abs(delta) < 0.0001 && (!period || before.is_set)) {
    return { changed: false, ...(await getOpeningStock({ itemCategory, masterRecordId })) };
  }
  if (before.unlotted_on_hand + delta < -0.0001) {
    const consumed = roundQty(Math.max(0, before.opening_qty - before.unlotted_on_hand));
    throw httpError(
      period
        ? `Opening stock cannot be below ${consumed} — that much has been consumed since ${plantDateLabel(period.start)}`
        : `Opening quantity cannot be below ${consumed} — that much has already been consumed`,
      409
    );
  }

  const unit = await loadUnit(itemCategory, masterRecordId);
  const who = user?.employee_code || user?.sub || 'admin';
  const extra = String(note || '').trim().slice(0, 200);
  const summary = period
    ? `Opening stock ${period.label} counted by ${who} on ${plantDateLabel()}: ${target} ${unit} (book ${before.book_opening_qty})`
    : `Initial setup by ${who}: opening ${before.opening_qty} → ${target} ${unit}`;
  const { error: ledErr } = await supabase.from('inventory_ledger').insert({
    item_category: itemCategory,
    master_record_id: masterRecordId,
    lot_number: null,
    change_qty: delta,
    reason: OPENING_REASON,
    reference_id: isValidUUID(user?.sub) ? user.sub : null,
    note: `${summary}${extra ? ` · ${extra}` : ''}`,
    ...(period ? { created_at: period.start.toISOString() } : {}),
  });
  if (ledErr) throw ledErr;

  const synced = await syncStockFromLedger(itemCategory, masterRecordId, null);
  if (synced?.id) {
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
      lot_number: null,
    });
  } catch {
    /* socket optional */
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
