const { getDb } = require('../lib/db');
const { createSupplierFromInvoice } = require('./supplierEngine');

const supabase = getDb();

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

const {
  compactNameKey: compactSupplierKey,
  peelInvoiceNoise,
  resolveSupplierFromKnown,
} = require('../utils/compactName');

let supplierNameIndexCache = { at: 0, rows: null };

function invalidateSupplierNameIndex() {
  supplierNameIndexCache = { at: 0, rows: null };
}

async function loadSupplierNameIndex() {
  const now = Date.now();
  if (supplierNameIndexCache.rows && now - supplierNameIndexCache.at < 60_000) {
    return supplierNameIndexCache.rows;
  }
  const { data, error } = await supabase
    .from('suppliers')
    .select('id, name, GSTIN, created_at');
  if (error) throw error;
  supplierNameIndexCache = { at: now, rows: data || [] };
  return supplierNameIndexCache.rows;
}

function normalizeGstinKey(gstin) {
  return String(gstin || '')
    .replace(/\s+/g, '')
    .toUpperCase()
    .replace(/I/g, '1')
    .replace(/O/g, '0');
}

async function findSupplierByGstin(gstin) {
  if (!gstin) return null;
  const cleaned = String(gstin).replace(/\s+/g, '').toUpperCase();

  const { data, error } = await supabase
    .from('suppliers')
    .select('id, GSTIN')
    .eq('GSTIN', cleaned)
    .maybeSingle();

  if (error) throw error;
  if (data?.id) return data.id;

  // OCR often swaps I↔1 / O↔0 — match normalized key against ledger
  const want = normalizeGstinKey(cleaned);
  if (want.length < 12) return null;
  const { data: rows, error: listErr } = await supabase
    .from('suppliers')
    .select('id, GSTIN')
    .not('GSTIN', 'is', null)
    .limit(5000);
  if (listErr) throw listErr;
  const hit = (rows || []).find((row) => normalizeGstinKey(row.GSTIN) === want);
  return hit?.id ?? null;
}

/**
 * Match ledger supplier by name: case-insensitive and ignoring spaces/punctuation.
 * Falls back to unique substring / regex match (OCR glue like "INVOICEno12321").
 * If several share the same compact key, prefer GSTIN-bearing / oldest row.
 */
async function findSupplierByName(name, { fuzzy = true } = {}) {
  if (!name) return null;

  const peeled = peelInvoiceNoise(name) || String(name).trim();
  const key = compactSupplierKey(peeled) || compactSupplierKey(name);
  if (!key) return null;

  // Fast path: exact case-insensitive match (preserves spaced name).
  const { data: exact, error: exactErr } = await supabase
    .from('suppliers')
    .select('id, name, GSTIN, created_at')
    .ilike('name', peeled)
    .limit(5);
  if (exactErr) throw exactErr;
  if (exact?.length === 1) return exact[0].id;
  if (exact?.length > 1) {
    return pickCanonicalSupplier(exact).id;
  }

  const rows = await loadSupplierNameIndex();
  const matches = rows.filter((row) => compactSupplierKey(row.name) === key);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) return pickCanonicalSupplier(matches).id;
  if (!fuzzy) return null;

  const hit = resolveSupplierFromKnown(peeled, rows);
  return hit?.id ?? null;
}

