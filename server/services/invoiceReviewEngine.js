const { getDb } = require('../lib/db');
const { getCategoryConfig, categoryFromMasterSlug } = require('../config/girnCategoryConfig');
const { classifyLineItems, inferItemCode } = require('./girnItemClassifier');
const { lookupSupplierItemAlias, upsertSupplierItemAliases } = require('./invoiceAliasEngine');
const {
  applyFuelUntaxed,
  isFuelInvoiceLine,
  isTaxOptionalDocument,
  normalizeTaxKind,
} = require('./invoiceFuelLine');
const { invoiceDocumentType, isJournalDocumentType } = require('./tallyJournalVoucher');

const supabase = getDb();

/** Lazy require avoids circular dependency with invoiceOcrEngine. */
function getInvoice(invoiceId) {
  return require('./invoiceOcrEngine').getInvoice(invoiceId);
}

const AUTO_ACCEPT_THRESHOLD = 0.97;

function normalizeDescription(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function fieldConfidence(field) {
  if (field == null) return null;
  if (typeof field.confidence === 'number') return field.confidence;
  if (typeof field === 'object' && field.fields) {
    const scores = Object.values(field.fields)
      .map((f) => (typeof f?.confidence === 'number' ? f.confidence : null))
      .filter((n) => n != null);
    if (scores.length) return scores.reduce((a, b) => a + b, 0) / scores.length;
  }
  return null;
}

function computeOcrConfidence(doc) {
  if (!doc || typeof doc !== 'object') return 0.5;

  // Custom Invoice OCR returns an aggregate score
  if (typeof doc.ocr_confidence === 'number' && Number.isFinite(doc.ocr_confidence)) {
    return Math.round(Math.min(1, Math.max(0, doc.ocr_confidence)) * 1000) / 1000;
  }

  const scores = [];
  const push = (field) => {
    const c = fieldConfidence(field);
    if (c != null && Number.isFinite(c)) scores.push(c);
  };

  push(doc.invoice_number);
  push(doc.date);
  push(doc.due_date);
  push(doc.total_amount);
  push(doc.total_net);
  push(doc.total_tax);

  const lineItems = Array.isArray(doc.line_items?.items) ? doc.line_items.items : [];
  for (const item of lineItems.slice(0, 20)) {
    push(item.fields?.description);
    push(item.fields?.quantity);
    push(item.fields?.unit_price);
    push(item.fields?.total_price);
  }

  if (!scores.length) return 0.75;
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
  return Math.round(Math.min(1, Math.max(0, avg)) * 1000) / 1000;
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function daysBetweenYmd(from, to) {
  const fromStr = String(from || '').slice(0, 10);
  const toStr = String(to || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr) || !/^\d{4}-\d{2}-\d{2}$/.test(toStr)) return null;
  const start = Date.UTC(
    Number(fromStr.slice(0, 4)),
    Number(fromStr.slice(5, 7)) - 1,
    Number(fromStr.slice(8, 10))
  );
  const end = Date.UTC(
    Number(toStr.slice(0, 4)),
    Number(toStr.slice(5, 7)) - 1,
    Number(toStr.slice(8, 10))
  );
  return Math.round((end - start) / 86400000);
}

/** Persist credit period on supplier when they do not have one yet (new / unset). */
async function learnSupplierCreditPeriod(supplierId, creditDays) {
  if (!supplierId) return;
  const days = Number(creditDays);
  if (!Number.isFinite(days) || days < 0) return;

  const { data: supplier, error } = await supabase
    .from('suppliers')
    .select('id, credit_period_days')
    .eq('id', supplierId)
    .maybeSingle();
  if (error) throw error;
  if (!supplier) return;
  if (supplier.credit_period_days != null && supplier.credit_period_days !== '') return;

  const { error: updateError } = await supabase
    .from('suppliers')
    .update({
      credit_period_days: days,
      updated_at: new Date().toISOString(),
    })
    .eq('id', supplierId);
  if (updateError) throw updateError;
}

function toNumberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function lineAmount(line) {
  const total = Number(line?.total);
  return Number.isFinite(total) ? total : 0;
}

function isActiveLine(line) {
  const text = String(line?.scanned_description || line?.description || '').trim();
  const qty = line?.quantity == null || line?.quantity === '' ? null : Number(line.quantity);
  const rate = line?.unit_price == null || line?.unit_price === '' ? null : Number(line.unit_price);
  return Boolean(text || qty != null || rate != null);
}

function untaxedLineTotal(lines) {
  return round2(
    (Array.isArray(lines) ? lines : []).reduce((sum, line) => {
      if (line?.taxable !== false) return sum;
      if (!isActiveLine(line)) return sum;
      return sum + lineAmount(line);
    }, 0)
  );
}

/** Fuel slips, thermal receipts and electricity bills may legitimately carry no tax. */
function taxMayBeZero(invoice, lines) {
  if (isTaxOptionalDocument(invoiceDocumentType(invoice))) return true;
  const active = (Array.isArray(lines) ? lines : []).filter(isActiveLine);
  return active.length > 0 && active.every((line) => line?.taxable === false);
}

function activeLineTotal(lines) {
  return round2(
    (Array.isArray(lines) ? lines : []).reduce((sum, line) => {
      if (!isActiveLine(line)) return sum;
      return sum + lineAmount(line);
    }, 0)
  );
}

function sharedTaxBase(taxes) {
  const bases = (Array.isArray(taxes) ? taxes : [])
    .map((tax) => Number(tax?.base))
    .filter((value) => Number.isFinite(value));
  if (!bases.length) return null;
  const first = round2(bases[0]);
  if (bases.some((value) => Math.abs(round2(value) - first) > 0.05)) return null;
  return first;
}

function findUntaxedLineIndexes(lines, gap) {
  const target = round2(gap);
  if (!(target > 0.05)) return null;
  const candidates = [];
  (Array.isArray(lines) ? lines : []).forEach((line, idx) => {
    if (!isActiveLine(line)) return;
    const amount = round2(lineAmount(line));
    if (amount <= 0.05) return;
    candidates.push({ idx, amount });
  });
  const n = candidates.length;
  if (!n || n > 16) return null;

  let best = null;
  const limit = 1 << n;
  for (let mask = 1; mask < limit; mask += 1) {
    let sum = 0;
    let count = 0;
    let maxIdx = -1;
    const idxs = [];
    for (let i = 0; i < n; i += 1) {
      if ((mask & (1 << i)) === 0) continue;
      sum += candidates[i].amount;
      count += 1;
      idxs.push(candidates[i].idx);
      if (candidates[i].idx > maxIdx) maxIdx = candidates[i].idx;
    }
    if (count === n) continue;
    if (Math.abs(round2(sum) - target) > 0.05) continue;
    if (!best || count < best.count || (count === best.count && maxIdx > best.maxIdx)) {
      best = { idxs, count, maxIdx };
    }
  }
  return best ? best.idxs : null;
}

/** Mark lines that sit outside a shared GST base. Does not change tax rows. */
function inferUntaxedLines(lines, taxes) {
  const list = (Array.isArray(lines) ? lines : []).map((line) => ({ ...line }));
  if (list.some((line) => line.taxable === false)) {
    return { lines: list, baseAmount: null, inferred: false };
  }
  const taxBase = sharedTaxBase(taxes);
  if (taxBase == null || taxBase <= 0.05) {
    return { lines: list, baseAmount: null, inferred: false };
  }
  const gap = round2(activeLineTotal(list) - taxBase);
  if (gap <= 0.05) {
    return { lines: list, baseAmount: null, inferred: false };
  }
  const idxs = findUntaxedLineIndexes(list, gap);
  if (!idxs) return { lines: list, baseAmount: null, inferred: false };
  const marked = new Set(idxs);
  return {
    lines: list.map((line, idx) => (marked.has(idx) ? { ...line, taxable: false } : line)),
    baseAmount: taxBase,
    inferred: true,
  };
}

/**
 * Keep taxable + untaxed + tax + signed round_off = total.
 * Round off may be negative (OCR minus) or positive; prefer residual from grand total.
 */
function reconcileInvoiceTotals({
  baseAmount,
  taxAmount,
  roundOff,
  totalAmount,
  untaxedAmount = 0,
}) {
  const base = toNumberOrNull(baseAmount);
  const tax = toNumberOrNull(taxAmount);
  let round = toNumberOrNull(roundOff);
  const untaxed = toNumberOrNull(untaxedAmount) ?? 0;
  const total = toNumberOrNull(totalAmount);

  if (base == null || tax == null) {
    return {
      base_amount: baseAmount,
      tax_amount: taxAmount,
      round_off: round != null ? round2(round) : 0,
      total_amount: totalAmount,
    };
  }

  if (total != null) {
    const residual = round2(total - base - Math.max(0, untaxed) - tax);
    if (Math.abs(residual) <= 1.05) {
      round = residual;
    }
  }
  if (round == null) round = 0;

  return {
    base_amount: round2(base),
    tax_amount: round2(tax),
    round_off: round2(round),
    total_amount: round2(base + Math.max(0, untaxed) + tax + round),
  };
}

function enrichLineForReview(lineItem, classification = {}) {
  const scanned = lineItem.scanned_description || lineItem.description || '';
  const category = classification.item_category || lineItem.item_category || 'other';
  const cfg = getCategoryConfig(category);
  // Keep high-confidence alias / grade+size maps so confirm + commercials can use them.
  const conf = String(classification.match_confidence || '').toLowerCase();
  const source = String(classification.match_source || '').toLowerCase();
  const keepMaster =
    Boolean(classification.master_record_id) &&
    (conf === 'high' ||
      source === 'alias' ||
      source === 'rm_grade_size' ||
      source === 'rm_id' ||
      source === 'rm_regex');

  return {
    scanned_description: scanned,
    description: scanned,
    item_category: category,
    master_record_id: keepMaster ? classification.master_record_id : null,
    master_record_label: keepMaster ? classification.master_record_label || '' : '',
    master_slug: keepMaster
      ? classification.master_slug || cfg.masterSlug || null
      : cfg.masterSlug || null,
    item_code: classification.item_code || lineItem.item_code || inferItemCode(scanned),
    quantity: lineItem.quantity ?? null,
    unit: lineItem.unit || '',
    unit_price: lineItem.unit_price ?? null,
    discount: lineItem.discount ?? 0,
    total: lineItem.total ?? null,
    round_off: lineItem.round_off ?? 0,
    taxable: lineItem.taxable !== false && !isFuelInvoiceLine(lineItem),
    match_confidence: classification.match_confidence || lineItem.match_confidence || 'none',
    match_source: classification.match_source || lineItem.match_source || null,
  };
}

async function lookupAlias(supplierId, description) {
  return lookupSupplierItemAlias(supplierId, description);
}

async function classifyLinesForReview(supplierId, lineItems = []) {
  const baseItems = (lineItems || []).map((item) => ({
    ...item,
    description: item.scanned_description || item.description || '',
  }));
  return classifyLineItems(baseItems, { supplierId });
}

function buildOcrWarnings(invoice, classifiedLines, doc, ocrConfidenceLevel) {
  const warnings = [];

  // Warnings emitted by the custom OCR service (totals reconciliation, etc.)
  if (Array.isArray(doc?.warnings)) {
    for (const message of doc.warnings) {
      const text = String(message || '').trim();
      if (!text) continue;
      warnings.push({
        code: 'ocr_service_warning',
        message: text,
      });
    }
  }

  const invoiceNumber =
    invoice?.invoice_number ||
    emptyString(doc?.invoice?.number) ||
    doc?.invoice_number?.value;
  const invoiceDate =
    invoice?.invoice_date ||
    emptyString(doc?.invoice?.date) ||
    doc?.date?.value;

  if (!invoiceNumber) {
    warnings.push({
      code: 'missing_invoice_number',
      severity: 'error',
      message: 'Invoice number is missing. Enter the number printed on the supplier invoice before saving.',
    });
  }
  if (!invoiceDate) {
    warnings.push({
      code: 'missing_invoice_date',
      severity: 'error',
      message: 'Invoice date is missing. Enter the invoice date from the document.',
    });
  }
  if (!invoice?.supplier_id) {
    warnings.push({
      code: 'supplier_unmatched',
      severity: 'error',
      message: 'Supplier was not matched. Select the correct supplier from the ledger before saving.',
    });
  }

  if (ocrConfidenceLevel != null && ocrConfidenceLevel <= AUTO_ACCEPT_THRESHOLD) {
    warnings.push({
      code: 'low_ocr_confidence',
      severity: 'warning',
      message: `Scan confidence is ${Math.round(ocrConfidenceLevel * 100)}%. Recheck amounts, tax, and supplier against the source file.`,
      field: 'document',
    });
  }

  const lineSum = classifiedLines.reduce((s, l) => s + toNumber(l.total), 0);
  const invoiceTotal = toNumber(invoice?.total_amount);
  if (invoiceTotal > 0 && lineSum > 0 && Math.abs(lineSum - invoiceTotal) / invoiceTotal > 0.05) {
    warnings.push({
      code: 'total_mismatch',
      severity: 'error',
      message: 'Line amounts and the invoice grand total differ by more than 5%. Check quantity, rate, tax, and round-off.',
    });
  }

  // Legacy Mindee per-field confidence checks
  if (doc && typeof doc === 'object' && !doc.supplier) {
    for (const key of ['invoice_number', 'date', 'total_amount']) {
      const field = doc[key];
      const c = fieldConfidence(field);
      if (c != null && c < 0.7) {
        warnings.push({
          code: 'low_field_confidence',
          severity: 'warning',
          message: `Low scan confidence on ${key.replace(/_/g, ' ')}. Verify this field against the source file.`,
          field: key,
        });
      }
    }
  }

  return warnings;
}

function emptyString(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function shouldAutoAccept({ ocr_confidence_level, ocr_warnings }) {
  const warnings = Array.isArray(ocr_warnings) ? ocr_warnings : [];
  return (
    Number(ocr_confidence_level) > AUTO_ACCEPT_THRESHOLD &&
    warnings.length === 0
  );
}

async function buildReviewLines(invoice) {
  const rawLines = Array.isArray(invoice.line_items) ? invoice.line_items : [];
  // Do not re-run master classification on every review open — that does N×slug
  // DB lookups per line and made the editor feel stuck after Quick board.
  // Lines are already classified during OCR finalize; AP review clears master ids.
  return rawLines.map((line) =>
    enrichLineForReview(
      {
        ...line,
        scanned_description: line.scanned_description || line.description || '',
      },
      {
        item_category: line.item_category,
        item_code: line.item_code,
        match_confidence: line.match_confidence,
        match_source: line.match_source,
      }
    )
  );
}

async function buildReviewPayload(invoiceId) {
  let invoice = await getInvoice(invoiceId);
  if (!invoice) {
    const err = new Error('Invoice not found');
    err.status = 404;
    throw err;
  }

  const { supplierPayloadFromInvoice, findExistingSupplier } = require('./girnSupplierEngine');
  let suggestedSupplier = supplierPayloadFromInvoice(invoice);
  let supplierLedger = { status: invoice.supplier_id ? 'linked' : 'missing', created: false };

  // Link only if the supplier already exists — never auto-create here.
  // The review UI asks the user once before creating from scanned name/GSTIN.
  if (!invoice.supplier_id && (suggestedSupplier.name || suggestedSupplier.GSTIN)) {
    try {
      const supplierId = await findExistingSupplier(suggestedSupplier);
      if (supplierId) {
        const { error: linkErr } = await supabase
          .from('invoices')
          .update({ supplier_id: supplierId })
          .eq('id', invoiceId);
        if (linkErr) throw linkErr;
        invoice = await getInvoice(invoiceId);
        suggestedSupplier = supplierPayloadFromInvoice(invoice);
        supplierLedger = { status: 'linked', created: false };
      } else {
        supplierLedger = { status: 'suggested', created: false };
      }
    } catch (err) {
      console.error('Supplier lookup on invoice review failed:', err.message || err);
      supplierLedger = { status: 'suggested', created: false };
    }
  }

  const lines = await buildReviewLines(invoice);
  const warnings = Array.isArray(invoice.ocr_warnings) ? invoice.ocr_warnings : [];

  return {
    invoice: {
      ...invoice,
      line_items: lines,
    },
    review: {
      ocr_confidence_level: invoice.ocr_confidence_level,
      ocr_warnings: warnings,
      review_status: invoice.review_status,
      needs_review:
        invoice.review_status === 'needs_review' ||
        invoice.status === 'needs_review',
    },
    supplier_ledger: supplierLedger,
    suggested_supplier: {
      name: suggestedSupplier.name || null,
      GSTIN: suggestedSupplier.GSTIN || null,
      billing_address: suggestedSupplier.billing_address || null,
      account_number: suggestedSupplier.account_number || null,
      IFSC: suggestedSupplier.ifsc || null,
      email: suggestedSupplier.email || null,
      state: suggestedSupplier.state || null,
    },
    lines,
  };
}

async function upsertAliases(supplierId, lines, actorId) {
  return upsertSupplierItemAliases(supplierId, lines, actorId);
}

/**
 * User typed a supplier name (and optional GSTIN) on the review/edit screen and chose Create.
 * Reuses a supplier only on an exact GSTIN or name match — never a fuzzy one — so the typed
 * supplier is what gets selected. Drafts are linked right away; saved invoices link on Save.
 */
async function createTypedSupplierForInvoice(invoice, body) {
  const {
    findSupplierByGstin,
    findSupplierByName,
    supplierPayloadFromInvoice,
    compactSupplierKey,
    storeGstin,
  } = require('./girnSupplierEngine');
  const { createSupplierFromInvoice } = require('./supplierEngine');

  const name = String(body.name || '').trim();
  const gstin = storeGstin(body.GSTIN);
  if (!name && !gstin) {
    const err = new Error('Supplier name or GSTIN is required');
    err.status = 400;
    throw err;
  }

  let supplierId = (gstin && (await findSupplierByGstin(gstin))) || null;
  if (!supplierId && name) supplierId = await findSupplierByName(name, { fuzzy: false });
  const created = !supplierId;

  if (!supplierId) {
    // Scanned address / bank details belong to this supplier only when the typed name is the scanned one.
    const scanned = supplierPayloadFromInvoice(invoice);
    const sameAsScanned =
      name && scanned.name && compactSupplierKey(scanned.name) === compactSupplierKey(name);
    const rows = await createSupplierFromInvoice(
      {
        name,
        GSTIN: gstin,
        ...(sameAsScanned
          ? {
              state: scanned.state,
              billing_address: scanned.billing_address,
              account_number: scanned.account_number,
              IFSC: scanned.ifsc,
              email: scanned.email,
            }
          : {}),
      },
      { skipLookup: true }
    );
    supplierId = rows?.[0]?.id || null;
  }
  if (!supplierId) {
    const err = new Error('Unable to create supplier');
    err.status = 500;
    throw err;
  }

  const { data: supplier, error: supErr } = await supabase
    .from('suppliers')
    .select('id, name, GSTIN, state, credit_period_days')
    .eq('id', supplierId)
    .maybeSingle();
  if (supErr) throw supErr;

  let linked = invoice;
  const isDraft =
    invoice.review_status === 'needs_review' ||
    ['needs_review', 'extracting', 'saving', 'error', 'queued', 'uploading'].includes(
      String(invoice.status || '')
    );
  if (isDraft) {
    const { error: linkErr } = await supabase
      .from('invoices')
      .update({ supplier_id: supplierId })
      .eq('id', invoice.id);
    if (linkErr) throw linkErr;
    linked = await getInvoice(invoice.id);
  }

  return {
    invoice: linked,
    supplier,
    supplier_id: supplierId,
    created,
    supplier_ledger: { status: created ? 'created' : 'linked', created },
  };
}

/**
 * Create (or link) a supplier from scanned OCR identity after the user confirms.
 */
async function createSupplierForInvoice(invoiceId, body = {}) {
  const invoice = await getInvoice(invoiceId);
  if (!invoice) {
    const err = new Error('Invoice not found');
    err.status = 404;
    throw err;
  }

  if (body.explicit) {
    return createTypedSupplierForInvoice(invoice, body);
  }

  if (invoice.supplier_id) {
    return {
      invoice,
      supplier_id: invoice.supplier_id,
      created: false,
      supplier_ledger: { status: 'linked', created: false },
    };
  }

  const { supplierPayloadFromInvoice, ensureSupplier } = require('./girnSupplierEngine');
  const suggested = {
    ...supplierPayloadFromInvoice(invoice),
    ...(body.suggested_supplier && typeof body.suggested_supplier === 'object'
      ? body.suggested_supplier
      : {}),
  };

  if (!suggested.name && !suggested.GSTIN) {
    const err = new Error('Scanned supplier name or GSTIN is required to create a supplier');
    err.status = 400;
    throw err;
  }

  const before = await ensureSupplier(suggested, { createIfMissing: false });
  const supplierId = before || (await ensureSupplier(suggested, { createIfMissing: true }));
  if (!supplierId) {
    const err = new Error('Unable to create supplier from scanned details');
    err.status = 500;
    throw err;
  }

  const { error: linkErr } = await supabase
    .from('invoices')
    .update({ supplier_id: supplierId })
    .eq('id', invoiceId);
  if (linkErr) throw linkErr;

  const linked = await getInvoice(invoiceId);
  return {
    invoice: linked,
    supplier_id: supplierId,
    created: !before,
    supplier_ledger: {
      status: before ? 'linked' : 'created',
      created: !before,
    },
  };
}

async function confirmReview(invoiceId, body, actorId, options = {}) {
  const invoice = options.existing || (await getInvoice(invoiceId));
  if (!invoice) {
    const err = new Error('Invoice not found');
    err.status = 404;
    throw err;
  }

  const lines = Array.isArray(body.lines) ? body.lines : [];
  let supplierId = body.supplier_id || invoice.supplier_id;

  if (!supplierId && body.create_supplier) {
    const { supplierPayloadFromInvoice, ensureSupplier } = require('./girnSupplierEngine');
    try {
      const suggested = {
        ...supplierPayloadFromInvoice(invoice),
        ...(body.suggested_supplier && typeof body.suggested_supplier === 'object'
          ? body.suggested_supplier
          : {}),
      };
      if (suggested.name || suggested.GSTIN) {
        supplierId = await ensureSupplier(suggested, { createIfMissing: true });
        if (supplierId) {
          const { error: linkErr } = await supabase
            .from('invoices')
            .update({ supplier_id: supplierId })
            .eq('id', invoiceId);
          if (linkErr) throw linkErr;
        }
      }
    } catch (ensureErr) {
      console.error('Confirm-review supplier create failed:', ensureErr.message || ensureErr);
    }
  } else if (!supplierId) {
    const { supplierPayloadFromInvoice, findExistingSupplier } = require('./girnSupplierEngine');
    try {
      const suggested = supplierPayloadFromInvoice(invoice);
      if (suggested.name || suggested.GSTIN) {
        supplierId = await findExistingSupplier(suggested);
        if (supplierId) {
          const { error: linkErr } = await supabase
            .from('invoices')
            .update({ supplier_id: supplierId })
            .eq('id', invoiceId);
          if (linkErr) throw linkErr;
        }
      }
    } catch (lookupErr) {
      console.error('Confirm-review supplier lookup failed:', lookupErr.message || lookupErr);
    }
  }

  if (!supplierId) {
    const err = new Error(
      'Supplier is not in the supplier list. Select an existing supplier from the ledger before confirming.'
    );
    err.status = 400;
    throw err;
  }

  // Block confirming when OCR picked our own company as the vendor.
  const compactName = (value) =>
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  const isOwnCompanyName = (value) => {
    const compact = compactName(value);
    if (!compact) return false;
    return (
      compact === 'dascnc' ||
      compact.startsWith('dascncpvt') ||
      compact.startsWith('dascncprivate') ||
      compact.startsWith('dascncltd') ||
      compact.startsWith('dascnclimited')
    );
  };
  const suggestedName =
    body?.suggested_supplier?.name ||
    invoice?.suppliers?.name ||
    invoice?.supplier_name ||
    '';
  let linkedSupplierName = invoice?.suppliers?.name || '';
  if (supplierId && !linkedSupplierName) {
    try {
      const { data: supplierRow } = await supabase
        .from('suppliers')
        .select('name')
        .eq('id', supplierId)
        .maybeSingle();
      linkedSupplierName = supplierRow?.name || '';
    } catch (_) {
      /* ignore */
    }
  }
  if (isOwnCompanyName(linkedSupplierName) || isOwnCompanyName(suggestedName)) {
    const err = new Error(
      'Supplier cannot be Das CNC Pvt Ltd. Select the actual vendor from the supplier list.'
    );
    err.status = 400;
    throw err;
  }

  const baseLines = lines.map((line) => {
    const scanned = line.scanned_description || line.description || '';
    const hasMaster = Boolean(line.master_record_id);
    const category = line.item_category || (hasMaster ? 'raw_material' : 'other');
    const cfg = getCategoryConfig(category);
    return {
      scanned_description: scanned,
      description: scanned,
      item_category: category,
      // Keep a review-time / client mapping when present; else remap below.
      master_record_id: hasMaster ? line.master_record_id : null,
      master_record_label: hasMaster ? line.master_record_label || '' : '',
      master_slug: hasMaster
        ? line.master_slug || cfg.masterSlug || 'raw-material'
        : cfg.masterSlug,
      quantity: line.quantity ?? null,
      unit: line.unit || '',
      unit_price: line.unit_price ?? null,
      discount: line.discount ?? 0,
      total: line.total ?? null,
      round_off: line.round_off ?? 0,
      taxable: line.taxable === true ? true : line.taxable === false ? false : !isFuelInvoiceLine(line),
      match_confidence: hasMaster ? line.match_confidence || 'manual' : 'none',
      match_source: hasMaster ? line.match_source || 'client' : null,
    };
  });

  let normalizedLines = baseLines;
  try {
    const { mapInvoiceLinesToRawMaterials } = require('./rmLineMapper');
    // Alias memory → grade+size / RM id. Writes commercials after save.
    normalizedLines = await mapInvoiceLinesToRawMaterials(baseLines, { supplierId });
  } catch (mapErr) {
    console.error('RM line mapping failed:', mapErr.message || mapErr);
    normalizedLines = baseLines;
  }

  const now = new Date().toISOString();

  let taxItems = invoice.tax_items || [];
  if (Array.isArray(body.tax_items)) {
    taxItems = body.tax_items
      .map((t) => {
        const rate = Number(t?.rate);
        const base = t?.base == null || t?.base === '' ? null : Number(t.base);
        const amount = t?.amount == null || t?.amount === '' ? null : Number(t.amount);
        return {
          kind: normalizeTaxKind(t?.kind, 'GST'),
          rate: Number.isFinite(rate) ? rate : null,
          base: Number.isFinite(base) ? base : null,
          amount: Number.isFinite(amount) ? amount : null,
        };
      })
      .filter((t) => t.rate != null || t.amount != null);
  }

  const taxAmountFromItems = taxItems.reduce(
    (sum, t) => sum + (Number.isFinite(Number(t.amount)) ? Number(t.amount) : 0),
    0
  );

  const invoiceNumber = String(body.invoice_number ?? invoice.invoice_number ?? '').trim();
  if (!invoiceNumber) {
    const err = new Error('Invoice number is required before confirming review');
    err.status = 400;
    throw err;
  }

  await assertUniqueSupplierInvoiceNumber({
    supplierId,
    invoiceNumber,
    excludeInvoiceId: invoiceId,
  });

  const resolvedTaxAmount =
    body.tax_amount != null && body.tax_amount !== ''
      ? body.tax_amount
      : taxItems.length
        ? taxAmountFromItems
        : invoice.tax_amount;

  const reconciled = reconcileInvoiceTotals({
    baseAmount: body.base_amount ?? invoice.base_amount,
    taxAmount: resolvedTaxAmount,
    roundOff: body.round_off ?? invoice.round_off ?? 0,
    totalAmount: body.total_amount ?? invoice.total_amount,
    untaxedAmount: untaxedLineTotal(normalizedLines),
  });

  if (!(Number(reconciled.tax_amount) > 0.005) && !taxMayBeZero(invoice, normalizedLines)) {
    const err = new Error('Tax amount cannot be 0. Enter tax before confirming.');
    err.status = 400;
    throw err;
  }

  const priorStatus = String(invoice.status || '');
  const priorReview = String(invoice.review_status || '');
  const wasDraft =
    priorReview === 'needs_review' ||
    ['needs_review', 'extracting', 'saving', 'error', 'queued', 'uploading'].includes(priorStatus);
  // Keep paid / overdue / etc. when an admin re-saves a confirmed invoice.
  const nextStatus = wasDraft
    ? 'pending'
    : priorStatus === 'needs_review'
      ? 'pending'
      : priorStatus || 'pending';

  const emptyDate = (value) => {
    if (value == null) return null;
    const text = String(value).trim();
    return text ? text : null;
  };

  const invoiceDate = emptyDate(body.invoice_date ?? invoice.invoice_date);
  const dueDate = emptyDate(body.due_date ?? invoice.due_date);
  const creditPeriodDays = daysBetweenYmd(invoiceDate, dueDate);

  const updatePayload = {
    supplier_id: supplierId,
    line_items: normalizedLines,
    tax_items: taxItems,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    due_date: dueDate,
    credit_period_days: creditPeriodDays,
    total_amount: reconciled.total_amount,
    base_amount: reconciled.base_amount,
    round_off: reconciled.round_off,
    tax_amount: reconciled.tax_amount,
    // Clear OCR review state — status must not remain needs_review
    status: nextStatus,
    review_status: 'confirmed',
    reviewed_at: now,
    reviewed_by: actorId || null,
    ocr_warnings: [],
    updated_at: now,
  };

  const { error } = await supabase.from('invoices').update(updatePayload).eq('id', invoiceId);
  if (error) throw error;

  if (supplierId && isJournalDocumentType(invoiceDocumentType(invoice))) {
    const { error: tagErr } = await supabase
      .from('suppliers')
      .update({ tally_voucher_type: 'journal' })
      .eq('id', supplierId)
      .is('tally_voucher_type', null);
    if (tagErr) console.error('Tag journal supplier failed:', tagErr.message);
  }

  // Drop abandoned OCR drafts of the same supplier invoice so Purchase Invoices
  // does not keep showing a stale "Needs review" row after confirm.
  await supersedeAbandonedReviewDrafts({
    keepInvoiceId: invoiceId,
    invoiceNumber,
    now,
  });

  // Return as soon as the invoice is registered. Side effects below must not
  // block the confirm response (aliases, OCR memory, RM rates, credit learn).
  const confirmed = {
    ...invoice,
    ...updatePayload,
    id: invoiceId,
    supplier_id: supplierId,
    suppliers: invoice.suppliers || null,
    line_items: normalizedLines,
  };

  void (async () => {
    try {
      await learnSupplierCreditPeriod(supplierId, creditPeriodDays);
    } catch (err) {
      console.error('Supplier credit period learn failed:', err.message || err);
    }
    try {
      // Remember grade+size / alias maps for this supplier description.
      await upsertAliases(supplierId, normalizedLines, actorId);
    } catch (err) {
      console.error('Invoice alias upsert failed:', err.message || err);
    }
    try {
      const { learnFromConfirmedInvoice } = require('./supplierOcrMemoryEngine');
      await learnFromConfirmedInvoice(
        { ...invoice, supplier_id: supplierId, tax_items: taxItems },
        { ...body, supplier_id: supplierId, tax_items: taxItems, lines: normalizedLines }
      );
    } catch (memErr) {
      console.error('Supplier OCR memory learn failed:', memErr.message || memErr);
    }
    try {
      // Ensure supplier name is available for RM commercials display.
      let invoiceForRates = confirmed;
      if (!invoiceForRates.suppliers?.name) {
        const { data: supplierRow } = await supabase
          .from('suppliers')
          .select('id, name')
          .eq('id', supplierId)
          .maybeSingle();
        if (supplierRow) {
          invoiceForRates = {
            ...confirmed,
            suppliers: supplierRow,
            supplier_name: supplierRow.name,
          };
        }
      }
      const { applyInvoiceLineRates } = require('./rmCommercialRateEngine');
      await applyInvoiceLineRates({
        invoice: invoiceForRates,
        lines: normalizedLines,
      });
    } catch (rateErr) {
      console.error('RM commercial rate sync failed:', rateErr.message || rateErr);
    }
    try {
      // Non-standard-GIRN invoices (Labour / Labour Service) do not file a regular GIRN,
      // so auto-sync their Purchase voucher to Tally on confirmation (manual/bulk retry remains).
      let expType = confirmed.suppliers?.tally_expense_ledger_type || null;
      if (!expType && supplierId) {
        const { data: supRow } = await supabase
          .from('suppliers')
          .select('tally_expense_ledger_type')
          .eq('id', supplierId)
          .maybeSingle();
        expType = supRow?.tally_expense_ledger_type || null;
      }
      if (expType === 'labour' || expType === 'labour_service') {
        const { syncPurchaseVoucherOnGirnRegister } = require('./girnTallyPurchaseSync');
        await syncPurchaseVoucherOnGirnRegister(invoiceId);
      }
    } catch (tallyErr) {
      console.error('Non-GIRN invoice Tally auto-sync failed:', tallyErr.message || tallyErr);
      try {
        await supabase
          .from('invoices')
          .update({
            tally_sync_status: 'failed',
            tally_sync_error: tallyErr.message || 'Tally auto-sync failed',
            updated_at: new Date().toISOString(),
          })
          .eq('id', invoiceId);
      } catch (persistErr) {
        console.error('Persist Tally auto-sync error failed:', persistErr.message || persistErr);
      }
    }
  })();

  if (wasDraft) {
    const supplierName =
      confirmed?.suppliers?.name ||
      confirmed?.supplier_name ||
      'Supplier';
    const { recordActivityEvent, EVENT_TYPES } = require('./activityFeedEngine');
    void recordActivityEvent({
      eventType: EVENT_TYPES.PURCHASE_INVOICE_PUBLISHED,
      title: 'Purchase invoice published',
      body: `${invoiceNumber} · ${supplierName}`,
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      href: `/invoices/${invoiceId}`,
      actorId: actorId || null,
      payload: {
        invoice_number: invoiceNumber,
        supplier_id: supplierId,
      },
    });
  }

  return confirmed;
}

/**
 * Block confirming/accepting a purchase invoice when the same supplier
 * already has an active row with this invoice number (Tally / accounting safety).
 */
async function assertUniqueSupplierInvoiceNumber({
  supplierId,
  invoiceNumber,
  excludeInvoiceId,
}) {
  const number = String(invoiceNumber || '').trim();
  const sid = supplierId || null;
  if (!sid || !number) return;

  let query = supabase
    .from('invoices')
    .select('id, invoice_number, status, review_status')
    .eq('supplier_id', sid)
    .ilike('invoice_number', number)
    .neq('status', 'cancelled')
    .limit(5);

  if (excludeInvoiceId) {
    query = query.neq('id', excludeInvoiceId);
  }

  const { data, error } = await query;
  if (error) throw error;

  const draftStatuses = new Set([
    'needs_review',
    'extracting',
    'saving',
    'queued',
    'uploading',
    'error',
  ]);

  const conflict = (data || []).find((row) => {
    const review = String(row.review_status || '').toLowerCase();
    const status = String(row.status || '').toLowerCase();
    // Other OCR drafts waiting for review must not block this invoice.
    if (review === 'superseded' || review === 'needs_review') return false;
    if (draftStatuses.has(status)) return false;
    return String(row.invoice_number || '').trim().toLowerCase() === number.toLowerCase();
  });

  if (conflict) {
    const err = new Error(
      `Invoice number "${number}" already exists for this supplier as a saved invoice. Duplicate invoices are not allowed (Tally / accounting).`
    );
    err.status = 409;
    throw err;
  }
}

async function supersedeAbandonedReviewDrafts({ keepInvoiceId, invoiceNumber, now }) {
  const number = String(invoiceNumber || '').trim();
  if (!number || !keepInvoiceId) return;

  // Match by invoice number only — abandoned drafts may lack supplier_id until review
  const { error } = await supabase
    .from('invoices')
    .update({
      status: 'cancelled',
      review_status: 'superseded',
      ocr_warnings: [],
      updated_at: now || new Date().toISOString(),
    })
    .neq('id', keepInvoiceId)
    .eq('invoice_number', number)
    .in('status', ['needs_review', 'extracting', 'saving']);

  if (error) {
    console.warn('Unable to supersede abandoned invoice review drafts:', error.message);
  }
}

const ABANDONABLE_STATUSES = new Set([
  'needs_review',
  'extracting',
  'saving',
  'error',
  'queued',
  'uploading',
]);

/**
 * Discard an unconfirmed OCR draft (Cancel on review / abandoned duplicate).
 * Hard-deletes so it does not linger under Needs review.
 */
async function abandonReviewDraft(invoiceId) {
  const invoice = await getInvoice(invoiceId);
  if (!invoice) {
    const err = new Error('Invoice not found');
    err.status = 404;
    throw err;
  }

  const status = String(invoice.status || '');
  const reviewStatus = String(invoice.review_status || '');

  const isUnconfirmedDraft =
    ABANDONABLE_STATUSES.has(status) || reviewStatus === 'needs_review';

  if (
    !isUnconfirmedDraft ||
    reviewStatus === 'confirmed' ||
    ['paid', 'overdue', 'partial'].includes(status)
  ) {
    const err = new Error('Only unconfirmed OCR drafts can be discarded');
    err.status = 409;
    throw err;
  }

  const { error } = await supabase.from('invoices').delete().eq('id', invoiceId);
  if (error) throw error;
  return { deleted: true, id: invoiceId };
}

async function finalizeOcrReview(invoiceId, doc, invoiceDraft) {
  const classified = await classifyLinesForReview(
    invoiceDraft.supplier_id,
    (invoiceDraft.line_items || []).map((l) => ({
      ...l,
      scanned_description: l.description || '',
    }))
  );

  const enrichedLines = (invoiceDraft.line_items || []).map((line, idx) =>
    enrichLineForReview(
      { ...line, scanned_description: line.description || '' },
      classified[idx] || {}
    )
  );

  const ocrConfidenceLevel = computeOcrConfidence(doc);
  const ocrWarnings = buildOcrWarnings(
    { ...invoiceDraft, line_items: enrichedLines },
    enrichedLines,
    doc,
    ocrConfidenceLevel
  );

  const autoAccept = shouldAutoAccept({
    ocr_confidence_level: ocrConfidenceLevel,
    ocr_warnings: ocrWarnings,
  });

  let reviewStatus = autoAccept ? 'auto_accepted' : 'needs_review';
  let status = autoAccept ? 'pending' : 'needs_review';

  // Never auto-accept a duplicate supplier invoice number into the live AP list.
  if (autoAccept && invoiceDraft.supplier_id && invoiceDraft.invoice_number) {
    try {
      await assertUniqueSupplierInvoiceNumber({
        supplierId: invoiceDraft.supplier_id,
        invoiceNumber: invoiceDraft.invoice_number,
        excludeInvoiceId: invoiceId,
      });
    } catch (dupErr) {
      if (dupErr.status === 409) {
        reviewStatus = 'needs_review';
        status = 'needs_review';
        ocrWarnings.push({
          code: 'duplicate_invoice_number',
          field: 'invoice_number',
          message: dupErr.message,
          severity: 'error',
        });
      } else {
        throw dupErr;
      }
    }
  }

  const fuelMarked = applyFuelUntaxed(enrichedLines);
  const inferred = inferUntaxedLines(fuelMarked, invoiceDraft.tax_items || []);
  const lineItems = inferred.lines;
  let baseAmount = invoiceDraft.base_amount;
  let totalAmount = invoiceDraft.total_amount;
  let taxItems = invoiceDraft.tax_items || [];
  let taxAmount = invoiceDraft.tax_amount;
  const untaxedAmt = untaxedLineTotal(lineItems);
  const taxedAmt = round2(activeLineTotal(lineItems) - untaxedAmt);
  if (taxedAmt <= 0.05 && untaxedAmt > 0.05) {
    taxItems = [];
    taxAmount = 0;
    baseAmount = 0;
    if (!(Number(totalAmount) > 0)) totalAmount = untaxedAmt;
  } else if (inferred.inferred) {
    const reconciledDraft = reconcileInvoiceTotals({
      baseAmount: inferred.baseAmount,
      taxAmount: invoiceDraft.tax_amount,
      roundOff: invoiceDraft.round_off ?? 0,
      totalAmount: invoiceDraft.total_amount,
      untaxedAmount: untaxedAmt,
    });
    baseAmount = reconciledDraft.base_amount;
    totalAmount = reconciledDraft.total_amount;
  }

  const updatePayload = {
    ...invoiceDraft,
    line_items: lineItems,
    tax_items: taxItems,
    tax_amount: taxAmount,
    base_amount: baseAmount,
    total_amount: totalAmount,
    ocr_confidence_level: ocrConfidenceLevel,
    ocr_warnings: ocrWarnings,
    review_status: reviewStatus,
    status,
  };

  const { error } = await supabase.from('invoices').update(updatePayload).eq('id', invoiceId);
    if (error) {
    if (error.code === 'PGRST204') {
      const fallback = { ...updatePayload };
      delete fallback.ocr_confidence_level;
      delete fallback.ocr_warnings;
      delete fallback.review_status;
      delete fallback.reviewed_at;
      delete fallback.reviewed_by;
      console.warn(
        'invoices is missing OCR review columns. Run server/migrations/20260823_invoice_ocr_review.sql in Supabase. Saving without those columns.'
      );
      const retry = await supabase.from('invoices').update(fallback).eq('id', invoiceId);
      if (retry.error) throw retry.error;
    } else {
      throw error;
    }
  }

  const invoice = await getInvoice(invoiceId);

  return {
    invoice,
    needs_review: !autoAccept,
    ocr_confidence_level: ocrConfidenceLevel,
    warning_count: ocrWarnings.length,
    ocr_warnings: ocrWarnings,
  };
}

module.exports = {
  AUTO_ACCEPT_THRESHOLD,
  normalizeDescription,
  computeOcrConfidence,
  buildOcrWarnings,
  shouldAutoAccept,
  classifyLinesForReview,
  buildReviewPayload,
  confirmReview,
  createSupplierForInvoice,
  finalizeOcrReview,
  upsertAliases,
  lookupAlias,
  enrichLineForReview,
  reconcileInvoiceTotals,
  assertUniqueSupplierInvoiceNumber,
  abandonReviewDraft,
};
