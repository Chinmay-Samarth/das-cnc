const { createClient } = require('@supabase/supabase-js');
const { createSupplierFromInvoice } = require('./supplierEngine');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

async function findSupplierByGstin(gstin) {
  if (!gstin) return null;

  const { data, error } = await supabase
    .from('suppliers')
    .select('id')
    .eq('GSTIN', gstin)
    .maybeSingle();

  if (error) throw error;
  return data?.id ?? null;
}

async function findSupplierByName(name) {
  if (!name) return null;

  const { data, error } = await supabase
    .from('suppliers')
    .select('id, name')
    .ilike('name', name)
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data?.id ?? null;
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

  return created?.[0]?.id ?? null;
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

module.exports = {
  ensureSupplier,
  findExistingSupplier,
  supplierPayloadFromInvoice,
  supplierPayloadFromOcrDoc,
};
