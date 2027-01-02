const axios = require('axios');
const FormData = require('form-data');
const { getDb } = require('../lib/db');
const { uploadFile } = require('../lib/storage');
const { findExistingSupplier, supplierPayloadFromOcrDoc } = require('./girnSupplierEngine');
const { finalizeOcrReview } = require('./invoiceReviewEngine');
const { applyOcrMemory } = require('./supplierOcrMemoryEngine');
const {
  isFuelDocument,
  isFuelLineDescription,
  isGstTaxKind,
  normalizeTaxKind,
  isTaxOptionalDocument,
  keepsNamedTaxKinds,
  invoiceDocumentType,
  hasPrintedTax,
} = require('./invoiceFuelLine');

const supabase = getDb();

/** Cached probe: invoices.uploaded_by may not exist until migration is applied. */
let uploadedByColumnSupported = null;

async function invoicesSupportUploadedBy() {
  if (uploadedByColumnSupported != null) return uploadedByColumnSupported;
  const { error } = await supabase.from('invoices').select('uploaded_by').limit(1);
  uploadedByColumnSupported = !error;
  if (error) {
    console.warn(
      'invoices.uploaded_by missing — apply server/migrations/20261212_invoice_upload_audit.sql'
    );
  }
  return uploadedByColumnSupported;
}

function normalizeOcrParseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://127.0.0.1:8002/parse';
  return /\/parse$/i.test(trimmed) ? trimmed : `${trimmed}/parse`;
}

const INVOICE_OCR_URL = normalizeOcrParseUrl(process.env.INVOICE_OCR_URL);
const INVOICE_OCR_HEALTH_URL =
  process.env.INVOICE_OCR_HEALTH_URL ||
  INVOICE_OCR_URL.replace(/\/parse\/?$/, '/health');
const INVOICE_OCR_TIMEOUT_MS = Number(process.env.INVOICE_OCR_TIMEOUT_MS) || 300000;

