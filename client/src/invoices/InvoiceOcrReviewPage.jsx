import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Check, IndianRupee, Percent, Receipt } from 'lucide-react';
import api from '../api/client';
import InvoicePdfViewer from '../components/Invoices/InvoicePdfViewer';
import {
  AlertBanner,
  MetricCard,
  PageHeader,
  SkeletonInvoiceReview,
  StatusBadge,
} from '../components/mes';
import { appAlert, appConfirm, appForm } from '../components/dialog';
import { getCategoryConfig } from '../girn/girnCategoryConfig';
import InvoiceRecheckLineTable from './InvoiceRecheckLineTable';
import InvoiceRecheckTaxTable, { recalcTax, taxRowsFromInvoice } from './InvoiceRecheckTaxTable';
import { repairInvoiceDraft } from './invoiceReviewAutofix';
import {
  isFuelLineDescription,
  isTaxOptionalDocument,
  keepsNamedTaxKinds,
  normalizeTaxKind,
} from './invoiceFuelLine';
import {
  buildInvoiceReviewIssues,
  sumTaxedLineTotal,
  sumUntaxedLineTotal,
} from './invoiceReviewIssues';
import SupplierSelect from './SupplierSelect';
import { peelInvoiceNoise } from './matchSupplierName';
import { InvoiceUploadInlineStatus } from './InvoiceUploadQueueStatus';
import {
  isInvoiceUploadBusy,
  useInvoiceUploadQueue,
} from './InvoiceUploadQueueContext';
import { formatDisplayDateTime } from '../utils/dateFormat';

function applyDiscount(product, discount, scanned) {
  const disc = Number(discount);
  if (!Number.isFinite(product) || !Number.isFinite(disc) || disc <= 0) {
    return product;
  }
  const asAbs = round2(product - disc);
  const asPct = disc <= 100 ? round2(product * (1 - disc / 100)) : null;
  if (Number.isFinite(scanned) && Math.abs(scanned) > 0.005) {
    const errAbs = Math.abs(asAbs - scanned);
    const errPct = asPct == null ? Infinity : Math.abs(asPct - scanned);
    if (errPct < errAbs && asPct != null) return asPct;
    if (disc <= product) return asAbs;
  }
  if (disc <= 100 && (disc > product || asPct != null)) {
    return asPct != null ? asPct : product;
  }
  return disc <= product ? asAbs : product;
}