function pickCanonicalSupplier(rows = []) {
  const list = [...rows];
  const hasMsPrefix = (name) => /^m\s*\/?\s*s\.?\s*/i.test(String(name || '').trim());
  const hasSpaces = (name) => /\s/.test(String(name || ''));
  list.sort((a, b) => {
    const aGst = a.GSTIN ? 1 : 0;
    const bGst = b.GSTIN ? 1 : 0;
    if (bGst !== aGst) return bGst - aGst;
    // Prefer a normal ledger name over an "M/s …" OCR variant.
    const aMs = hasMsPrefix(a.name) ? 1 : 0;
    const bMs = hasMsPrefix(b.name) ? 1 : 0;
    if (aMs !== bMs) return aMs - bMs;
    // Prefer spaced display names ("Electro Coats") over compacted OCR ("ELECTROCOATS").
    const aSp = hasSpaces(a.name) ? 1 : 0;
    const bSp = hasSpaces(b.name) ? 1 : 0;
    if (bSp !== aSp) return bSp - aSp;
    const aName = String(a.name || '');
    const bName = String(b.name || '');
    if (bName.length !== aName.length) return bName.length - aName.length;
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
    return aTime - bTime;
  });
  return list[0];
}

/** Das CNC is the buyer — never treat as an inbound supplier name. */
const OWN_COMPANY_GSTIN = '29AADCD1594JIZC';
const OWN_COMPANY_NAME_RE =
  /\bdas\s*c\s*n\s*c\b|\bdas\s*cnc\b|\bdas\s*cnc\s*(?:products?\s*)?(?:pvt|private)?\s*(?:ltd|limited)?\b/i;

function isOwnCompanyName(name) {
  return Boolean(name && OWN_COMPANY_NAME_RE.test(String(name)));
}

function isGibberishSupplierName(name) {
  const t = clean(name);
  if (!t || t.length < 4) return true;
  if (isOwnCompanyName(t)) return true;
  const letters = (t.match(/[A-Za-z]/g) || []);
  if (letters.length < 5) return true;
  const vowels = letters.filter((c) => /[aeiou]/i.test(c)).length;
  if (letters.length >= 8 && vowels / letters.length < 0.12) return true;
  const alnum = (t.match(/[A-Za-z0-9]/g) || []).length;
  if (alnum && (t.length - alnum) / t.length > 0.45) return true;
  return false;
}

function supplierIdentity(supplierData = {}) {
  let name = clean(supplierData.name || supplierData.supplier_name);
  let gstin = clean(supplierData.GSTIN || supplierData.gstin || supplierData.supplier_gstin);
  if (gstin) gstin = gstin.replace(/\s+/g, '').toUpperCase();
  if (gstin === OWN_COMPANY_GSTIN) gstin = null;
  if (isGibberishSupplierName(name) || isOwnCompanyName(name)) name = null;
  const looksLikeAddress =
    name &&
    /district|kanchee|layout|cross|peenya|industrial|fac\.|sipcot/i.test(name) &&
    !/pvt|ltd|limited|llp|company|works|enterprises/i.test(name);
  const safeName = looksLikeAddress ? null : name;
  return { name, gstin, safeName };
}

/** Match an existing ledger supplier; never creates. */
async function findExistingSupplier(supplierData = {}) {
  if (supplierData.supplier_id || supplierData.id) {
    return supplierData.supplier_id || supplierData.id;
  }

  const { gstin, safeName } = supplierIdentity(supplierData);

  if (gstin) {
    const existingByGstin = await findSupplierByGstin(gstin);
    if (existingByGstin) return existingByGstin;
  }

  if (safeName) {
    const existingByName = await findSupplierByName(safeName);
    if (existingByName) return existingByName;
  }

  return null;
}

/**
 * Resolve supplier id from OCR / form payload.
 * @param {object} supplierData
 * @param {{ createIfMissing?: boolean }} [options] — default createIfMissing=true
 *   (GIRN / legacy callers). OCR review should pass createIfMissing:false and
 *   ask the user before creating.
 */
