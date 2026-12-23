const { getDb } = require('../lib/db');

const supabase = getDb();

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

/**
 * Create a supplier from OCR / invoice scan data.
 * Uses insert (not upsert) so missing unique keys do not fail the write.
 * Reuses an existing ledger row when the compact name already matches.
 */
async function createSupplierFromInvoice(dataBody = {}, { skipLookup = false } = {}) {
  const name = clean(dataBody.name);
  const { storeGstin } = require('./girnSupplierEngine');
  const gstin = storeGstin(dataBody.GSTIN || dataBody.gstin);
  if (!name && !gstin) {
    throw new Error('Supplier name or GSTIN is required');
  }

  // Prefer existing supplier matched without spaces / case (avoids electrocoats vs Electro Coats).
  if (!skipLookup) try {
    const { findExistingSupplier, invalidateSupplierNameIndex } = require('./girnSupplierEngine');
    const existingId = await findExistingSupplier({ name, GSTIN: gstin });
    if (existingId) {
      const { data: existing, error } = await supabase
        .from('suppliers')
        .select('*')
        .eq('id', existingId)
        .maybeSingle();
      if (error) throw error;
      if (existing) return [existing];
    }
    invalidateSupplierNameIndex();
  } catch (err) {
    // Fall through to insert if lookup fails unexpectedly.
    console.warn('Supplier compact-match before create failed:', err.message || err);
  }

  let ledgerName = name || `Supplier ${gstin}`;
  try {
    const { normalizeLedgerNameAgainstDb } = require('./tallyLedgerMatch');
    ledgerName = (await normalizeLedgerNameAgainstDb(ledgerName)) || ledgerName;
  } catch (_) {
    /* keep name */
  }

  const insertPayload = {
    name: name || `Supplier ${gstin}`,
    ledger_name: ledgerName,
    contact_phone: clean(dataBody.contact_number || dataBody.contact_phone),
    GSTIN: gstin,
    state: clean(dataBody.state),
    ifsc: clean(dataBody.IFSC || dataBody.ifsc),
    account_number: clean(dataBody.account_number),
    email: clean(dataBody.email),
    billing_address: clean(dataBody.billing_address),
    customer_recommended: false,
  };

  const { data: newSupplier, error: dbError } = await supabase
    .from('suppliers')
    .insert(insertPayload)
    .select('*')
    .single();

  if (dbError) throw dbError;
  try {
    require('./girnSupplierEngine').invalidateSupplierNameIndex();
  } catch (_) {
    /* ignore */
  }
  return [newSupplier];
}

module.exports = { createSupplierFromInvoice };
