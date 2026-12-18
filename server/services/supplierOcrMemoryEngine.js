/**
 * Supplier OCR memory — learn stable identity fields from confirmed reviews,
 * apply them to later OCR drafts without touching PaddleOCR latency.
 */
const { getDb } = require('../lib/db');

let _supabase = null;
function db() {
  if (_supabase) return _supabase;
  _supabase = getDb();
  return _supabase;
}

const MEMORY_VERSION = 1;

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function isWeakGstin(value) {
  const g = String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return g.length < 15;
}

const OWN_COMPANY_NAME_RE =
  /\bdas\s*c\s*n\s*c\b|\bdas\s*cnc\b|\bdas\s*cnc\s*(?:products?\s*)?(?:pvt|private)?\s*(?:ltd|limited)?\b/i;

function isWeakName(value) {
  const n = clean(value);
  if (!n) return true;
  if (n.length < 4) return true;
  if (OWN_COMPANY_NAME_RE.test(n)) return true;
  // Address-like OCR noise used as "name"
  if (
    /district|kanchee|layout|cross|peenya|industrial|fac\.|sipcot/i.test(n) &&
    !/pvt|ltd|limited|llp|company|works|enterprises|board|restaurant|petro/i.test(n)
  ) {
    return true;
  }
  const letters = (n.match(/[A-Za-z]/g) || []);
  if (letters.length < 5) return true;
  const vowels = letters.filter((c) => /[aeiou]/i.test(c)).length;
  if (letters.length >= 8 && vowels / letters.length < 0.12) return true;
  return false;
}

function taxModeFromItems(taxItems) {
  const items = Array.isArray(taxItems) ? taxItems : [];
  const kinds = items
    .map((t) => String(t?.kind || '').toUpperCase())
    .filter(Boolean);
  if (!kinds.length) return null;
  const rates = items
    .map((t) => Number(t?.rate))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (kinds.includes('IGST') && !kinds.includes('CGST') && !kinds.includes('SGST')) {
    return { mode: 'igst', rates: rates.length ? [rates[0]] : [18] };
  }
  if (kinds.includes('CGST') || kinds.includes('SGST')) {
    const cgst = items.find((t) => String(t?.kind || '').toUpperCase() === 'CGST');
    const rate = Number(cgst?.rate);
    return {
      mode: 'cgst_sgst',
      rates: Number.isFinite(rate) && rate > 0 ? [rate, rate] : rates.slice(0, 2),
    };
  }
  return { mode: 'other', rates };
}

function emptyMemory() {
  return {
    version: MEMORY_VERSION,
    samples: 0,
    document_type: null,
    supplier: {},
    bank: {},
    tax: null,
    layout: {},
    invoice: {},
    updated_at: null,
  };
}

function normalizeMemory(raw) {
  const base = emptyMemory();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    version: Number(raw.version) || MEMORY_VERSION,
    samples: Number(raw.samples) || 0,
    document_type: clean(raw.document_type),
    supplier: raw.supplier && typeof raw.supplier === 'object' ? { ...raw.supplier } : {},
    bank: raw.bank && typeof raw.bank === 'object' ? { ...raw.bank } : {},
    tax: raw.tax && typeof raw.tax === 'object' ? { ...raw.tax } : null,
    layout: raw.layout && typeof raw.layout === 'object' ? { ...raw.layout } : {},
    invoice: raw.invoice && typeof raw.invoice === 'object' ? { ...raw.invoice } : {},
    updated_at: raw.updated_at || null,
  };
}

function mergeLayout(existing, patch) {
  const out = { ...(existing || {}) };
  const nextCols = patch?.columns;
  if (nextCols && typeof nextCols === 'object' && !Array.isArray(nextCols)) {
    const cols = { ...(out.columns || {}) };
    for (const [role, ratio] of Object.entries(nextCols)) {
      const n = Number(ratio);
      if (!Number.isFinite(n) || n < 0 || n > 1) continue;
      // Running average so one noisy OCR does not lock the profile
      if (Number.isFinite(Number(cols[role]))) {
        cols[role] = Math.round(((Number(cols[role]) + n) / 2) * 10000) / 10000;
      } else {
        cols[role] = Math.round(n * 10000) / 10000;
      }
    }
    out.columns = cols;
  }
  return out;
}