async function ensureSupplier(supplierData = {}, options = {}) {
  const createIfMissing = options.createIfMissing !== false;
  const existing = await findExistingSupplier(supplierData);
  if (existing) return existing;

  const { gstin, safeName } = supplierIdentity(supplierData);

  if (!createIfMissing) {
    return null;
  }

  if (!safeName && !gstin) {
    throw new Error('Supplier name or GSTIN is required to create a supplier');
  }

  const created = await createSupplierFromInvoice({
    name: safeName || `Supplier ${gstin}`,
    GSTIN: gstin,
    state: clean(supplierData.state || supplierData.supplier_state),
    IFSC: clean(supplierData.IFSC || supplierData.ifsc),
    account_number: clean(supplierData.account_number),
    email: clean(supplierData.email),
    billing_address: clean(supplierData.billing_address || supplierData.supplier_billing_address),
    contact_number: clean(supplierData.contact_phone),
  });

  invalidateSupplierNameIndex();
  return created?.[0]?.id ?? null;
}

const SUPPLIER_FK_TABLES = [
  { table: 'invoices', column: 'supplier_id' },
  { table: 'girns', column: 'supplier_id' },
  { table: 'purchase_orders', column: 'supplier_id' },
  { table: 'supplier_invoice_item_aliases', column: 'supplier_id' },
  { table: 'rm_rate_history', column: 'supplier_id' },
  { table: 'outsource_shipments', column: 'supplier_id' },
  { table: 'outsource_batches', column: 'supplier_id' },
  { table: 'activity_flow_nodes', column: 'supplier_id' },
];

async function reassignSupplierFk(fromId, toId) {
  const results = [];
  for (const { table, column } of SUPPLIER_FK_TABLES) {
    try {
      const { data, error } = await supabase
        .from(table)
        .update({ [column]: toId })
        .eq(column, fromId)
        .select('id');
      if (error) {
        // Table may not exist in this deployment — skip quietly.
        if (
          /does not exist|Could not find|PGRST/i.test(String(error.message || '')) ||
          error.code === '42P01' ||
          error.code === 'PGRST205'
        ) {
          continue;
        }
        // Unique conflicts on aliases: delete losing rows instead.
        if (table === 'supplier_invoice_item_aliases' && error.code === '23505') {
          await supabase.from(table).delete().eq(column, fromId);
          results.push({ table, deleted: true });
          continue;
        }
        throw error;
      }
      results.push({ table, moved: (data || []).length });
    } catch (err) {
      if (/does not exist|Could not find|PGRST/i.test(String(err.message || ''))) continue;
      throw err;
    }
  }
  return results;
}

/**
 * Merge suppliers that collide when spaces/case/punctuation are ignored.
 * Keeps the canonical row (GSTIN preferred, then longer name, then oldest).
 */