const MONTHS = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function emptyToNull(value) {
  if (value == null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  return value;
}

function toNumberOrNull(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = String(value).trim();
  if (!text) return null;
  // OCR often uses unicode minus / parentheses for credit round-off.
  text = text
    .replace(/[−–—]/g, '-')
    .replace(/,/g, '')
    .replace(/\s+/g, '');
  const paren = /^\((.*)\)$/.exec(text);
  if (paren) text = `-${paren[1]}`;
  const n = Number(text.replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Normalize OCR date strings (DD-MM-YYYY, DD.MM.YYYY, DD-Mon-YY, ISO) to YYYY-MM-DD. */
function toIsoDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);

  let match = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (match) {
    const day = match[1].padStart(2, '0');
    const month = match[2].padStart(2, '0');
    return `${match[3]}-${month}-${day}`;
  }

  match = raw.match(/^(\d{1,2})[./\s-]+([A-Za-z]{3,})[./\s-]+(\d{2,4})$/);
  if (match) {
    const month = MONTHS[match[2].slice(0, 3).toLowerCase()];
    if (!month) return null;
    let year = Number(match[3]);
    if (year < 100) year += year >= 70 ? 1900 : 2000;
    return `${year}-${String(month).padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return null;
}

function ymdPartsIst(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return ymdPartsIst(new Date());
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const pick = (type) => Number(parts.find((p) => p.type === type)?.value);
  return { year: pick('year'), month: pick('month'), day: pick('day') };
}

function isoDateUtc(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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

function addDaysYmd(isoDate, days) {
  const raw = String(isoDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const n = Number(days);
  if (!Number.isFinite(n)) return null;
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function nextRegisterSerial(createdAt) {
  const { year, month } = ymdPartsIst(createdAt);
  const start = new Date(`${isoDateUtc(year, month, 1)}T00:00:00+05:30`).toISOString();
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  const end = new Date(`${isoDateUtc(nextYear, nextMonth, 1)}T00:00:00+05:30`).toISOString();

  const { count, error } = await supabase
    .from('invoices')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', start)
    .lt('created_at', end)
    .not('register_serial', 'is', null);

  if (error) throw error;
  const n = (count || 0) + 1;
  return `A${String(n).padStart(2, '0')}`;
}

function normalizeDiaDescription(text) {
  return String(text || '')
    .replace(/[Øø⌀∅φΦ]/g, 'dia ')
    .replace(/\b(?:dia|diameter)\.?\b/gi, 'dia ')
    // OCR often reads ø3.91 as 03.91 / O3.91 before a tool word
    .replace(
      /(?<![A-Za-z0-9.])[O0oQ]\s*(\d+\.\d{1,3})\s*(?=(?:SC\s*)?REAMER|DRILL|END\s*MILL|CUTTER|TAP\b|DIE\b|HSS|CARBIDE|INSERT|MM\b)/gi,
      'dia $1 '
    )
    .replace(/\bSCREAMER\b/gi, 'SC REAMER')
    .replace(/(\d)(SC\s*REAMER)/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLineKey(text) {
  return normalizeDiaDescription(text)
    .toLowerCase()
    .replace(/[×x]/gi, ' x ')
    .replace(/[^a-z0-9.\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sizeTokenFromKey(key) {
  const dia = String(key || '').match(/\bdia\s+(\d+(?:\.\d+)?)/);
  if (dia) return dia[1];
  const ream = String(key || '').match(/(\d+\.\d{1,3})\s+(?:sc\s*)?ream/);
  return ream ? ream[1] : '';
}

function normalizeLineItems(ocrResult) {
  const lines = Array.isArray(ocrResult?.line_items) ? ocrResult.line_items : [];
  // A fuel slip that prints its own tax rows is billed as taxable.
  const fuelDoc = isFuelDocument(ocrResult) && !hasPrintedTax(ocrResult?.tax_lines);
  const mapped = lines.map((item) => {
    const description = normalizeDiaDescription(String(item?.description || '').trim());
    return {
      description,
      scanned_description: description,
      quantity: toNumberOrNull(item?.quantity),
      unit: '',
      unit_price: toNumberOrNull(item?.unit_price),
      discount: toNumberOrNull(item?.discount) ?? 0,
      total: toNumberOrNull(item?.total),
      round_off: toNumberOrNull(item?.round_off) ?? 0,
      taxable:
        fuelDoc || (isFuelLineDescription(description) && !isFuelDocument(ocrResult)) ? false : true,
    };
  });

  // Merge only true OCR duplicates — never collapse distinct dia sizes or
  // different qty/amount rows (that was turning 2 reamers into qty 2040).
  const out = [];
  for (const line of mapped) {
    const key = normalizeLineKey(line.description);
    const size = sizeTokenFromKey(key);
    const existing = out.find((row) => {
      const rowKey = normalizeLineKey(row.description);
      if (!key || !rowKey) return false;
      const rowSize = sizeTokenFromKey(rowKey);
      if (size && rowSize && size !== rowSize) return false;
      const qtyA = line.quantity;
      const qtyB = row.quantity;
      const totA = line.total;
      const totB = row.total;
      // Different economics ⇒ different invoice lines
      if (
        qtyA != null &&
        qtyB != null &&
        Math.abs(Number(qtyA) - Number(qtyB)) > 0.01 &&
        totA != null &&
        totB != null &&
        Math.abs(Number(totA) - Number(totB)) > 0.05
      ) {
        return false;
      }
      // STRICT: only merge exact normalized names. Substring merges collapsed
      // distinct tool sizes / wrapped names into one fake row.
      if (key === rowKey) return true;
      return false;
    });
    if (!existing) {
      out.push(line);
      continue;
    }
    if (String(line.description || '').length > String(existing.description || '').length) {
      existing.description = line.description;
      existing.scanned_description = line.description;
    }
    // Same-name true duplicate: keep max qty/total (do not sum — summing was
    // the 2-row → qty 2040 bug when OCR lost the diameter digit).
    if (existing.quantity == null && line.quantity != null) {
      existing.quantity = line.quantity;
    }
    if (existing.total == null && line.total != null) {
      existing.total = line.total;
    }
    if (existing.unit_price == null && line.unit_price != null) {
      existing.unit_price = line.unit_price;
    }
    if (!existing.discount && line.discount) {
      existing.discount = line.discount;
    }
  }
  return out;
}

function normalizeTaxItems(ocrResult) {
  const documentType = invoiceDocumentType(ocrResult);
  const taxOptional = isTaxOptionalDocument(documentType) || isFuelDocument(ocrResult);
  // Electricity "Electricity Tax", slip "VAT"/"Cess": keep the printed name.
  const namedKinds = keepsNamedTaxKinds(documentType) || taxOptional;
  const lines = Array.isArray(ocrResult?.tax_lines) ? ocrResult.tax_lines : [];
  const mapped = lines
    .map((item) => {
      let kind = null;
      if (isGstTaxKind(item?.kind)) kind = String(item.kind).trim().toUpperCase();
      else if (namedKinds) kind = normalizeTaxKind(item?.kind, 'Tax');
      return {
        kind,
        rate: toNumberOrNull(item?.rate),
        base: toNumberOrNull(item?.base),
        amount: toNumberOrNull(item?.amount),
      };
    })
    .filter((item) => item.amount || item.rate);

  if (namedKinds) return mapped;
  if (mapped.length) {
    // Fill missing kinds when OCR omitted them (rate/pairing heuristics)
    const missing = mapped.filter((t) => !t.kind);
    if (missing.length === mapped.length && mapped.length === 2) {
      const r0 = Number(mapped[0].rate) || 0;
      const r1 = Number(mapped[1].rate) || 0;
      const asPct = (r) => (r > 0 && r <= 1 ? r * 100 : r);
      if (Math.abs(asPct(r0) - asPct(r1)) < 0.6 && asPct(r0) <= 14) {
        mapped[0].kind = 'CGST';
        mapped[1].kind = 'SGST';
      }
    } else if (missing.length === mapped.length && mapped.length === 1) {
      const r = Number(mapped[0].rate) || 0;
      const pct = r > 0 && r <= 1 ? r * 100 : r;
      mapped[0].kind = pct <= 14 ? 'CGST' : 'IGST';
    } else {
      for (const t of missing) {
        const r = Number(t.rate) || 0;
        const pct = r > 0 && r <= 1 ? r * 100 : r;
        if (pct <= 14) {
          t.kind = mapped.some((x) => x.kind === 'CGST') ? 'SGST' : 'CGST';
        } else {
          t.kind = 'IGST';
        }
      }
    }
    return mapped;
  }
  // Thermal slips / electricity bills: no printed tax means no tax.
  if (taxOptional) return [];

  const taxAmount = toNumberOrNull(ocrResult?.totals?.tax_amount);
  const baseAmount = toNumberOrNull(ocrResult?.totals?.base_amount);
  const grandTotal = toNumberOrNull(ocrResult?.totals?.total_amount);
  const roundOff = toNumberOrNull(ocrResult?.totals?.round_off) || 0;

  let resolvedTax = taxAmount;
  if (!(resolvedTax > 0) && baseAmount > 0 && grandTotal > 0) {
    // grand = base + tax + signed round  ⇒  tax = grand − base − round
    resolvedTax = Math.round((grandTotal - baseAmount - roundOff) * 100) / 100;
  }
  const fuelSlip = isFuelDocument(ocrResult);
  const totalsClosedWithoutTax =
    grandTotal > 0 &&
    baseAmount > 0 &&
    Math.abs(grandTotal - baseAmount - roundOff) <= 1.5 &&
    !(taxAmount > 0);
  if (fuelSlip || totalsClosedWithoutTax) {
    return [];
  }
  if (!(resolvedTax > 0) && baseAmount > 0) {
    // Still invent default 18% GST when OCR omitted tax lines entirely.
    resolvedTax = Math.round(baseAmount * 0.18 * 100) / 100;
  }
  if (!(resolvedTax > 0)) return [];

  const COMPANY_STATE = '29';
  const gstin = String(ocrResult?.supplier?.gstin || ocrResult?.supplier?.GSTIN || '');
  const stateCode = /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : '';
  const billingState = String(
    ocrResult?.supplier?.billing_state || ocrResult?.supplier?.state || ''
  ).trim();
  const isIntraState = !stateCode
    ? !billingState || /karnataka|^ka$/i.test(billingState)
    : stateCode === COMPANY_STATE;

  const rawRate =
    baseAmount > 0 ? Math.round((resolvedTax / baseAmount) * 10000) / 100 : 18;
  const fullRates = [5, 12, 18, 28];
  const matched = fullRates.find((r) => Math.abs(r - rawRate) < 0.35);
  const fullRate = matched || (rawRate > 0.5 && rawRate < 40 ? rawRate : 18);

  if (isIntraState) {
    const halfRate = Math.round((fullRate / 2) * 100) / 100;
    const half = Math.round((resolvedTax / 2) * 100) / 100;
    return [
      { kind: 'CGST', rate: halfRate, base: baseAmount, amount: half },
      {
        kind: 'SGST',
        rate: halfRate,
        base: baseAmount,
        amount: Math.round((resolvedTax - half) * 100) / 100,
      },
    ];
  }

  return [{ kind: 'IGST', rate: fullRate, base: baseAmount, amount: resolvedTax }];
}

async function updateInvoiceStatus(invoiceId, status, extra = null) {
  const patch = { status };
  if (extra && typeof extra === 'object') {
    Object.assign(patch, extra);
  }
  const { error } = await supabase
    .from('invoices')
    .update(patch)
    .eq('id', invoiceId);

  if (error) throw error;
}

async function getInvoice(invoiceId) {
  const { data, error } = await supabase
    .from('invoices')
    .select(`*,
      suppliers(
        id,
        name,
        ledger_name,
        tally_expense_ledger_type,
        tally_voucher_type,
        tally_journal_ledger,
        billing_address,
        account_number,
        ifsc,
        GSTIN,
        state,
        credit_period_days
      )`)
    .eq('id', invoiceId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function resolveSupplier(ocrResult) {
  const payload = supplierPayloadFromOcrDoc(ocrResult);
  const name = String(payload.name || '').trim();
  const gstin = String(payload.GSTIN || '').trim();

  if (!name && !gstin) {
    return null;
  }

  try {
    // Never auto-create during OCR — review UI asks the user once.
    return await findExistingSupplier(payload);
  } catch (err) {
    console.error('Supplier resolve error:', err);
    return null;
  }
}

/** Soft warm-up so Render cold starts happen before the multipart upload. */
async function warmInvoiceOcr() {
  try {
    await axios.get(INVOICE_OCR_HEALTH_URL, { timeout: 60000 });
  } catch (err) {
    console.warn('Invoice OCR health warm-up failed (continuing):', err.message);
  }
}

function buildOcrForm(file, ocrMemory = null) {
  const form = new FormData();
  const filename = file.originalname || 'invoice.pdf';
  const mime = file.mimetype || 'application/pdf';
  form.append('document', file.buffer, {
    filename,
    contentType: mime,
  });
  if (ocrMemory && typeof ocrMemory === 'object') {
    form.append('ocr_memory', JSON.stringify(ocrMemory));
  }
  return form;
}

function wrapOcrError(err) {
  const status = err.response?.status;
  let detail =
    err.response?.data?.detail ||
    err.response?.data?.error ||
    err.message ||
    'Invoice OCR request failed';

  if (!err.response && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
    detail =
      `Cannot reach Invoice OCR at ${INVOICE_OCR_URL}. ` +
      'Start it with start_ocr_windows.bat or: uvicorn app.main:app --host 127.0.0.1 --port 8002 --workers 1';
  } else if (!err.response && err.code === 'ECONNRESET') {
    detail =
      `Invoice OCR at ${INVOICE_OCR_URL} closed the connection (ECONNRESET). ` +
      'The OCR process likely crashed mid-parse. Restart with start_ocr_windows.bat ' +
      '(OCR_ENABLE_MKLDNN=false, single-thread PP-OCRv4) and try again.';
  } else if (!err.response && err.code === 'ECONNABORTED') {
    detail = `OCR request timed out after ${INVOICE_OCR_TIMEOUT_MS}ms`;
  }

  const wrapped = new Error(
    typeof detail === 'string' ? detail : JSON.stringify(detail)
  );
  wrapped.status = status || 502;
  return wrapped;
}

/**
 * @param {object} file
 * @param {object} [options]
 * @param {object} [options.ocrMemory] suppliers.ocr_memory blob for layout/identity hints
 */
async function parseInvoiceWithCustomOcr(file, options = {}) {
  if (!file?.buffer?.length) {
    throw new Error('Empty invoice file');
  }

  await warmInvoiceOcr();

  try {
    const form = buildOcrForm(file, options.ocrMemory || null);
    const { data } = await axios.post(INVOICE_OCR_URL, form, {
      timeout: INVOICE_OCR_TIMEOUT_MS,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      headers: {
        ...form.getHeaders(),
        Accept: 'application/json',
      },
    });
    return data;
  } catch (err) {
    throw wrapOcrError(err);
  }
}

/**
 * @param {object} file multer-like { buffer, originalname, mimetype }
 * @param {string|null} uploadedBy
 * @param {object} [options]
 * @param {string} [options.preferredRegisterSerial]
 * @param {string} [options.importSource]
 * @param {string} [options.importFilename]
 * @param {string} [options.importPath]
 * @param {string} [options.initialStatus] default extracting
 * @param {string|null} [options.importError]
 */
async function uploadInvoiceFile(file, uploadedBy = null, options = {}) {
  const fileName = `invoices/${Date.now()}_${file.originalname || 'invoice.pdf'}`;

  const publicUrl = await uploadFile('invoices', fileName, file.buffer, {
    contentType: file.mimetype,
  });

  const preferred =
    options.preferredRegisterSerial != null
      ? String(options.preferredRegisterSerial).trim().toUpperCase()
      : '';

  const insertRow = {
    status: options.initialStatus || 'extracting',
    file_url: publicUrl,
  };
  if (preferred) insertRow.register_serial = preferred;
  if (options.importSource) insertRow.import_source = options.importSource;
  if (options.importFilename) insertRow.import_filename = options.importFilename;
  if (options.importPath) insertRow.import_path = options.importPath;
  if (options.importSource) insertRow.imported_at = new Date().toISOString();
  if (options.importError != null) insertRow.import_error = options.importError;
  if (uploadedBy && (await invoicesSupportUploadedBy())) {
    insertRow.uploaded_by = uploadedBy;
  }

  let { data: invoice, error: dbError } = await supabase
    .from('invoices')
    .insert(insertRow)
    .select()
    .single();

  // Older DBs may lack folder-import columns until migration is applied.
  if (
    dbError &&
    (dbError.code === 'PGRST204' || /import_/i.test(dbError.message || ''))
  ) {
    console.warn(
      'invoices import_* columns missing — apply server/migrations/20261212_invoice_folder_import.sql'
    );
    const fallback = { ...insertRow };
    delete fallback.import_source;
    delete fallback.import_filename;
    delete fallback.import_path;
    delete fallback.imported_at;
    delete fallback.import_error;
    const retry = await supabase.from('invoices').insert(fallback).select().single();
    invoice = retry.data;
    dbError = retry.error;
  }

  if (dbError) throw dbError;

  try {
    const { recordActivityEvent, EVENT_TYPES } = require('./activityFeedEngine');
    void recordActivityEvent({
      eventType: EVENT_TYPES.PURCHASE_INVOICE_UPLOADED,
      title:
        options.importSource === 'folder'
          ? 'Purchase invoice imported from folder'
          : 'Purchase invoice uploaded',
      body: file.originalname || 'invoice.pdf',
      entityType: 'purchase_invoice',
      entityId: invoice.id,
      href: `/invoices/${invoice.id}/review`,
      actorId: uploadedBy || null,
      payload: {
        file_name: file.originalname || null,
        import_source: options.importSource || null,
        register_serial: preferred || null,
        permanent: true,
      },
    });
  } catch (auditErr) {
    console.error('Invoice upload audit event failed:', auditErr.message || auditErr);
  }

  return { invoice, file, publicUrl };
}

async function processInvoiceOCR(invoiceId, file, publicUrl, options = {}) {
  // When the caller already knows the supplier (e.g. folder import), send
  // layout/identity memory into InvoiceOCR so column maps apply during extract.
  let priorMemory = options.ocrMemory || null;
  if (!priorMemory && options.supplierId) {
    try {
      const { loadSupplierOcrMemory } = require('./supplierOcrMemoryEngine');
      priorMemory = await loadSupplierOcrMemory(options.supplierId);
      if (!priorMemory?.samples && !priorMemory?.layout?.columns) {
        priorMemory = null;
      }
    } catch (memLoadErr) {
      console.warn('Load prior OCR memory failed:', memLoadErr.message || memLoadErr);
      priorMemory = null;
    }
  }

  let ocrResult = await parseInvoiceWithCustomOcr(file, {
    ocrMemory: priorMemory,
  });

  await updateInvoiceStatus(invoiceId, 'saving', { import_error: null });

  // Resolve supplier from OCR, then fill empty/weak identity from OCR memory.
  let supplierId = options.supplierId || (await resolveSupplier(ocrResult));
  const invoiceDate = toIsoDate(ocrResult?.invoice?.date);
  let dueDate = toIsoDate(ocrResult?.invoice?.due_date);
  let creditPeriodDays = daysBetweenYmd(invoiceDate, dueDate);

  // Prefer supplier credit period when known; otherwise default Net 30.
  const DEFAULT_CREDIT_DAYS = 30;
  let supplierHasCredit = false;
  if (supplierId) {
    let supplier = null;
    {
      const { data, error } = await supabase
        .from('suppliers')
        .select('credit_period_days, ocr_memory')
        .eq('id', supplierId)
        .maybeSingle();
      if (error && (error.code === '42703' || /ocr_memory/i.test(error.message || ''))) {
        const fallback = await supabase
          .from('suppliers')
          .select('credit_period_days')
          .eq('id', supplierId)
          .maybeSingle();
        supplier = fallback.data;
      } else if (error) {
        throw error;
      } else {
        supplier = data;
      }
    }

    try {
      if (supplier?.ocr_memory) {
        // If layout memory exists and this parse did not already use it, and
        // validators asked for review, re-OCR once with memory so column maps apply.
        const hasLayout =
          supplier.ocr_memory?.layout?.columns &&
          typeof supplier.ocr_memory.layout.columns === 'object';
        const alreadyUsedLayout = Boolean(priorMemory?.layout?.columns);
        if (
          hasLayout &&
          !alreadyUsedLayout &&
          ocrResult?.needs_review &&
          file?.buffer?.length
        ) {
          try {
            const retry = await parseInvoiceWithCustomOcr(file, {
              ocrMemory: supplier.ocr_memory,
            });
            if (retry && typeof retry === 'object') {
              ocrResult = retry;
            }
          } catch (retryErr) {
            console.warn(
              'OCR memory layout re-parse failed (using first pass):',
              retryErr.message || retryErr
            );
          }
        }

        ocrResult = applyOcrMemory(ocrResult, supplier.ocr_memory);
        if (ocrResult?.ocr_memory_applied) {
          const again = await resolveSupplier(ocrResult);
          if (again) supplierId = again;
        }
      }
    } catch (memErr) {
      console.error('Apply supplier OCR memory failed:', memErr.message || memErr);
    }

    const supplierDays = Number(supplier?.credit_period_days);
    if (Number.isFinite(supplierDays) && supplierDays >= 0) {
      creditPeriodDays = supplierDays;
      supplierHasCredit = true;
    }
  }

  const lineItems = normalizeLineItems(ocrResult);
  const taxItems = normalizeTaxItems(ocrResult);
  if (!Number.isFinite(Number(creditPeriodDays)) || Number(creditPeriodDays) < 0) {
    creditPeriodDays = DEFAULT_CREDIT_DAYS;
  }
  if (invoiceDate && (supplierHasCredit || !dueDate)) {
    dueDate = addDaysYmd(invoiceDate, creditPeriodDays) || dueDate;
  }

  const existing = await getInvoice(invoiceId);
  const preferred =
    options.preferredRegisterSerial != null
      ? String(options.preferredRegisterSerial).trim().toUpperCase()
      : '';
  const registerSerial =
    preferred ||
    existing?.register_serial ||
    (await nextRegisterSerial(existing?.created_at || new Date()));

  const baseAmount = toNumberOrNull(ocrResult?.totals?.base_amount);
  const totalAmount = toNumberOrNull(ocrResult?.totals?.total_amount);
  let taxAmount = toNumberOrNull(ocrResult?.totals?.tax_amount);
  if (taxAmount == null && taxItems.length) {
    taxAmount = taxItems.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  }
  // Prefer signed residual from grand total when it is a typical round-off (±₹1).
  // OCR minus / parentheses → negative; otherwise positive.
  let roundOff = toNumberOrNull(ocrResult?.totals?.round_off);
  if (baseAmount != null && totalAmount != null && taxAmount != null) {
    const residual =
      Math.round((totalAmount - baseAmount - taxAmount) * 100) / 100;
    if (Math.abs(residual) <= 1.05) {
      roundOff = residual;
    }
  }

  const invoiceDraft = {
    file_url: publicUrl,
    invoice_number: emptyToNull(ocrResult?.invoice?.number),
    invoice_date: invoiceDate,
    due_date: dueDate,
    credit_period_days: creditPeriodDays,
    register_serial: registerSerial,
    base_amount: baseAmount,
    total_amount: totalAmount,
    tax_amount: taxAmount,
    round_off: roundOff,
    line_items: lineItems,
    tax_items: taxItems,
    raw_ocr_response: ocrResult,
    customer_GSTIN: null,
    IRN: emptyToNull(ocrResult?.invoice?.irn),
    supplier_id: supplierId,
    import_error: null,
  };

  const reviewResult = await finalizeOcrReview(invoiceId, ocrResult, invoiceDraft);

  return {
    invoice: reviewResult.invoice,
    fields: ocrResult,
    lineItems: reviewResult.invoice?.line_items || lineItems,
    taxItems,
    needs_review: reviewResult.needs_review,
    ocr_confidence_level: reviewResult.ocr_confidence_level,
    warning_count: reviewResult.warning_count,
    ocr_warnings: reviewResult.ocr_warnings,
  };
}

async function markInvoiceOcrFailed(invoiceId, err) {
  const message =
    (err && (err.message || String(err))) || 'Invoice OCR processing failed';
  try {
    await updateInvoiceStatus(invoiceId, 'error', { import_error: message.slice(0, 2000) });
  } catch (statusErr) {
    // Column may be missing before migration — still mark status=error.
    if (statusErr?.code === 'PGRST204' || /import_error/i.test(statusErr?.message || '')) {
      try {
        await updateInvoiceStatus(invoiceId, 'error');
        return;
      } catch (fallbackErr) {
        console.error('Unable to mark invoice processing as failed', fallbackErr);
        return;
      }
    }
    console.error('Unable to mark invoice processing as failed', statusErr);
  }
}

/**
 * @param {object} file
 * @param {string|null} uploadedBy
 * @param {object} [options] same as uploadInvoiceFile + preferredRegisterSerial
 */
async function startInvoiceOCR(file, uploadedBy = null, options = {}) {
  const uploaded = await uploadInvoiceFile(file, uploadedBy, {
    ...options,
    importSource: options.importSource || 'upload',
    importFilename: options.importFilename || file?.originalname || null,
    initialStatus: options.initialStatus || 'extracting',
  });
  const preferred =
    options.preferredRegisterSerial || uploaded.invoice.register_serial || null;
  const processing = processInvoiceOCR(
    uploaded.invoice.id,
    uploaded.file,
    uploaded.publicUrl,
    { preferredRegisterSerial: preferred }
  ).catch(async (err) => {
    console.error('Invoice processing error', err);
    await markInvoiceOcrFailed(uploaded.invoice.id, err);
  });

  return {
    invoice: uploaded.invoice,
    processing,
  };
}

async function extractInvoiceNow(file, uploadedBy = null, options = {}) {
  const uploaded = await uploadInvoiceFile(file, uploadedBy, options);
  const preferred =
    options.preferredRegisterSerial || uploaded.invoice.register_serial || null;
  return processInvoiceOCR(uploaded.invoice.id, uploaded.file, uploaded.publicUrl, {
    preferredRegisterSerial: preferred,
  });
}

/**
 * Re-run OCR for an existing invoice that already has file_url (e.g. folder import error).
 * Caller must supply a multer-like file buffer (downloaded from storage or disk).
 */
async function retryInvoiceOCR(invoiceId, file, options = {}) {
  const existing = await getInvoice(invoiceId);
  if (!existing) throw Object.assign(new Error('Invoice not found'), { status: 404 });

  await updateInvoiceStatus(invoiceId, 'extracting', { import_error: null });
  let preferred =
    options.preferredRegisterSerial ||
    existing.register_serial ||
    null;
  if (!preferred) {
    const { parseRegisterSerialFromFilename } = require('./invoiceFolderImportEngine');
    const parsed = parseRegisterSerialFromFilename(
      existing.import_filename || file?.originalname || ''
    );
    if (parsed.ok) preferred = parsed.serial;
  }

  try {
    return await processInvoiceOCR(invoiceId, file, existing.file_url, {
      preferredRegisterSerial: preferred,
    });
  } catch (err) {
    await markInvoiceOcrFailed(invoiceId, err);
    throw err;
  }
}

module.exports = {
  extractInvoiceNow,
  getInvoice,
  processInvoiceOCR,
  startInvoiceOCR,
  retryInvoiceOCR,
  uploadInvoiceFile,
  updateInvoiceStatus,
  markInvoiceOcrFailed,
  nextRegisterSerial,
  toIsoDate,
  parseInvoiceWithCustomOcr,
  invoicesSupportUploadedBy,
};
