const { getDb } = require('../lib/db');
const { syncStockFromLedger } = require('./backflushEngine');
const { emitInventoryUpdated } = require('../socket/emitter');
const { triggerReorderAlertEvaluation } = require('./reorderAlertEngine');

const supabase = getDb();

const OPENING_REASON = 'opening_stock';

/** Initial setup is limited to raw material and finished components (no per-step WIP). */
const OPENING_CATEGORIES = {
  raw_material: { masterSlug: 'raw-material', defaultUnit: 'kg', integer: false },
  component: { masterSlug: 'component', defaultUnit: 'nos', integer: true },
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
  if (!cfg) throw httpError('Initial setup is only available for raw material and components');
  return cfg;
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
    opening_qty: roundQty(opening.reduce((s, e) => s + toNumber(e.change_qty), 0)),
    unlotted_on_hand: roundQty(unlotted.reduce((s, e) => s + toNumber(e.change_qty), 0)),
    total_on_hand: roundQty(entries.reduce((s, e) => s + toNumber(e.change_qty), 0)),
    is_set: opening.length > 0,
    last_set_at: last?.created_at || null,
    last_note: last?.note || null,
  };
}

async function getOpeningStock({ itemCategory, masterRecordId }) {
  await assertMasterRecord(itemCategory, masterRecordId);
  const [entries, unit] = await Promise.all([
    loadLedger(itemCategory, masterRecordId),
    loadUnit(itemCategory, masterRecordId),
  ]);
  return {
    item_category: itemCategory,
    master_record_id: masterRecordId,
    unit,
    integer_only: categoryConfig(itemCategory).integer,
    ...summarize(entries),
  };
}

/**
 * Set the opening (initial setup) quantity for an item's unlotted stock.
 * Posts the difference from the current opening total as an `opening_stock` ledger entry,
 * so receipts and consumption already on the ledger are preserved.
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

  const entries = await loadLedger(itemCategory, masterRecordId);
  const before = summarize(entries);
  const delta = roundQty(target - before.opening_qty);

  if (Math.abs(delta) < 0.0001) {
    return { changed: false, ...(await getOpeningStock({ itemCategory, masterRecordId })) };
  }
  if (before.unlotted_on_hand + delta < -0.0001) {
    const consumed = roundQty(before.opening_qty - before.unlotted_on_hand);
    throw httpError(
      `Opening quantity cannot be below ${roundQty(Math.max(0, consumed))} — that much has already been consumed`,
      409
    );
  }

  const unit = await loadUnit(itemCategory, masterRecordId);
  const who = user?.employee_code || user?.sub || 'admin';
  const extra = String(note || '').trim().slice(0, 200);
  const { error: ledErr } = await supabase.from('inventory_ledger').insert({
    item_category: itemCategory,
    master_record_id: masterRecordId,
    lot_number: null,
    change_qty: delta,
    reason: OPENING_REASON,
    reference_id: isValidUUID(user?.sub) ? user.sub : null,
    note: `Initial setup by ${who}: opening ${before.opening_qty} → ${target} ${unit}${extra ? ` · ${extra}` : ''}`,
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