function inferInvoiceLabelPattern(invoiceNumber) {
  const num = clean(invoiceNumber);
  if (!num) return null;
  // Remember a coarse pattern class for debugging / future extract hints
  if (/^CM[\/-]?\d+/i.test(num)) return 'cash_memo';
  if (/^INV/i.test(num)) return 'invoice';
  if (/^\d{2,6}$/.test(num)) return 'numeric';
  if (/[A-Za-z].*\d|\d.*[A-Za-z]/.test(num)) return 'alphanumeric';
  return 'other';
}

const MAX_NUMBER_SHAPES = 5;

function normGstin(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** "C/26-27/297" → "C/99-99/999": digits become 9, letters/punctuation kept. */
function invoiceNumberShape(number) {
  const text = String(number || '').replace(/\s+/g, '').toUpperCase();
  return text ? text.replace(/\d/g, '9') : null;
}

function shapeRegex(shape) {
  const parts = [];
  const re = /9+|[^9]/g;
  let m;
  while ((m = re.exec(shape)) !== null) {
    const tok = m[0];
    if (tok[0] === '9') {
      // Serial counters grow a digit now and then (0999 → 1000)
      parts.push(`\\d{${Math.max(1, tok.length - 1)},${tok.length + 1}}`);
    } else {
      parts.push(tok.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
    }
  }
  return new RegExp(`^${parts.join('')}$`, 'i');
}

function numberFitsShapes(number, shapes) {
  const text = String(number || '').replace(/\s+/g, '');
  if (!text || !Array.isArray(shapes)) return false;
  return shapes.some((s) => typeof s === 'string' && s && shapeRegex(s.toUpperCase()).test(text));
}

function learnedShapes(memInvoice) {
  const shapes = Array.isArray(memInvoice?.number_shapes)
    ? memInvoice.number_shapes.filter((s) => typeof s === 'string' && s)
    : [];
  const lastShape = invoiceNumberShape(memInvoice?.last_number);
  if (lastShape && !shapes.includes(lastShape)) shapes.push(lastShape);
  return shapes;
}

function mergeIdentity(target, patch) {
  const out = { ...(target || {}) };
  for (const [key, value] of Object.entries(patch || {})) {
    const v = clean(value);
    if (v) out[key] = v;
  }
  return out;
}

/**
 * Pure: fill empty/weak OCR identity fields from memory. Never touches amounts.
 */
function applyOcrMemory(ocrResult, memory) {
  if (!ocrResult || typeof ocrResult !== 'object') return ocrResult;
  const mem = normalizeMemory(memory);
  if (!mem.samples && !mem.supplier?.gstin && !mem.bank?.account_number && !mem.supplier?.name) {
    return ocrResult;
  }

  const next = {
    ...ocrResult,
    supplier: { ...(ocrResult.supplier || {}) },
    invoice: { ...(ocrResult.invoice || {}) },
    bank: { ...(ocrResult.bank || {}) },
    tax_lines: Array.isArray(ocrResult.tax_lines) ? [...ocrResult.tax_lines] : [],
    totals: { ...(ocrResult.totals || {}) },
  };

  let applied = false;
  const memSup = mem.supplier || {};
  const memBank = mem.bank || {};

  if (isWeakGstin(next.supplier.gstin) && clean(memSup.gstin)) {
    next.supplier.gstin = clean(memSup.gstin);
    if (next.supplier.gstin.length >= 12) {
      next.supplier.pan = next.supplier.gstin.slice(2, 12);
    }
    if (clean(memSup.billing_state)) {
      next.supplier.billing_state = clean(memSup.billing_state);
    } else if (/^\d{2}/.test(next.supplier.gstin)) {
      // leave state to downstream; GSTIN prefix is enough for resolve
    }
    applied = true;
  }

  const memName = clean(memSup.name);
  const sameGstin = Boolean(
    normGstin(memSup.gstin) && normGstin(memSup.gstin) === normGstin(next.supplier.gstin)
  );
  if (
    memName &&
    !OWN_COMPANY_NAME_RE.test(memName) &&
    (isWeakName(next.supplier.name) || sameGstin)
  ) {
    // GSTIN is the identity; the ERP-confirmed name beats any letterhead read
    if (next.supplier.name !== memName) {
      next.supplier.name = memName;
      applied = true;
    }
  }

  // Invoice number must fit a shape this supplier has used before
  const shapes = learnedShapes(mem.invoice);
  if (shapes.length && sameGstin && !numberFitsShapes(next.invoice.number, shapes)) {
    const candidates = Array.isArray(next.invoice.number_candidates)
      ? next.invoice.number_candidates
      : [];
    const hit = candidates.find((c) => numberFitsShapes(c, shapes));
    if (hit) {
      next.invoice.number = hit;
      applied = true;
    }
  }

  if (!clean(next.supplier.billing_address) && clean(memSup.billing_address)) {
    next.supplier.billing_address = clean(memSup.billing_address);
    applied = true;
  }
  if (!clean(next.supplier.current_address) && clean(memSup.current_address || memSup.billing_address)) {
    next.supplier.current_address = clean(memSup.current_address || memSup.billing_address);
    applied = true;
  }
  if (!clean(next.supplier.billing_state) && clean(memSup.billing_state)) {
    next.supplier.billing_state = clean(memSup.billing_state);
    applied = true;
  }

  if (!clean(next.bank.account_number) && clean(memBank.account_number)) {
    next.bank.account_number = clean(memBank.account_number);
    applied = true;
  }
  if (!clean(next.bank.ifsc) && clean(memBank.ifsc)) {
    next.bank.ifsc = clean(memBank.ifsc);
    applied = true;
  }

  const taxTotal = Number(next.totals?.tax_amount);
  const hasTaxTotal = Number.isFinite(taxTotal) && taxTotal > 0;
  if ((!next.tax_lines || next.tax_lines.length === 0) && hasTaxTotal && mem.tax?.mode) {
    const base = Number(next.totals?.base_amount) || null;
    if (mem.tax.mode === 'igst') {
      const rate = Number(mem.tax.rates?.[0]) || 18;
      next.tax_lines = [
        { kind: 'IGST', rate, base, amount: taxTotal },
      ];
      applied = true;
    } else if (mem.tax.mode === 'cgst_sgst') {
      const rate = Number(mem.tax.rates?.[0]) || 9;
      const half = Math.round((taxTotal / 2) * 100) / 100;
      next.tax_lines = [
        { kind: 'CGST', rate, base, amount: half },
        { kind: 'SGST', rate, base, amount: Math.round((taxTotal - half) * 100) / 100 },
      ];
      applied = true;
    }
  }

  if (applied) {
    next.ocr_memory_applied = true;
    if (mem.document_type && !next.document_type) {
      next.document_type = mem.document_type;
    }
  }

  return next;
}

function buildPatchFromConfirmed({ invoice, supplierRow, body }) {
  const raw = invoice?.raw_ocr_response || {};
  const joined = invoice?.suppliers || supplierRow || {};
  const taxItems = Array.isArray(body?.tax_items)
    ? body.tax_items
    : Array.isArray(invoice?.tax_items)
      ? invoice.tax_items
      : [];

  const gstin =
    clean(joined.GSTIN) ||
    clean(joined.gstin) ||
    clean(raw?.supplier?.gstin);

  const name = clean(joined.name) || clean(joined.ledger_name) || clean(raw?.supplier?.name);

  const billingAddress =
    clean(joined.billing_address) ||
    clean(raw?.supplier?.billing_address) ||
    clean(raw?.supplier?.current_address);

  const billingState = clean(joined.state) || clean(raw?.supplier?.billing_state);

  const accountNumber =
    clean(joined.account_number) || clean(raw?.bank?.account_number);
  const ifsc = clean(joined.IFSC) || clean(joined.ifsc) || clean(raw?.bank?.ifsc);

  const documentType = clean(raw?.document_type);
  const tax = taxModeFromItems(taxItems);

  const invoiceNumber =
    clean(body?.invoice_number) ||
    clean(invoice?.invoice_number) ||
    clean(raw?.invoice?.number);

  const detectedLayout =
    (raw?.detected_layout && typeof raw.detected_layout === 'object'
      ? raw.detected_layout
      : null) ||
    (body?.detected_layout && typeof body.detected_layout === 'object'
      ? body.detected_layout
      : null);

  return {
    document_type: documentType,
    supplier: {
      name,
      gstin,
      billing_address: billingAddress,
      current_address: billingAddress,
      billing_state: billingState,
      pan: gstin && gstin.length >= 12 ? gstin.slice(2, 12) : null,
    },
    bank: {
      account_number: accountNumber,
      ifsc,
    },
    tax,
    layout: detectedLayout || {},
    invoice: {
      number_label_pattern: inferInvoiceLabelPattern(invoiceNumber),
      last_number: invoiceNumber,
      number_shape: invoiceNumberShape(invoiceNumber),
    },
  };
}

function mergeMemory(existing, patch) {
  const mem = normalizeMemory(existing);
  mem.samples = (Number(mem.samples) || 0) + 1;
  mem.version = MEMORY_VERSION;
  mem.updated_at = new Date().toISOString();

  if (clean(patch.document_type)) {
    mem.document_type = clean(patch.document_type);
  }
  mem.supplier = mergeIdentity(mem.supplier, patch.supplier);
  mem.bank = mergeIdentity(mem.bank, patch.bank);
  if (patch.tax && patch.tax.mode) {
    mem.tax = {
      mode: patch.tax.mode,
      rates: Array.isArray(patch.tax.rates) ? patch.tax.rates : [],
    };
  }
  if (patch.layout) {
    mem.layout = mergeLayout(mem.layout, patch.layout);
  }
  if (patch.invoice && typeof patch.invoice === 'object') {
    const { number_shape: shape, ...scalars } = patch.invoice;
    const prevShapes = Array.isArray(mem.invoice?.number_shapes)
      ? mem.invoice.number_shapes
      : [];
    mem.invoice = mergeIdentity(mem.invoice, scalars);
    if (shape) {
      mem.invoice.number_shapes = [shape, ...prevShapes.filter((s) => s !== shape)].slice(
        0,
        MAX_NUMBER_SHAPES
      );
    } else if (prevShapes.length) {
      mem.invoice.number_shapes = prevShapes;
    }
  }
  return mem;
}

async function loadSupplierOcrMemory(supplierId) {
  if (!supplierId) return emptyMemory();
  const { data, error } = await db()
    .from('suppliers')
    .select('ocr_memory')
    .eq('id', supplierId)
    .maybeSingle();
  if (error) {
    if (error.code === '42703' || /ocr_memory/i.test(error.message || '')) {
      return emptyMemory();
    }
    throw error;
  }
  return normalizeMemory(data?.ocr_memory);
}

/**
 * Learn from a confirmed review. Never throws to caller — logs and returns.
 */
async function learnFromConfirmedInvoice(invoice, body = {}) {
  try {
    const supplierId = body.supplier_id || invoice?.supplier_id;
    if (!supplierId) return null;

    const { data: supplierRow, error: readErr } = await db()
      .from('suppliers')
      .select('id, name, ledger_name, GSTIN, state, billing_address, account_number, IFSC, ocr_memory')
      .eq('id', supplierId)
      .maybeSingle();

    if (readErr) {
      if (readErr.code === '42703' || /ocr_memory/i.test(readErr.message || '')) {
        console.warn('supplier ocr_memory column missing — skip learn');
        return null;
      }
      throw readErr;
    }
    if (!supplierRow) return null;

    const patch = buildPatchFromConfirmed({ invoice, supplierRow, body });
    const next = mergeMemory(supplierRow.ocr_memory, patch);

    const { error: writeErr } = await db()
      .from('suppliers')
      .update({
        ocr_memory: next,
        updated_at: new Date().toISOString(),
      })
      .eq('id', supplierId);

    if (writeErr) {
      if (writeErr.code === '42703' || /ocr_memory/i.test(writeErr.message || '')) {
        console.warn('supplier ocr_memory column missing — skip learn');
        return null;
      }
      throw writeErr;
    }
    return next;
  } catch (err) {
    console.error('learnFromConfirmedInvoice failed:', err.message || err);
    return null;
  }
}

module.exports = {
  applyOcrMemory,
  learnFromConfirmedInvoice,
  loadSupplierOcrMemory,
  normalizeMemory,
  emptyMemory,
  isWeakGstin,
  isWeakName,
  taxModeFromItems,
  buildPatchFromConfirmed,
  mergeMemory,
  mergeLayout,
  inferInvoiceLabelPattern,
  invoiceNumberShape,
  numberFitsShapes,
};