function recalcLine(line, { preserveScannedTotal = false } = {}) {
  const qty = Number(line.quantity);
  const rate = Number(line.unit_price);
  const discount = Number(line.discount);
  const scanned = Number(line.total);
  const explicitRound = Number(line.round_off);
  const hasQtyRate = Number.isFinite(qty) && Number.isFinite(rate);
  const rawProduct = hasQtyRate ? round2(qty * rate) : null;
  const product =
    rawProduct != null ? applyDiscount(rawProduct, discount, scanned) : null;

  // Prefer an explicit line round_off; otherwise derive from scanned vs qty×rate
  // when the gap is small (paisa / print rounding).
  let roundOff = Number.isFinite(explicitRound) ? round2(explicitRound) : 0;
  if (
    preserveScannedTotal &&
    product != null &&
    Number.isFinite(scanned) &&
    Math.abs(scanned) > 0.005
  ) {
    const delta = round2(scanned - product);
    if (Math.abs(delta) >= 0.01 && Math.abs(delta) <= 2) {
      roundOff = delta;
    } else if (Math.abs(delta) < 0.01) {
      roundOff = 0;
    }
  }

  let total;
  if (product != null) {
    total = round2(product + (Number.isFinite(roundOff) ? roundOff : 0));
    // Keep the printed amount when we seeded round_off from it
    if (
      preserveScannedTotal &&
      Number.isFinite(scanned) &&
      Math.abs(scanned - total) <= 0.02
    ) {
      total = round2(scanned);
    }
  } else {
    total = Number.isFinite(scanned) ? scanned : 0;
  }

  return {
    ...line,
    discount: Number.isFinite(discount) ? discount : line.discount || 0,
    total,
    round_off: roundOff || 0,
  };
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function sumTaxAmount(taxRows) {
  return round2(taxRows.reduce((sum, t) => sum + (Number(t.amount) || 0), 0));
}

/** Grand total is taxable + untaxed + tax + signed round off (minus → negative). */
function computeHeaderTotal(baseAmount, taxAmount, roundOff, untaxedAmount = 0) {
  const base = Number(baseAmount);
  const tax = Number(taxAmount);
  const round = Number(roundOff);
  const untaxed = Number(untaxedAmount);
  if (!Number.isFinite(base) || !Number.isFinite(tax)) return '';
  return round2(
    base +
      (Number.isFinite(untaxed) ? untaxed : 0) +
      tax +
      (Number.isFinite(round) ? round : 0)
  );
}

function isProcessingStatus(status) {
  return status === 'extracting' || status === 'saving' || status === 'queued' || status === 'uploading';
}

function formatMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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

function parseCreditDays(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const DEFAULT_CREDIT_DAYS = 30;

function dueDateFromCredit(invoiceDate, creditDays) {
  const days = parseCreditDays(creditDays);
  if (days == null) return null;
  return addDaysYmd(invoiceDate, days);
}

/** Last calendar day of the invoice month (fallback when Net 30 cannot be applied). */
function endOfMonthYmd(isoDate) {
  const raw = String(isoDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0));
  return last.toISOString().slice(0, 10);
}

function defaultDueDate(invoiceDate, creditDays = DEFAULT_CREDIT_DAYS) {
  return (
    dueDateFromCredit(invoiceDate, creditDays) ||
    endOfMonthYmd(invoiceDate) ||
    ''
  );
}

function fieldToneClass(hasError, hasWarning) {
  if (hasError) return 'invoice-field-invalid';
  if (hasWarning) return 'invoice-field-suspect';
  return '';
}

function isMajorReviewWarning(issue) {
  const id = String(issue?.id || '');
  if (id.startsWith('ocr_ocr_service_warning')) return false;
  return issue?.severity === 'warning';
}

const autoSavedInvoiceIds = new Set();

function applyReviewPayload(data, setters) {
  const {
    setInvoice,
    setReview,
    setError,
    setSuggestedSupplier,
    setSupplierLedger,
    setSupplierId,
    setSupplierLabel,
    setSupplierCreditDays,
    setLines,
    setTaxes,
    setHeader,
  } = setters;
  const inv = data.invoice || {};
  setInvoice(inv);
  setReview(data.review || null);
  if (inv.status === 'error') {
    setError(
      inv.import_error ||
        'OCR processing failed for this invoice. You can retry OCR or fill fields manually.'
    );
  }
  const suggested = data.suggested_supplier || null;
  setSuggestedSupplier(suggested);
  setSupplierLedger(data.supplier_ledger || null);
  setSupplierId(inv.supplier_id || '');
  setSupplierLabel(inv.suppliers?.name || suggested?.name || '');
  const storedCreditDays = parseCreditDays(inv.suppliers?.credit_period_days);
  setSupplierCreditDays(storedCreditDays);
  const invoiceDate = inv.invoice_date || '';
  const effectiveCredit = storedCreditDays ?? DEFAULT_CREDIT_DAYS;
  const autoDue = defaultDueDate(invoiceDate, effectiveCredit);
  const repaired = repairInvoiceDraft({
    lines: (data.lines || inv.line_items || []).map((line) =>
      recalcLine(line, { preserveScannedTotal: true })
    ),
    taxes: taxRowsFromInvoice(inv.tax_items, inv.base_amount),
    header: {
      invoice_number: inv.invoice_number || '',
      invoice_date: invoiceDate,
      due_date: autoDue || inv.due_date || '',
      total_amount: inv.total_amount ?? '',
      base_amount: inv.base_amount ?? '',
      round_off: inv.round_off ?? '',
      tax_amount: inv.tax_amount ?? '',
    },
    taxContext: {
      supplierGstin: inv.suppliers?.GSTIN || suggested?.GSTIN || '',
      supplierStateCode: inv.suppliers?.state || suggested?.state || suggested?.billing_state || '',
      companyStateCode: '29',
      companyGstin: '29AADCD1594JIZC',
      documentType:
        inv.document_type ||
        inv.raw_ocr_response?.document_type ||
        data.review?.document_type ||
        '',
    },
  });
  // Prefer repaired grand total (base + untaxed + tax + signed round_off) when parts are known.
  const derivedTotal = computeHeaderTotal(
    repaired.header.base_amount,
    sumTaxAmount(repaired.taxes),
    repaired.header.round_off,
    sumUntaxedLineTotal(repaired.lines)
  );
  const repairedTotal = repaired.header.total_amount;
  setLines(repaired.lines);
  setTaxes(repaired.taxes);
  setHeader({
    ...repaired.header,
    total_amount:
      repairedTotal != null && repairedTotal !== ''
        ? repairedTotal
        : derivedTotal !== ''
          ? derivedTotal
          : inv.total_amount ?? '',
  });
}

export default function InvoiceOcrReviewPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const context = searchParams.get('context') || '';
  const returnTo = searchParams.get('return') || '';
  const editMode = searchParams.get('mode') === 'edit';
  const { getJobByInvoiceId, dismissJob, markInvoiceAdded, unmarkInvoiceAdded } =
    useInvoiceUploadQueue();
  const queueJob = getJobByInvoiceId(id);
  const handledCompleteRef = useRef(false);
  /** Survives Strict Mode effect re-runs so Quick board seed is not dropped. */
  const reviewSeedByIdRef = useRef(new Map());

  const incomingSeed = location.state?.reviewSeed;
  if (
    incomingSeed?.invoice &&
    String(incomingSeed.invoice.id || incomingSeed.invoiceId || '') === String(id)
  ) {
    reviewSeedByIdRef.current.set(String(id), incomingSeed);
  }

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [retryingOcr, setRetryingOcr] = useState(false);
  const [error, setError] = useState('');
  const repairKeyRef = useRef('');
  const [invoice, setInvoice] = useState(null);
  const [review, setReview] = useState(null);
  const [lines, setLines] = useState([]);
  const [taxes, setTaxes] = useState([]);
  const [supplierId, setSupplierId] = useState('');
  const [supplierLabel, setSupplierLabel] = useState('');
  const [supplierCreditDays, setSupplierCreditDays] = useState(null);
  const [suggestedSupplier, setSuggestedSupplier] = useState(null);
  const [supplierLedger, setSupplierLedger] = useState(null);
  const supplierCreatePromptedRef = useRef('');
  const [header, setHeader] = useState({
    invoice_number: '',
    invoice_date: '',
    due_date: '',
    total_amount: '',
    base_amount: '',
    round_off: '',
  });

  const reviewSetters = useMemo(
    () => ({
      setInvoice,
      setReview,
      setError,
      setSuggestedSupplier,
      setSupplierLedger,
      setSupplierId,
      setSupplierLabel,
      setSupplierCreditDays,
      setLines,
      setTaxes,
      setHeader,
    }),
    []
  );

  const processing = Boolean(
    (queueJob && isInvoiceUploadBusy(queueJob.status)) ||
      isProcessingStatus(invoice?.status)
  );

  const load = useCallback(async ({ clearForm = true } = {}) => {
    try {
      if (clearForm) {
        setLoading(true);
        setError('');
        // Clear prior form so opening another invoice / editor always shows skeleton.
        setReview(null);
        setLines([]);
        setTaxes([]);
      }

      // Single endpoint — avoid heavy GET /invoices/:id (GIRN/audit/PO) before review.
      const { data } = await api.get(`/invoices/${id}/review`);
      const inv = data.invoice || {};
      if (isProcessingStatus(inv.status)) {
        setInvoice(inv);
        return;
      }

      applyReviewPayload(data, reviewSetters);
    } catch (err) {
      // Rate-limit / transient blips while polling — stay quiet, next tick retries.
      if (err.response?.status === 429 || err.code === 'ERR_CANCELED') {
        return;
      }
      setError(err.response?.data?.error || 'Unable to load invoice review.');
    } finally {
      setLoading(false);
    }
  }, [id, reviewSetters]);

  useEffect(() => {
    handledCompleteRef.current = false;
    supplierCreatePromptedRef.current = '';
    repairKeyRef.current = '';
    let cancelled = false;

    const seed = reviewSeedByIdRef.current.get(String(id)) || null;
    if (location.state?.reviewSeed) {
      navigate(`${location.pathname}${location.search}`, { replace: true, state: {} });
    }

    const seedMatches =
      seed?.invoice &&
      String(seed.invoice.id || seed.invoiceId || '') === String(id);

    (async () => {
      if (seedMatches) {
        try {
          applyReviewPayload(seed, reviewSetters);
          if (!cancelled) setLoading(false);
        } catch {
          if (!cancelled) {
            setInvoice(null);
            setLoading(true);
          }
        }
        if (!cancelled) await load({ clearForm: false });
        if (!cancelled) reviewSeedByIdRef.current.delete(String(id));
        return;
      }

      if (!cancelled) {
        setInvoice(null);
        setLoading(true);
        await load({ clearForm: true });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [load, id]);

  // Ask once when OCR found a supplier that is not in the ledger yet.
  useEffect(() => {
    if (loading || processing || !id) return undefined;
    if (supplierId) return undefined;
    if (supplierLedger?.status !== 'suggested') return undefined;
    const name = String(suggestedSupplier?.name || '').trim();
    const gstin = String(suggestedSupplier?.GSTIN || '').trim();
    if (!name && !gstin) return undefined;
    // Invoice-number OCR glue is not a trading name — don't offer Create.
    if (!gstin && !peelInvoiceNoise(name) && /invoice/i.test(name)) return undefined;

    const promptKey = `${id}:${name}|${gstin}`;
    if (supplierCreatePromptedRef.current === promptKey) return undefined;
    supplierCreatePromptedRef.current = promptKey;

    let cancelled = false;
    (async () => {
      const details = [name, gstin ? `GSTIN ${gstin}` : '']
        .filter(Boolean)
        .join(' · ');
      const ok = await appConfirm({
        title: 'Create supplier?',
        tone: 'warning',
        message:
          `This supplier is not in the ledger yet:\n\n${details}\n\n` +
          'Create a supplier with this name and GSTIN?',
        confirmLabel: 'Create supplier',
        cancelLabel: 'Select manually',
      });
      if (cancelled || !ok) return;

      try {
        const { data } = await api.post(`/invoices/${id}/create-supplier`, {
          suggested_supplier: suggestedSupplier,
        });
        if (cancelled) return;
        const createdId = data.supplier_id || data.invoice?.supplier_id || '';
        const createdName =
          data.invoice?.suppliers?.name || suggestedSupplier?.name || '';
        setSupplierId(createdId);
        setSupplierLabel(createdName);
        setSupplierLedger(data.supplier_ledger || { status: 'created', created: true });
        if (data.invoice) {
          setInvoice((prev) => ({ ...(prev || {}), ...data.invoice }));
        }
        const credit = parseCreditDays(data.invoice?.suppliers?.credit_period_days);
        if (credit != null) setSupplierCreditDays(credit);
      } catch (err) {
        if (!cancelled) {
          await appAlert({
            title: 'Could not create supplier',
            tone: 'danger',
            message:
              err.response?.data?.error ||
              err.message ||
              'Unable to create supplier from the scanned details.',
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    loading,
    processing,
    id,
    supplierId,
    supplierLedger?.status,
    suggestedSupplier,
  ]);

  // Poll while OCR is still running (covers refresh / deep-link without queue job)
  useEffect(() => {
    if (!processing) return undefined;
    let cancelled = false;
    let timer = null;
    let delay = 4000;

    const schedule = (ms) => {
      if (cancelled) return;
      timer = setTimeout(tick, ms);
    };

    const tick = async () => {
      try {
        await load();
        delay = 4000;
      } catch {
        delay = Math.min(delay * 1.5, 20000);
      }
      schedule(delay);
    };

    schedule(delay);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [processing, load]);

  // When queue job finishes while user is on this page
  useEffect(() => {
    if (!queueJob || handledCompleteRef.current) return;
    if (isInvoiceUploadBusy(queueJob.status)) return;

    handledCompleteRef.current = true;

    if (queueJob.status === 'error') {
      setError(queueJob.error || 'OCR processing failed.');
      setLoading(false);
      return;
    }

    if (queueJob.status === 'done') {
      dismissJob(queueJob.id);
      // GIRN must still open the invoice editor — do not skip to create/register.
      if (context === 'girn') {
        load();
        return;
      }
      markInvoiceAdded(id);
      if (returnTo) {
        navigate(returnTo, {
          replace: true,
          state: { refreshedInvoiceId: id, justAddedId: id },
        });
        return;
      }
      navigate('/invoices', { state: { justAddedId: id } });
      return;
    }

    if (queueJob.status === 'needs_review') {
      load();
    }
  }, [queueJob, context, id, navigate, dismissJob, load, markInvoiceAdded, returnTo]);

  const warnings = useMemo(
    () => (Array.isArray(review?.ocr_warnings) ? review.ocr_warnings : []),
    [review]
  );

  const taxTotal = useMemo(() => sumTaxAmount(taxes), [taxes]);
  const lineCount = lines.length;
  const ocrPct = Math.round((review?.ocr_confidence_level || 0) * 100);

  const taxedLinesTotal = useMemo(() => sumTaxedLineTotal(lines), [lines]);
  const untaxedLinesTotal = useMemo(() => sumUntaxedLineTotal(lines), [lines]);

  const expectedGrandTotal = useMemo(() => {
    return computeHeaderTotal(header.base_amount, taxTotal, header.round_off, untaxedLinesTotal);
  }, [header.base_amount, header.round_off, taxTotal, untaxedLinesTotal]);

  const linesMatchSubtotal = useMemo(() => {
    const subtotal = Number(header.base_amount);
    if (!Number.isFinite(subtotal)) return false;
    return Math.abs(taxedLinesTotal - round2(subtotal)) <= 0.05;
  }, [header.base_amount, taxedLinesTotal]);

  const totalsBalanced = useMemo(() => {
    if (expectedGrandTotal === '') return false;
    const grand = Number(header.total_amount);
    if (!Number.isFinite(grand)) return false;
    return Math.abs(grand - Number(expectedGrandTotal)) < 0.005;
  }, [expectedGrandTotal, header.total_amount]);

  const effectiveCreditDays = supplierCreditDays ?? DEFAULT_CREDIT_DAYS;
  const documentType =
    invoice?.document_type || invoice?.raw_ocr_response?.document_type || '';
  const namedTaxKinds = keepsNamedTaxKinds(documentType);

  const reviewIssues = useMemo(
    () =>
      buildInvoiceReviewIssues({
        supplierId,
        supplierName: supplierLabel,
        suggestedSupplierName: suggestedSupplier?.name || '',
        header,
        lines,
        taxes,
        taxTotal,
        expectedGrandTotal,
        totalsBalanced,
        ocrWarnings: warnings,
        documentType,
      }),
    [
      supplierId,
      supplierLabel,
      suggestedSupplier?.name,
      header,
      lines,
      taxes,
      taxTotal,
      expectedGrandTotal,
      totalsBalanced,
      warnings,
      documentType,
    ]
  );

  const errorCount = reviewIssues.errors.length;

  useEffect(() => {
    if (loading) return;
    const repaired = repairInvoiceDraft({
      lines,
      taxes,
      header,
      mode: 'edit',
      taxContext: {
        supplierGstin: invoice?.suppliers?.GSTIN || suggestedSupplier?.GSTIN || '',
        supplierStateCode:
          invoice?.suppliers?.state ||
          suggestedSupplier?.state ||
          suggestedSupplier?.billing_state ||
          '',
        companyStateCode: '29',
        companyGstin: '29AADCD1594JIZC',
        documentType:
          invoice?.document_type || invoice?.raw_ocr_response?.document_type || '',
      },
    });
    if (!repaired.changed || repairKeyRef.current === repaired.signature) return;
    repairKeyRef.current = repaired.signature;
    setLines(repaired.lines);
    setTaxes(repaired.taxes);
    setHeader(repaired.header);
  }, [loading, lines, taxes, header, invoice, suggestedSupplier]);

  const hasIgst = taxes.some((tax) => String(tax?.kind || '').toUpperCase() === 'IGST');
  const reviewingNew =
    !editMode &&
    invoice &&
    invoice.review_status !== 'confirmed' &&
    (context === 'girn' || invoice.review_status !== 'auto_accepted');
  const canAutoSave =
    reviewingNew &&
    context !== 'girn' &&
    !hasIgst &&
    totalsBalanced &&
    reviewIssues.errors.length === 0 &&
    !reviewIssues.warnings.some(isMajorReviewWarning);

  useEffect(() => {
    if (!canAutoSave || submitting || processing) return;
    if (repairInvoiceDraft({ lines, taxes, header, mode: 'edit' }).changed) return;
    if (autoSavedInvoiceIds.has(id)) return;
    autoSavedInvoiceIds.add(id);
    handleConfirm();
  }, [canAutoSave, submitting, processing, lines, taxes, header, id]);

  function getSaveBlockers() {
    return reviewIssues.errors.map((issue) => `${issue.title}: ${issue.message}`);
  }

  function focusReviewTarget(target) {
    const node = document.querySelector(`[data-review-target="${target}"]`);
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const focusable = node.querySelector('input, select, textarea, button, [tabindex]');
    if (focusable && typeof focusable.focus === 'function') {
      try {
        focusable.focus({ preventScroll: true });
      } catch {
        focusable.focus();
      }
    }
  }

  const missingInvoiceNumber = reviewIssues.errors.some((i) => i.id === 'invoice_number');
  useEffect(() => {
    if (loading || !missingInvoiceNumber) return;
    const timer = setTimeout(() => focusReviewTarget('invoice_number'), 60);
    return () => clearTimeout(timer);
  }, [loading, missingInvoiceNumber, id]);

  function handleIssueClick(issue) {
    if (issue.action === 'recalc_lines') {
      applyCalculatedFromLines(lines);
    }
    if (issue.action === 'add_missing_tax') {
      addMissingTaxTwin(issue);
    }
    focusReviewTarget(issue.target || 'header');
  }

  function renderIssueRow(issue) {
    return (
      <li key={issue.id}>
        <button
          type="button"
          className="invoice-issue-row is-error"
          onClick={() => handleIssueClick(issue)}
          title={issue.message}
        >
          <span className="invoice-issue-dot" aria-hidden />
          <span className="invoice-issue-row-main">
            <span className="invoice-issue-title">{issue.title}</span>
            <span className="invoice-issue-message">{issue.message}</span>
          </span>
          {issue.action === 'add_missing_tax' ? (
            <span className="invoice-issue-action">Add {issue.missingKind}</span>
          ) : null}
          {issue.action === 'recalc_lines' ? (
            <span className="invoice-issue-action">Recalc</span>
          ) : null}
        </button>
      </li>
    );
  }

  function addMissingTaxTwin(issue) {
    const missing = String(issue.missingKind || 'SGST').toUpperCase();
    const source = taxes[issue.sourceIdx] || taxes[0];
    if (!source) {
      setTaxes((prev) => [
        ...prev,
        recalcTax({ kind: missing, rate: 9, base: header.base_amount, amount: '' }),
      ]);
      return;
    }
    setTaxes((prev) => {
      if (prev.some((t) => String(t.kind || '').toUpperCase() === missing)) return prev;
      const next = [
        ...prev,
        recalcTax({
          kind: missing,
          rate: source.rate,
          base: source.base ?? header.base_amount,
          amount: source.amount,
        }),
      ];
      setHeader((h) => syncHeaderTotal(h, next));
      return next;
    });
  }

  /** Taxable base and every tax-row base follow taxed lines only. */
  function applyCalculatedFromLines(nextLines, nextTaxes = taxes, { preserveTotal = false } = {}) {
    const taxedTotal = sumTaxedLineTotal(nextLines);
    const taxesWithBase = nextTaxes.map((tax) => {
      const next = recalcTax({ ...tax, base: taxedTotal });
      if (!(taxedTotal > 0)) return { ...next, amount: 0 };
      return next;
    });
    setTaxes(taxesWithBase);
    setHeader((h) => {
      const next = { ...h, base_amount: taxedTotal };
      if (preserveTotal) return next;
      return syncHeaderTotal(next, taxesWithBase, nextLines);
    });
  }

  function handleLineChange(idx, field, value) {
    setLines((prev) => {
      const next = [...prev];
      const patch = { [field]: value };
      if (field === 'scanned_description') patch.description = value;
      if (field === 'item_description' && !String(next[idx].scanned_description || '').trim()) {
        patch.description = value;
        patch.scanned_description = value;
      }
      if (
        (field === 'scanned_description' || field === 'item_description') &&
        isFuelLineDescription(value) &&
        next[idx].taxable !== true
      ) {
        patch.taxable = false;
      }
      next[idx] = recalcLine({ ...next[idx], ...patch });
      if (
        field === 'quantity' ||
        field === 'unit_price' ||
        field === 'discount' ||
        patch.taxable === false
      ) {
        applyCalculatedFromLines(next);
      }
      return next;
    });
  }

  function handleCategoryChange(idx, category) {
    const cfg = getCategoryConfig(category);
    setLines((prev) => {
      const next = [...prev];
      next[idx] = recalcLine({
        ...next[idx],
        item_category: category,
        master_record_id: null,
        master_record_label: '',
        master_slug: cfg.masterSlug,
      });
      return next;
    });
  }

  function handleMasterSelect(idx, mapped) {
    setLines((prev) => {
      const next = [...prev];
      next[idx] = recalcLine({
        ...next[idx],
        master_record_id: mapped.master_record_id,
        master_record_label: mapped.master_record_label,
        master_slug: mapped.master_slug || next[idx].master_slug,
        item_code: mapped.item_code || next[idx].item_code,
      });
      return next;
    });
  }

  function handleTaxableChange(idx, taxable) {
    setLines((prev) => {
      const next = [...prev];
      next[idx] = { ...next[idx], taxable: Boolean(taxable) };
      applyCalculatedFromLines(next);
      return next;
    });
  }

  function handleRemoveLine(idx) {
    setLines((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      applyCalculatedFromLines(next);
      return next;
    });
  }

  function handleAddLine() {
    setLines((prev) => {
      const next = [
        ...prev,
        recalcLine({
          manual: true,
          scanned_description: '',
          item_description: '',
          item_category: 'raw_material',
          master_record_id: null,
          master_record_label: '',
          quantity: '',
          unit_price: '',
          discount: 0,
          total: 0,
        }),
      ];
      applyCalculatedFromLines(next);
      return next;
    });
  }

  function syncHeaderTotal(nextHeader, nextTaxes = taxes, nextLines = lines) {
    const taxAmount = sumTaxAmount(nextTaxes);
    const total = computeHeaderTotal(
      nextHeader.base_amount,
      taxAmount,
      nextHeader.round_off,
      sumUntaxedLineTotal(nextLines)
    );
    if (total === '') return nextHeader;
    return { ...nextHeader, total_amount: total };
  }

  function handleHeaderField(field, value) {
    // Changing taxable base should update every tax line base + amount (rate × base).
    if (field === 'base_amount') {
      setTaxes((prev) => {
        const nextTaxes = prev.map((t) => recalcTax({ ...t, base: value }));
        setHeader((h) => syncHeaderTotal({ ...h, base_amount: value }, nextTaxes));
        return nextTaxes;
      });
      return;
    }

    setHeader((h) => {
      const next = { ...h, [field]: value };
      // Credit period (supplier or default Net 30) drives due date from invoice date.
      if (field === 'invoice_date') {
        const autoDue = defaultDueDate(value, effectiveCreditDays);
        if (autoDue) next.due_date = autoDue;
      }
      // Keep grand total in sync when parts change; allow manual grand total edits.
      if (field === 'round_off') {
        // Keep OCR / typed sign (minus → negative round off).
        return syncHeaderTotal(next);
      }
      return next;
    });
  }

  function handleSupplierChange({ id: sid, label, credit_period_days }) {
    setSupplierId(sid);
    setSupplierLabel(label);
    if (sid) {
      setSupplierLedger((prev) => ({
        ...(prev || {}),
        status: 'linked',
        created: Boolean(prev?.created),
      }));
    }
    const days = parseCreditDays(credit_period_days);
    setSupplierCreditDays(days);
    const credit = days ?? DEFAULT_CREDIT_DAYS;
    setHeader((h) => {
      const autoDue = defaultDueDate(h.invoice_date, credit);
      if (!autoDue) return h;
      return { ...h, due_date: autoDue };
    });
  }

  async function handleCreateSupplierFromName(typedName) {
    const name = String(typedName || '').trim();
    if (!name || !id) return;

    const suggestedGstin = String(suggestedSupplier?.GSTIN || '').trim();
    const suggestedName = String(suggestedSupplier?.name || '').trim();
    const nameMatchesSuggested =
      suggestedName &&
      suggestedName.replace(/\s+/g, '').toLowerCase() === name.replace(/\s+/g, '').toLowerCase();

    let gstin = nameMatchesSuggested ? suggestedGstin : '';
    const form = await appForm({
      title: 'Create supplier',
      message: 'This adds the supplier to the ledger and links it to this invoice.',
      confirmLabel: 'Create supplier',
      fields: [
        {
          name: 'name',
          label: 'Supplier name',
          required: true,
          defaultValue: name,
        },
        {
          name: 'GSTIN',
          label: 'GSTIN (optional)',
          defaultValue: gstin,
          placeholder: '15-character GSTIN',
        },
      ],
    });
    if (!form) return;

    const finalName = String(form.name || '').trim();
    gstin = String(form.GSTIN || '').trim().toUpperCase();
    if (!finalName) return;

    try {
      const { data } = await api.post(`/invoices/${id}/create-supplier`, {
        suggested_supplier: {
          ...(suggestedSupplier || {}),
          name: finalName,
          GSTIN: gstin || undefined,
        },
      });
      const createdId = data.supplier_id || data.invoice?.supplier_id || '';
      const createdName =
        data.invoice?.suppliers?.name || finalName;
      setSupplierId(createdId);
      setSupplierLabel(createdName);
      setSuggestedSupplier((prev) => ({
        ...(prev || {}),
        name: finalName,
        GSTIN: gstin || prev?.GSTIN || null,
      }));
      setSupplierLedger(data.supplier_ledger || { status: 'created', created: true });
      if (data.invoice) {
        setInvoice((prev) => ({ ...(prev || {}), ...data.invoice }));
      }
      const credit = parseCreditDays(data.invoice?.suppliers?.credit_period_days);
      if (credit != null) {
        setSupplierCreditDays(credit);
        setHeader((h) => {
          const autoDue = defaultDueDate(h.invoice_date, credit);
          if (!autoDue) return h;
          return { ...h, due_date: autoDue };
        });
      }
    } catch (err) {
      await appAlert({
        title: 'Could not create supplier',
        tone: 'danger',
        message:
          err.response?.data?.error ||
          err.message ||
          'Unable to create supplier.',
      });
    }
  }

  function handleTaxChange(idx, field, value) {
    setTaxes((prev) => {
      if (field === 'base') {
        const next = prev.map((tax) => recalcTax({ ...tax, base: value }));
        setHeader((h) => syncHeaderTotal({ ...h, base_amount: value }, next));
        return next;
      }
      const next = [...prev];
      const updated = { ...next[idx], [field]: value };
      // Recalc amount from base × rate when rate changes; keep manual amount edits
      if (field === 'rate') {
        next[idx] = recalcTax(updated);
      } else if (field === 'kind') {
        next[idx] = { ...updated, kind: normalizeTaxKind(value, namedTaxKinds ? '' : 'CGST') };
      } else {
        next[idx] = updated;
      }
      setHeader((h) => syncHeaderTotal(h, next));
      return next;
    });
  }

  function handleRemoveTax(idx) {
    setTaxes((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      setHeader((h) => syncHeaderTotal(h, next));
      return next;
    });
  }

  function handleAddTax() {
    const base = Number(header.base_amount);
    setTaxes((prev) => {
      const next = [
        ...prev,
        namedTaxKinds
          ? { kind: 'Tax', rate: '', base: '', amount: '' }
          : recalcTax({
              kind: prev.some((t) => t.kind === 'CGST') ? 'SGST' : 'CGST',
              rate: 9,
              base: Number.isFinite(base) ? base : '',
              amount: '',
            }),
      ];
      setHeader((h) => syncHeaderTotal(h, next));
      return next;
    });
  }

  async function handleConfirm() {
    const blockers = getSaveBlockers();

    if (blockers.length) {
      await appAlert({
        title: 'Cannot save invoice',
        message: blockers.map((reason, index) => `${index + 1}. ${reason}`).join('\n'),
        tone: 'danger',
        confirmLabel: 'OK',
      });
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const normalizedTaxes = taxes
        .map((t) => ({
          kind: normalizeTaxKind(t.kind, ''),
          rate: Number(t.rate),
          base: t.base === '' || t.base == null ? null : Number(t.base),
          amount: t.amount === '' || t.amount == null ? null : Number(t.amount),
        }))
        .filter((t) => t.kind && (Number.isFinite(t.amount) || Number.isFinite(t.rate)));

      const taxAmount = normalizedTaxes.reduce(
        (sum, t) => sum + (Number.isFinite(t.amount) ? t.amount : 0),
        0
      );
      const rawRound =
        header.round_off === '' || header.round_off == null ? 0 : Number(header.round_off);
      const roundOff = Number.isFinite(rawRound) ? rawRound : 0;
      const baseAmount = header.base_amount === '' || header.base_amount == null ? null : Number(header.base_amount);
      const reconciledTotal =
        baseAmount != null && Number.isFinite(baseAmount)
          ? computeHeaderTotal(baseAmount, taxAmount, roundOff, untaxedLinesTotal)
          : header.total_amount;

      const payload = {
        supplier_id: supplierId,
        invoice_number: String(header.invoice_number).trim(),
        invoice_date: header.invoice_date || null,
        due_date: header.due_date || null,
        total_amount: reconciledTotal,
        base_amount: header.base_amount,
        round_off: roundOff,
        tax_amount: taxAmount,
        tax_items: normalizedTaxes,
        lines: lines
          .filter((line) => {
            const text = String(line.scanned_description || line.description || line.item_description || '').trim();
            const qty = line.quantity === '' || line.quantity == null ? null : Number(line.quantity);
            const rate = line.unit_price === '' || line.unit_price == null ? null : Number(line.unit_price);
            return Boolean(text || line.master_record_id || qty != null || rate != null);
          })
          .map((line) => ({
            ...line,
            scanned_description: line.scanned_description || line.description || line.item_description || '',
            // Keep high-confidence RM maps from OCR/alias; server remaps if missing.
            taxable: line.taxable !== false,
          })),
      };

      await api.post(`/invoices/${id}/confirm-review`, payload);
      if (queueJob) dismissJob(queueJob.id);
      markInvoiceAdded(id);

      // GIRN-initiated review returns to GIRN register only.
      if (context === 'girn') {
        const params = new URLSearchParams(
          returnTo ? returnTo.split('?')[1] || '' : searchParams.toString()
        );
        params.set('invoice_id', id);
        params.set('reviewed', '1');
        navigate(`/girn/create?${params.toString()}`, { replace: true });
        return;
      }

      // Quick board / Inbox return path — never force GIRN.
      if (returnTo) {
        navigate(returnTo, {
          replace: true,
          state: { refreshedInvoiceId: id, justAddedId: id },
        });
        return;
      }

      navigate('/invoices', { replace: true, state: { justAddedId: id } });
    } catch (err) {
      const status = err.response?.status;
      const message = err.response?.data?.error || 'Unable to confirm review.';
      await appAlert({
        title: status === 409 ? 'Cannot save invoice' : 'Could not save',
        message,
        tone: 'danger',
        confirmLabel: 'OK',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancel() {
    const editingSaved =
      editMode ||
      invoice?.review_status === 'confirmed' ||
      (invoice?.review_status === 'auto_accepted' && context !== 'girn');

    // Don't discard a saved invoice when cancelling an admin edit / quick-board return.
    if (editingSaved) {
      if (returnTo) {
        navigate(returnTo, { replace: true, state: { refreshedInvoiceId: id } });
        return;
      }
      navigate('/invoices');
      return;
    }

    // From Quick board: go back without abandoning — user may still confirm on the board.
    if (returnTo && context !== 'girn') {
      navigate(returnTo, { replace: true, state: { refreshedInvoiceId: id } });
      return;
    }

    try {
      await api.post(`/invoices/${id}/abandon-review`);
      unmarkInvoiceAdded(id);
      if (queueJob) dismissJob(queueJob.id);
    } catch (err) {
      console.warn('Abandon OCR draft failed:', err.response?.data?.error || err.message);
    }
    if (context === 'girn') {
      navigate(returnTo || '/girn/create');
      return;
    }
    navigate('/invoices');
  }

  async function handleRetryOcr() {
    if (retryingOcr || submitting) return;
    setRetryingOcr(true);
    setError('');
    try {
      await api.post(`/invoices/${id}/retry-ocr`);
      setInvoice((prev) => (prev ? { ...prev, status: 'extracting', import_error: null } : prev));
      // Poll until OCR finishes, then reload review form.
      for (let i = 0; i < 90; i += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        const { data } = await api.get(`/invoices/${id}`);
        const st = data?.invoice?.status;
        if (!isProcessingStatus(st)) {
          await load();
          return;
        }
      }
      setError('OCR is still running. Refresh this page in a moment.');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Unable to retry OCR.');
    } finally {
      setRetryingOcr(false);
    }
  }

  // Initial open of details/edit/review, or OCR still running with no form data yet.
  if ((loading && !invoice) || (processing && !invoice)) {
    return (
      <main className="mes-shell invoice-recheck-page">
        {processing ? <InvoiceUploadInlineStatus invoiceId={id} /> : null}
        <SkeletonInvoiceReview
          statusLabel={
            processing
              ? 'Extracting invoice data…'
              : editMode
                ? 'Opening invoice editor…'
                : 'Opening invoice review…'
          }
        />
      </main>
    );
  }

  if (processing) {
    return (
      <main className="mes-shell invoice-recheck-page">
        <PageHeader
          eyebrow="Accounts payable"
          title="Processing scanned invoice"
        />

        <InvoiceUploadInlineStatus invoiceId={id} />

        <SkeletonInvoiceReview
          showHeader={false}
          statusLabel="Extraction in progress — form fields appear when ready"
        />
      </main>
    );
  }

  // Still fetching review payload after the invoice record exists (edit / recheck open).
  if (loading) {
    return (
      <main className="mes-shell invoice-recheck-page">
        <SkeletonInvoiceReview
          statusLabel={editMode ? 'Opening invoice editor…' : 'Opening invoice review…'}
        />
      </main>
    );
  }

  const isSavedEdit =
    editMode ||
    invoice?.review_status === 'confirmed' ||
    (invoice?.review_status === 'auto_accepted' && context !== 'girn');

  const confirmLabel = submitting
    ? isSavedEdit
      ? 'Saving…'
      : 'Confirming…'
    : isSavedEdit
      ? 'Save changes'
      : context === 'girn'
        ? 'Confirm & continue GIRN'
        : 'Confirm invoice';

  return (
    <main className="mes-shell invoice-recheck-page">
      <PageHeader
        eyebrow="Accounts payable"
        title={isSavedEdit ? 'Edit invoice' : 'Recheck scanned invoice'}
        subtitle={
          returnTo && context !== 'girn'
            ? [
                invoice?.import_source === 'folder' ? 'Folder import' : 'Upload',
                invoice?.uploaded_by_name || null,
                invoice?.uploaded_at || invoice?.created_at
                  ? `Uploaded ${formatDisplayDateTime(invoice.uploaded_at || invoice.created_at)}`
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        actions={
          <div className="invoice-recheck-header-actions">
            {returnTo && context !== 'girn' ? (
              <button
                type="button"
                className="mes-btn mes-btn-ghost"
                onClick={() =>
                  navigate(returnTo, {
                    replace: true,
                    state: { refreshedInvoiceId: id },
                  })
                }
              >
                Back to Quick board
              </button>
            ) : null}
            {isSavedEdit ? null : <StatusBadge status="pending">OCR {ocrPct}%</StatusBadge>}
          </div>
        }
      />

      {error ? (
        <AlertBanner tone="danger" title={invoice?.status === 'error' ? 'Import / OCR error' : 'Could not load'}>
          <div style={{ display: 'grid', gap: 10 }}>
            <div>{error}</div>
            {invoice?.status === 'error' && invoice?.file_url ? (
              <div>
                <button
                  type="button"
                  className="neutral-button"
                  disabled={retryingOcr || submitting}
                  onClick={handleRetryOcr}
                >
                  {retryingOcr ? 'Retrying OCR…' : 'Retry OCR'}
                </button>
              </div>
            ) : null}
            {invoice?.register_serial ? (
              <div className="muted" style={{ fontSize: 13 }}>
                Register serial: <strong>{invoice.register_serial}</strong>
                {invoice.import_filename ? ` · File: ${invoice.import_filename}` : ''}
              </div>
            ) : null}
          </div>
        </AlertBanner>
      ) : null}

      <div className="invoice-recheck-layout">
        <section className="mes-card invoice-recheck-pdf">
          <InvoicePdfViewer
            file={invoice?.file_url}
            fileName={invoice?.import_filename || invoice?.file_url || ''}
            title={invoice?.invoice_number || invoice?.register_serial || 'Scanned invoice'}
            heading="Source file"
            loading={false}
            emptyTitle="File unavailable"
            emptyDescription="The uploaded file could not be previewed."
          />
        </section>

        <section className="mes-card invoice-recheck-form">
          {errorCount > 0 ? (
            <div className="invoice-issues-panel has-errors" aria-label="Issues to fix">
              <div className="invoice-issues-summary">
                <span className="invoice-issues-summary-text">
                  <strong>Issues</strong>
                  <span className="invoice-issues-summary-counts">
                    <span className="is-error">
                      {errorCount} error{errorCount === 1 ? '' : 's'}
                    </span>
                  </span>
                </span>
                <span className="invoice-issues-summary-meta">
                  <StatusBadge status="overdue">Fix before save</StatusBadge>
                </span>
              </div>
              <ul className="invoice-issues-list">
                {reviewIssues.errors.map(renderIssueRow)}
              </ul>
            </div>
          ) : null}

          <div
            className={`mes-metric-grid invoice-recheck-totals${
              reviewIssues.hasErrorTarget('amounts') ? ' invoice-section-invalid' : ''
            }`}
            data-review-target="amounts"
          >
            <MetricCard
              label="Taxable"
              value={`₹${formatMoney(header.base_amount)}`}
              icon={IndianRupee}
              tone={!linesMatchSubtotal ? 'danger' : 'neutral'}
              hint={
                !linesMatchSubtotal
                  ? `Taxed lines ₹${formatMoney(taxedLinesTotal)}`
                  : untaxedLinesTotal > 0.05
                    ? `No tax ₹${formatMoney(untaxedLinesTotal)}`
                    : undefined
              }
            />
            <MetricCard
              label="Tax"
              value={`₹${formatMoney(taxTotal)}`}
              hint={
                reviewIssues.hasErrorTarget('tax')
                  ? 'Tax lines need attention'
                  : taxes.length
                    ? `${taxes.length} line${taxes.length === 1 ? '' : 's'}`
                    : 'No tax lines'
              }
              icon={Percent}
              tone={reviewIssues.hasErrorTarget('tax') ? 'danger' : 'info'}
            />
            <MetricCard
              label="Round off"
              value={
                Number(header.round_off)
                  ? `${Number(header.round_off) < 0 ? '−' : '+'}₹${formatMoney(
                      Math.abs(Number(header.round_off))
                    )}`
                  : `₹${formatMoney(0)}`
              }
              tone={!totalsBalanced ? 'danger' : 'amber'}
            />
            <MetricCard
              label="Grand total"
              value={`₹${formatMoney(header.total_amount)}`}
              hint={
                !totalsBalanced
                  ? `Expected ₹${formatMoney(expectedGrandTotal)}`
                  : `${lineCount} line item${lineCount === 1 ? '' : 's'}`
              }
              icon={Receipt}
              tone={!totalsBalanced ? 'danger' : 'success'}
            />
          </div>

          <div
            className={`invoice-recheck-section${
              reviewIssues.hasErrorTarget('supplier') ||
              reviewIssues.hasErrorTarget('invoice_number') ||
              reviewIssues.hasErrorTarget('invoice_date') ||
              reviewIssues.hasErrorTarget('due_date')
                ? ' invoice-section-invalid'
                : ''
            }`}
            data-review-target="header"
          >
            <h3 className="form-page-section-title">Invoice</h3>
            <div className="form-page-grid invoice-recheck-fields">
              <label
                className={fieldToneClass(
                  reviewIssues.errors.some((i) => i.id === 'supplier'),
                  false
                )}
                data-review-target="supplier"
              >
                <span className="field-label">
                  Supplier<span className="required-mark">*</span>
                </span>
                <SupplierSelect
                  value={supplierId}
                  label={supplierLabel || suggestedSupplier?.name || ''}
                  onChange={handleSupplierChange}
                  onCreate={handleCreateSupplierFromName}
                />
                {reviewIssues.errors.some((i) => i.id === 'supplier') ? (
                  <span className="invoice-field-hint is-error">
                    Select a supplier from the ledger, or type a name and choose Create.
                  </span>
                ) : null}
                {supplierLedger?.status === 'created' ? (
                  <p className="muted" style={{ margin: '8px 0 0' }}>
                    Supplier created
                    {supplierLabel ? (
                      <>
                        {' '}
                        (<strong>{supplierLabel}</strong>
                        {suggestedSupplier?.GSTIN
                          ? ` · GSTIN ${suggestedSupplier.GSTIN}`
                          : ''}
                        )
                      </>
                    ) : null}
                    .
                  </p>
                ) : null}
                {!supplierId && suggestedSupplier?.name ? (
                  <p className="muted" style={{ margin: '8px 0 0' }}>
                    Scanned supplier <strong>{suggestedSupplier.name}</strong>
                    {suggestedSupplier.GSTIN ? ` · GSTIN ${suggestedSupplier.GSTIN}` : ''} is
                    not in the ledger. Type the name and choose Create, or pick an existing
                    supplier before confirming.
                  </p>
                ) : null}
                {!supplierId && !suggestedSupplier?.name ? (
                  <p className="muted" style={{ margin: '8px 0 0' }}>
                    No supplier was found on the scan. Search the ledger, or type a name and
                    choose Create before confirming.
                  </p>
                ) : null}
              </label>

              <label
                className={fieldToneClass(
                  reviewIssues.errors.some((i) => i.id === 'invoice_number'),
                  false
                )}
                data-review-target="invoice_number"
              >
                <span className="field-label">
                  Invoice number<span className="required-mark">*</span>
                </span>
                <input
                  value={header.invoice_number}
                  onChange={(e) => handleHeaderField('invoice_number', e.target.value)}
                  placeholder="Invoice No. / Inv. No. (usually top-right)"
                  required
                  autoComplete="off"
                  aria-invalid={reviewIssues.errors.some((i) => i.id === 'invoice_number')}
                />
                {reviewIssues.errors.some((i) => i.id === 'invoice_number') ? (
                  <span className="invoice-field-hint is-error">
                    Missing from the scan. Type the number from the top-right of the
                    document (Invoice No. / Inv. No.) — you do not need to recheck the rest.
                  </span>
                ) : null}
              </label>

              <label
                className={fieldToneClass(
                  reviewIssues.errors.some((i) => i.id === 'invoice_date'),
                  false
                )}
                data-review-target="invoice_date"
              >
                <span className="field-label">Invoice date</span>
                <input
                  type="date"
                  className="date-bar"
                  value={header.invoice_date || ''}
                  onChange={(e) => handleHeaderField('invoice_date', e.target.value)}
                  aria-invalid={reviewIssues.errors.some((i) => i.id === 'invoice_date')}
                />
                {reviewIssues.errors.some((i) => i.id === 'invoice_date') ? (
                  <span className="invoice-field-hint is-error">Required.</span>
                ) : null}
              </label>

              <label
                className={fieldToneClass(
                  reviewIssues.errors.some((i) => i.id === 'due_date'),
                  false
                )}
                data-review-target="due_date"
              >
                <span className="field-label">Due date</span>
                <input
                  type="date"
                  className="date-bar"
                  value={header.due_date || ''}
                  onChange={(e) => handleHeaderField('due_date', e.target.value)}
                  aria-invalid={reviewIssues.errors.some((i) => i.id === 'due_date')}
                />
                {reviewIssues.errors.some((i) => i.id === 'due_date') ? (
                  <span className="invoice-field-hint is-error">Due date not given.</span>
                ) : null}
              </label>
            </div>
          </div>

          <div
            className={`invoice-recheck-section${
              reviewIssues.hasErrorTarget('amounts') ? ' invoice-section-invalid' : ''
            }`}
            data-review-target="amounts"
          >
            <h3 className="form-page-section-title">Amounts</h3>
            {!linesMatchSubtotal ? (
              <div className="invoice-recheck-calc-actions">
                <button
                  type="button"
                  className="mes-btn mes-btn-secondary"
                  onClick={() => applyCalculatedFromLines(lines)}
                >
                  Recalculate from line items
                </button>
                <span className="invoice-field-hint is-error">
                  Taxed lines ₹{formatMoney(taxedLinesTotal)} ≠ taxable ₹{formatMoney(header.base_amount)}
                </span>
              </div>
            ) : null}
            {!totalsBalanced ? (
              <p className="invoice-field-hint is-error" style={{ marginBottom: 10 }}>
                Expected ₹{formatMoney(expectedGrandTotal)} (taxable
                {untaxedLinesTotal > 0.05 ? ' + no tax' : ''} + tax ± round off) vs grand ₹
                {formatMoney(header.total_amount)}.
              </p>
            ) : null}
            <div className="form-page-grid invoice-recheck-fields">
              <label
                className={fieldToneClass(!linesMatchSubtotal, false)}
              >
                <span className="field-label">Taxable / base amount</span>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={header.base_amount}
                  onChange={(e) => handleHeaderField('base_amount', e.target.value)}
                  aria-invalid={!linesMatchSubtotal}
                />
                {untaxedLinesTotal > 0.05 ? (
                  <span className="invoice-field-hint">
                    No tax ₹{formatMoney(untaxedLinesTotal)} stays out of this base and is still
                    included in the grand total.
                  </span>
                ) : null}
              </label>

              <label className={fieldToneClass(!totalsBalanced, false)}>
                <span className="field-label">Round off</span>
                <input
                  type="number"
                  step="any"
                  value={header.round_off}
                  onChange={(e) => handleHeaderField('round_off', e.target.value)}
                  aria-invalid={!totalsBalanced}
                />
              </label>

              <label className={fieldToneClass(!totalsBalanced, false)}>
                <span className="field-label">Grand total</span>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={header.total_amount}
                  onChange={(e) => handleHeaderField('total_amount', e.target.value)}
                  aria-invalid={!totalsBalanced}
                />
              </label>
            </div>
          </div>

          <div
            className={`invoice-recheck-section${
              reviewIssues.hasErrorTarget('lines') ? ' invoice-section-invalid' : ''
            }`}
            data-review-target="lines"
          >
            <div className="invoice-recheck-section-head">
              <h3 className="form-page-section-title">Line items</h3>
              <span className="muted invoice-recheck-count">{lineCount}</span>
            </div>
            <InvoiceRecheckLineTable
              lines={lines}
              onChange={handleLineChange}
              onTaxableChange={handleTaxableChange}
              onMasterSelect={handleMasterSelect}
              onCategoryChange={handleCategoryChange}
              onRemove={handleRemoveLine}
              onAdd={handleAddLine}
              rowIssues={Object.fromEntries(
                Object.entries(reviewIssues.lineRowIssues).filter(
                  ([, issue]) => issue?.severity === 'error'
                )
              )}
            />
          </div>

          <div
            className={`invoice-recheck-section${
              reviewIssues.hasErrorTarget('tax') ? ' invoice-section-invalid' : ''
            }`}
            data-review-target="tax"
          >
            <div className="invoice-recheck-section-head">
              <h3 className="form-page-section-title">Tax</h3>
              <span className="muted invoice-recheck-count">{taxes.length}</span>
            </div>
            <InvoiceRecheckTaxTable
              taxes={taxes}
              onChange={handleTaxChange}
              onRemove={handleRemoveTax}
              onAdd={handleAddTax}
              namedKinds={namedTaxKinds}
              taxOptional={isTaxOptionalDocument(documentType)}
              rowIssues={Object.fromEntries(
                Object.entries(reviewIssues.taxRowIssues).filter(
                  ([, issue]) => issue?.severity === 'error'
                )
              )}
            />
          </div>

          <div className="form-page-actions invoice-recheck-actions">
            <button type="button" className="cancel-button" disabled={submitting} onClick={handleCancel}>
              {returnTo && context !== 'girn' ? 'Back to Quick board' : 'Cancel'}
            </button>
            <div className="invoice-confirm-wrap">
              <button
                type="button"
                className="primary-button"
                disabled={submitting}
                onClick={handleConfirm}
              >
                <Check size={16} />
                {confirmLabel}
              </button>
              {errorCount > 0 ? (
                <span className="invoice-confirm-hint">
                  Fix {errorCount} error{errorCount === 1 ? '' : 's'} before save
                </span>
              ) : null}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