async function mergeDuplicateSuppliersByCompactName({ dryRun = false } = {}) {
  invalidateSupplierNameIndex();
  const { data, error } = await supabase
    .from('suppliers')
    .select('id, name, GSTIN, created_at, ledger_name, email, billing_address, account_number, ifsc');
  if (error) throw error;

  const groups = new Map();
  for (const row of data || []) {
    const key = compactSupplierKey(row.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const plan = [];
  for (const [key, rows] of groups.entries()) {
    if (rows.length < 2) continue;
    const keeper = pickCanonicalSupplier(rows);
    const losers = rows.filter((r) => r.id !== keeper.id);
    plan.push({
      key,
      keep: { id: keeper.id, name: keeper.name },
      merge: losers.map((r) => ({ id: r.id, name: r.name })),
    });
  }

  if (dryRun) {
    return { dryRun: true, groups: plan.length, merges: plan };
  }

  const applied = [];
  for (const group of plan) {
    for (const loser of group.merge) {
      const moves = await reassignSupplierFk(loser.id, group.keep.id);
      const { error: delErr } = await supabase.from('suppliers').delete().eq('id', loser.id);
      if (delErr) throw delErr;
      applied.push({ from: loser, to: group.keep, moves });
    }
  }

  invalidateSupplierNameIndex();
  return { dryRun: false, groups: plan.length, merged: applied.length, details: applied };
}

function supplierPayloadFromOcrDoc(doc) {
  if (!doc || typeof doc !== 'object') return {};

  // Custom Invoice OCR (Paddle) response shape
  if (doc.supplier && typeof doc.supplier === 'object') {
    return {
      name: clean(doc.supplier.name),
      GSTIN: clean(doc.supplier.gstin || doc.supplier.GSTIN),
      state: clean(doc.supplier.billing_state || doc.supplier.state),
      IFSC: clean(doc.bank?.ifsc || doc.bank?.IFSC),
      account_number: clean(doc.bank?.account_number),
      email: clean(doc.supplier.email),
      billing_address: clean(
        doc.supplier.billing_address || doc.supplier.current_address || doc.supplier.address
      ),
      contact_phone: clean(doc.supplier.phone || doc.supplier.contact_number),
    };
  }

  if (typeof doc.supplier === 'string' && clean(doc.supplier)) {
    return {
      name: clean(doc.supplier),
      GSTIN: clean(doc.supplier_gstin || doc.gstin || doc.GSTIN),
      state: clean(doc.supplier_state || doc.state),
      IFSC: clean(doc.bank?.ifsc || doc.ifsc || doc.IFSC),
      account_number: clean(doc.bank?.account_number || doc.account_number),
      email: clean(doc.supplier_email || doc.email),
      billing_address: clean(doc.supplier_address || doc.billing_address),
      contact_phone: clean(doc.supplier_phone || doc.contact_number),
    };
  }

  // Legacy Mindee field shape (older stored raw_ocr_response)
  const payment = Array.isArray(doc?.supplier_payment_details?.items)
    ? doc.supplier_payment_details.items[0]?.fields || {}
    : {};

  let gstin = null;
  if (Array.isArray(doc?.supplier_company_registration?.items)) {
    for (const item of doc.supplier_company_registration.items) {
      if (item.fields?.type?.value === 'GSTIN') {
        gstin = item.fields?.number?.value || null;
        break;
      }
    }
  }

  return {
    name:
      clean(doc?.supplier_name?.value) ||
      clean(doc?.supplier_name) ||
      clean(doc?.vendor_name?.value) ||
      clean(doc?.vendor_name) ||
      null,
    GSTIN: gstin || clean(doc?.gstin) || clean(doc?.GSTIN),
    state: doc?.supplier_address?.fields?.state?.value || null,
    IFSC: payment.swift?.value || null,
    account_number: payment.account_number?.value || null,
    email: doc?.supplier_payment_details?.supplier_email?.value ?? null,
    billing_address: doc?.supplier_address?.fields?.address?.value || null,
  };
}

function supplierPayloadFromInvoice(invoice) {
  if (!invoice) return {};

  const joined = invoice.suppliers || {};
  const ocrPayload = invoice.raw_ocr_response
    ? supplierPayloadFromOcrDoc(invoice.raw_ocr_response)
    : {};

  return {
    supplier_id: invoice.supplier_id || joined.id || null,
    name: joined.name || ocrPayload.name || null,
    GSTIN: joined.GSTIN || ocrPayload.GSTIN || null,
    state: joined.state || ocrPayload.state || null,
    billing_address: joined.billing_address || ocrPayload.billing_address || null,
    account_number: joined.account_number || ocrPayload.account_number || null,
    ifsc: joined.ifsc || ocrPayload.IFSC || null,
    email: joined.email || ocrPayload.email || null,
  };
}

function storeGstin(gstin) {
  const cleaned = String(gstin || '').replace(/\s+/g, '').toUpperCase();
  return cleaned || null;
}

module.exports = {
  ensureSupplier,
  findExistingSupplier,
  findSupplierByGstin,
  findSupplierByName,
  compactSupplierKey,
  mergeDuplicateSuppliersByCompactName,
  invalidateSupplierNameIndex,
  supplierPayloadFromInvoice,
  supplierPayloadFromOcrDoc,
  isOwnCompanyName,
  normalizeGstinKey,
  storeGstin,
};
