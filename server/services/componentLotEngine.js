const { getDb } = require('../lib/db');
const { getMasterSchema, findField } = require('./girnItemResolver');
const { getCategoryConfig } = require('../config/girnCategoryConfig');

const supabase = getDb();

async function getMasterId(slug) {
  const { data, error } = await supabase
    .from('masters')
    .select('id')
    .eq('slug', slug)
    .eq('is_active', true)
    .single();

  if (error) throw error;
  return data.id;
}

async function getRecordCode(masterRecordId) {
  const { data: lookup } = await supabase
    .from('v_master_lookup')
    .select('label, master_slug')
    .eq('record_id', masterRecordId)
    .maybeSingle();

  if (!lookup) return 'COMP';

  const cfg = getCategoryConfig(
    Object.entries(require('../config/girnCategoryConfig').GIRN_CATEGORIES)
      .find(([, c]) => c.masterSlug === lookup.master_slug)?.[0] || 'component'
  );

  const masterId = await getMasterId(cfg.masterSlug || 'component');
  const sections = await getMasterSchema(masterId);
  const codeField = findField(sections, cfg.codeFieldMatchers);

  if (!codeField) {
    return String(lookup.label || 'COMP').replace(/\s+/g, '-').slice(0, 20);
  }

  const { data: valueRow } = await supabase
    .from('record_values')
    .select('value')
    .eq('record_id', masterRecordId)
    .eq('field_id', codeField.field.id)
    .maybeSingle();

  return valueRow?.value || lookup.label || 'COMP';
}

async function nextLotSequence(masterRecordId, lotDate) {
  const { data: existing } = await supabase
    .from('component_lot_sequences')
    .select('last_seq')
    .eq('master_record_id', masterRecordId)
    .eq('lot_date', lotDate)
    .maybeSingle();

  const nextSeq = (existing?.last_seq || 0) + 1;

  const { error } = await supabase.from('component_lot_sequences').upsert(
    {
      master_record_id: masterRecordId,
      lot_date: lotDate,
      last_seq: nextSeq,
    },
    { onConflict: 'master_record_id,lot_date' }
  );

  if (error) throw error;
  return nextSeq;
}

async function generateComponentLotNumber(masterRecordId, date = new Date()) {
  const code = await getRecordCode(masterRecordId);
  const lotDate = date.toISOString().slice(0, 10);
  const yyyymmdd = lotDate.replace(/-/g, '');
  const seq = await nextLotSequence(masterRecordId, lotDate);
  const safeCode = String(code).replace(/[^A-Za-z0-9-]/g, '-').slice(0, 30);
  return `LOT-${safeCode}-${yyyymmdd}-${String(seq).padStart(4, '0')}`;
}

/** Next production lot card number, e.g. AB123 (see next_lot_number() for rollover). */
async function generateProductionLotNumber() {
  const { data, error } = await supabase.rpc('next_lot_number');
  if (error) throw error;
  if (!data) throw new Error('Lot number series is not initialised');
  return String(data);
}

async function getLotNumberSeries() {
  const { data, error } = await supabase
    .from('lot_number_series')
    .select('prefix, next_value, updated_at')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  return data || { prefix: 'AA', next_value: 1, updated_at: null };
}

async function updateLotNumberSeries({ prefix, next_value: nextValue } = {}) {
  const patch = { updated_at: new Date().toISOString() };
  if (prefix !== undefined) {
    const p = String(prefix || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2}$/.test(p)) {
      const err = new Error('Prefix must be exactly 2 letters or digits (e.g. AB)');
      err.status = 400;
      throw err;
    }
    patch.prefix = p;
  }
  if (nextValue !== undefined) {
    const n = Number(nextValue);
    if (!Number.isInteger(n) || n < 1 || n > 999) {
      const err = new Error('Next number must be a whole number from 1 to 999');
      err.status = 400;
      throw err;
    }
    const series = await getLotNumberSeries();
    const { data: clash, error: clashErr } = await supabase
      .from('production_lots')
      .select('lot_number')
      .eq('lot_number', formatLotNumber(patch.prefix || series.prefix, n))
      .maybeSingle();
    if (clashErr) throw clashErr;
    if (clash) {
      const err = new Error(`Lot ${clash.lot_number} already exists — pick a higher number`);
      err.status = 409;
      throw err;
    }
    patch.next_value = n;
  }
  const { data, error } = await supabase
    .from('lot_number_series')
    .update(patch)
    .eq('id', 1)
    .select('prefix, next_value, updated_at')
    .single();
  if (error) throw error;
  return data;
}

/** Production lot card numbers: 2 letters/digits + 3 digits, e.g. AB123. */
const LOT_NUMBER_RE = /^[A-Z0-9]{2}\d{3}$/;

function formatLotNumber(prefix, value) {
  return `${prefix}${String(value).padStart(3, '0')}`;
}

/** Normalise what a worker types into a stored lot number: " ab 123 " → "AB123". */
async function normalizeLotNumberInput(raw) {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

async function assignLotToGirnItem(itemId, masterRecordId) {
  const lotNumber = await generateComponentLotNumber(masterRecordId);

  const { data, error } = await supabase
    .from('girn_items')
    .update({ lot_number: lotNumber })
    .eq('id', itemId)
    .select('lot_number')
    .single();

  if (error) throw error;
  return data.lot_number;
}

module.exports = {
  generateComponentLotNumber,
  generateProductionLotNumber,
  getLotNumberSeries,
  updateLotNumberSeries,
  normalizeLotNumberInput,
  LOT_NUMBER_RE,
  assignLotToGirnItem,
};
