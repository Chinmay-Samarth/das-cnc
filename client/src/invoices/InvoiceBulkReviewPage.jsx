import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, Loader2, Trash2 } from 'lucide-react';
import api from '../api/client';
import {
  AlertBanner,
  PageHeader,
  ProgressBar,
  SkeletonQuickBoard,
} from '../components/mes';
import { appAlert, appConfirm } from '../components/dialog';
import {
  INVOICE_UPLOAD_STAGES,
  isInvoiceUploadBusy,
  useInvoiceUploadQueue,
} from './InvoiceUploadQueueContext';
import {
  buildConfirmPayloadFromReview,
  formatMoneyInr,
} from './invoiceBulkConfirm';
import { repairInvoiceDraft } from './invoiceReviewAutofix';
import { isFuelDocument, isTaxOptionalDocument } from './invoiceFuelLine';
import { taxRowsFromInvoice } from './InvoiceRecheckTaxTable';
import {
  buildInvoiceReviewIssues,
  isOwnCompanySupplierName,
  sumUntaxedLineTotal,
} from './invoiceReviewIssues';
import { isInboxInvoice } from './invoiceWorkspace';

function isReadyStatus(status) {
  return status === 'needs_review' || status === 'done';
}

const DUPLICATE_INVOICE_RE =
  /invoices_supplier_invoice_number_uidx|already exists for this supplier|duplicate invoices are not allowed/i;

function isDuplicateInvoiceError(message) {
  return DUPLICATE_INVOICE_RE.test(String(message || ''));
}

function rowIsDuplicate(row) {
  return Boolean(row && (row.duplicate || isDuplicateInvoiceError(row.error)));
}

function rowHasErrors(row) {
  if (!row) return false;
  if (rowIsDuplicate(row)) return true;
  // Only hard failures / blocking review validation → red. Missing supplier is
  // "needs attention" (amber), not an OCR error highlight.
  // Do not treat a leftover confirm toast string as a red highlight when
  // validation itself is clean (matches the full editor issue list).
  if (row.status === 'error' || row.hasReviewErrors) return true;
  if (isOwnCompanySupplierName(row.supplierName) || isOwnCompanySupplierName(row.suggested?.name)) {
    return true;
  }
  return false;
}

function rowNeedsAttention(row) {
  if (!row || rowHasErrors(row)) return false;
  return Boolean(
    row.needsCreate || !row.supplierId || !String(row.invoiceNumber || '').trim()
  );
}

function jobKey(job) {
  return String(job?.id || '');
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function taxAmountFromInvoice(invoice) {
  if (!invoice) return '';
  if (invoice.tax_amount != null && invoice.tax_amount !== '') {
    return String(invoice.tax_amount);
  }
  const taxes = taxRowsFromInvoice(invoice.tax_items, invoice.base_amount);
  if (!taxes.length) return '';
  const sum = taxes.reduce((acc, t) => acc + (Number(t.amount) || 0), 0);
  return Number.isFinite(sum) ? String(round2(sum)) : '';
}

function taxContextFromInvoice(inv = {}, suggested = null) {
  return {
    supplierGstin: inv.suppliers?.GSTIN || suggested?.GSTIN || '',
    supplierStateCode:
      inv.suppliers?.state || suggested?.state || suggested?.billing_state || '',
    companyStateCode: '29',
    companyGstin: '29AADCD1594JIZC',
    documentType: inv.document_type || inv.raw_ocr_response?.document_type || '',
  };
}

function computeExpectedGrand(baseAmount, taxAmount, roundOff, untaxedAmount = 0) {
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

/**
 * True when the hydrated review still has blocking validation errors.
 * Runs the same autofix as the full editor first so Quick board does not
 * red-flag invoices that open clean after repair.
 */
function reviewHasBlockingErrors(reviewData, row = {}) {
  if (!reviewData) return false;
  const inv = reviewData.invoice || {};
  const rawLines = Array.isArray(reviewData.lines)
    ? reviewData.lines
    : Array.isArray(inv.line_items)
      ? inv.line_items
      : [];
  const rawTaxes = taxRowsFromInvoice(inv.tax_items, inv.base_amount);
  const dueFilled =
    inv.due_date ||
    (inv.invoice_date
      ? (() => {
          const raw = String(inv.invoice_date).slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return inv.due_date;
          const d = new Date(`${raw}T00:00:00`);
          d.setDate(d.getDate() + 30);
          return d.toISOString().slice(0, 10);
        })()
      : inv.due_date);
  const repaired = repairInvoiceDraft({
    lines: rawLines,
    taxes: rawTaxes,
    header: {
      invoice_number: row.invoiceNumber ?? inv.invoice_number,
      invoice_date: inv.invoice_date,
      due_date: dueFilled,
      base_amount: inv.base_amount,
      tax_amount: inv.tax_amount,
      total_amount:
        row.totalAmount != null && row.totalAmount !== ''
          ? row.totalAmount
          : inv.total_amount,
      round_off: inv.round_off,
    },
    mode: 'load',
    taxContext: taxContextFromInvoice(inv, reviewData.suggested_supplier || row.suggested),
  });
  const lines = repaired.lines;
  const taxes = repaired.taxes;
  const header = repaired.header;
  const taxTotal = round2(taxes.reduce((sum, t) => sum + (Number(t.amount) || 0), 0));
  const untaxed = sumUntaxedLineTotal(lines);
  const expectedGrandTotal = computeExpectedGrand(
    header.base_amount,
    taxTotal,
    header.round_off,
    untaxed
  );
  const grand = Number(header.total_amount);
  const totalsBalanced =
    expectedGrandTotal !== '' &&
    Number.isFinite(grand) &&
    Math.abs(grand - Number(expectedGrandTotal)) < 0.005;
  try {
    const issues = buildInvoiceReviewIssues({
      supplierId: row.supplierId || inv.supplier_id || '',
      supplierName:
        row.supplierName ||
        inv.suppliers?.name ||
        reviewData.suggested_supplier?.name ||
        '',
      suggestedSupplierName:
        row.suggested?.name || reviewData.suggested_supplier?.name || '',
      header,
      lines,
      taxes,
      taxTotal,
      expectedGrandTotal,
      totalsBalanced,
      ocrWarnings: reviewData.review?.ocr_warnings || inv.ocr_warnings || [],
      documentType: inv.document_type || inv.raw_ocr_response?.document_type || '',
    });
    // Missing supplier / invoice # are "needs attention" (amber), not red errors.
    const softIds = new Set(['supplier', 'invoice_number']);
    return issues.errors.some((issue) => !softIds.has(issue.id));
  } catch {
    return false;
  }
}

function previewFromInvoice(invoice, suggested) {
  if (!invoice && !suggested) return {};
  const supplierId = invoice?.supplier_id || '';
  const supplierName = invoice?.suppliers?.name || suggested?.name || '';
  const needsCreate = !supplierId && Boolean(suggested?.name || suggested?.GSTIN);
  return {
    supplierId,
    supplierName,
    suggested: suggested || null,
    needsCreate,
    createSupplier: needsCreate,
    invoiceNumber: invoice?.invoice_number || '',
    registerSerial: String(invoice?.register_serial || '').trim().toUpperCase(),
    totalAmount:
      invoice?.total_amount == null || invoice?.total_amount === ''
        ? ''
        : String(invoice.total_amount),
    taxAmount: taxAmountFromInvoice(invoice),
    confirmed: invoice?.review_status === 'confirmed',
    source: invoice?.import_source === 'folder' ? 'folder' : 'upload',
    duplicate: isDuplicateInvoiceError(invoice?.import_error),
  };
}

function stagePct(status) {
  return INVOICE_UPLOAD_STAGES[status]?.pct ?? 10;
}

function buildReturnPath(batchId) {
  if (batchId) return `/invoices/bulk-review?batch=${encodeURIComponent(batchId)}`;
  return '/invoices/bulk-review';
}

export default function InvoiceBulkReviewPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const batchIdParam = searchParams.get('batch') || '';
  const focusId = searchParams.get('focus') || '';
  const {
    jobs,
    dismissJob,
    markInvoiceAdded,
    unmarkInvoiceAdded,
  } = useInvoiceUploadQueue();

  const [sessionOrder, setSessionOrder] = useState([]);
  const [rows, setRows] = useState({});
  const hydrateRef = useRef(new Set());
  const hydratedRef = useRef(new Set());
  const hydrateQueueRef = useRef([]);
  const hydrateActiveRef = useRef(0);
  const [confirming, setConfirming] = useState(false);
  const [globalError, setGlobalError] = useState('');
  const [seeding, setSeeding] = useState(false);
  const [bulkOcrRunning, setBulkOcrRunning] = useState(false);
  const bulkCurrentIdRef = useRef(null);

  const HYDRATE_CONCURRENCY = 3;

  const clearHydrateState = useCallback((key) => {
    if (!key) return;
    hydratedRef.current.delete(key);
    hydrateRef.current.delete(key);
    hydrateQueueRef.current = hydrateQueueRef.current.filter(
      (entry) => entry?.item?.key !== key
    );
  }, []);

  const queueBatchJobs = useMemo(() => {
    const invoicesJobs = jobs.filter((j) => j.source === 'invoices');
    if (batchIdParam) {
      return invoicesJobs.filter((j) => j.batchId === batchIdParam);
    }
    const byBatch = new Map();
    invoicesJobs.forEach((j) => {
      if (!j.batchId) return;
      if (!byBatch.has(j.batchId)) byBatch.set(j.batchId, []);
      byBatch.get(j.batchId).push(j);
    });
    return [...byBatch.values()].find((list) => list.length >= 2) || [];
  }, [jobs, batchIdParam]);

  const activeBatchId =
    batchIdParam || queueBatchJobs[0]?.batchId || sessionOrder[0]?.batchId || '';

  const returnPath = buildReturnPath(activeBatchId);

  // Seed from live upload batch.
  useEffect(() => {
    if (!queueBatchJobs.length) return;
    setSessionOrder((prev) => {
      const map = new Map(prev.map((item) => [item.key, item]));
      let changed = false;
      queueBatchJobs.forEach((job) => {
        const key = jobKey(job);
        if (!key) return;
        const next = {
          key,
          jobId: job.id,
          batchId: job.batchId,
          fileName: job.fileName,
          invoiceId: job.invoiceId,
        };
        const existing = map.get(key);
        if (
          !existing ||
          existing.invoiceId !== next.invoiceId ||
          existing.fileName !== next.fileName
        ) {
          map.set(key, next);
          changed = true;
        }
      });
      if (!changed && map.size === prev.length) return prev;
      const nextOrder = [];
      const seen = new Set();
      prev.forEach((item) => {
        const updated = map.get(item.key);
        if (updated) {
          nextOrder.push(updated);
          seen.add(item.key);
        } else {
          nextOrder.push(item);
          seen.add(item.key);
        }
      });
      queueBatchJobs.forEach((job) => {
        const key = jobKey(job);
        if (!key || seen.has(key)) return;
        nextOrder.push(map.get(key));
        seen.add(key);
      });
      return nextOrder;
    });
  }, [queueBatchJobs]);

  /**
   * Merge inbox drafts into the board: add new IDs, flip extracting → processing,
   * and invalidate hydrate when OCR finishes so rows show the latest scan.
   */
  const mergeInboxDrafts = useCallback(
    (
      drafts,
      { replace = false, bulkCurrentId = null, appendNew = true } = {}
    ) => {
      const list = Array.isArray(drafts) ? drafts.filter(isInboxInvoice) : [];
      const focused =
        replace && focusId
          ? list
              .filter((d) => String(d.id) === String(focusId))
              .concat(list.filter((d) => String(d.id) !== String(focusId)))
          : list;

      const draftById = new Map(focused.map((inv) => [String(inv.id), inv]));

      setSessionOrder((prev) => {
        if (replace) {
          return focused.map((inv) => ({
            key: `inv-${inv.id}`,
            jobId: null,
            batchId: null,
            fileName: inv.import_filename || inv.invoice_number || 'Invoice',
            invoiceId: inv.id,
            seedStatus: invoiceStatusFromList(inv, bulkCurrentId),
          }));
        }

        const byKey = new Map(prev.map((item) => [item.key, item]));
        let changed = false;
        const next = prev.map((item) => {
          if (item.jobId) return item;
          const inv = item.invoiceId ? draftById.get(String(item.invoiceId)) : null;
          if (!inv) return item;
          const seedStatus = invoiceStatusFromList(inv, bulkCurrentId);
          const fileName = inv.import_filename || inv.invoice_number || item.fileName;
          if (item.seedStatus === seedStatus && item.fileName === fileName) return item;
          changed = true;
          return { ...item, seedStatus, fileName };
        });

        if (appendNew) {
          focused.forEach((inv) => {
            const key = `inv-${inv.id}`;
            if (byKey.has(key)) return;
            // Also skip if this invoice already appears via a live upload job.
            const alreadyOnBoard = prev.some(
              (item) => String(item.invoiceId || '') === String(inv.id)
            );
            if (alreadyOnBoard) return;
            changed = true;
            const entry = {
              key,
              jobId: null,
              batchId: null,
              fileName: inv.import_filename || inv.invoice_number || 'Invoice',
              invoiceId: inv.id,
              seedStatus: invoiceStatusFromList(inv, bulkCurrentId),
            };
            byKey.set(key, entry);
            next.push(entry);
          });
        }

        return changed ? next : prev;
      });

      setRows((prev) => {
        if (replace) {
          const nextRows = {};
          focused.forEach((inv) => {
            const key = `inv-${inv.id}`;
            const preview = previewFromInvoice(inv, null);
            const status = invoiceStatusFromList(inv, bulkCurrentId);
            nextRows[key] = {
              ...preview,
              jobId: null,
              invoiceId: inv.id,
              fileName: inv.import_filename || inv.invoice_number || 'Invoice',
              status,
              pct: status === 'ready' || status === 'confirmed' ? 100 : 55,
              error: inv.import_error || (status === 'error' ? 'OCR failed' : ''),
              review: null,
              hydrating: false,
              confidence: inv.ocr_confidence_level ?? null,
              createSupplier: Boolean(preview.needsCreate),
            };
          });
          return nextRows;
        }

        let nextMap = prev;
        let changed = false;
        const touch = (key, row) => {
          if (!changed) {
            nextMap = { ...nextMap };
            changed = true;
          }
          nextMap[key] = row;
        };

        const applyDraft = (inv, { allowCreate }) => {
          const key = `inv-${inv.id}`;
          const seedStatus = invoiceStatusFromList(inv, bulkCurrentId);
          const preview = previewFromInvoice(inv, null);
          const current = nextMap[key];

          if (current?.confirmed || current?.status === 'confirmed') return;
          if (current?.status === 'confirming') return;

          if (!current) {
            if (!allowCreate) return;
            clearHydrateState(key);
            touch(key, {
              ...preview,
              jobId: null,
              invoiceId: inv.id,
              fileName: inv.import_filename || inv.invoice_number || 'Invoice',
              status: seedStatus,
              pct: seedStatus === 'ready' || seedStatus === 'confirmed' ? 100 : 55,
              error: inv.import_error || (seedStatus === 'error' ? 'OCR failed' : ''),
              review: null,
              hydrating: false,
              confidence: inv.ocr_confidence_level ?? null,
              createSupplier: Boolean(preview.needsCreate),
            });
            return;
          }

          const nowBusy = seedStatus === 'processing' || seedStatus === 'waiting';

          if (nowBusy) {
            if (
              current.status !== 'processing' ||
              current.review ||
              current.hasReviewErrors
            ) {
              clearHydrateState(key);
              touch(key, {
                ...current,
                fileName:
                  inv.import_filename || inv.invoice_number || current.fileName,
                status: 'processing',
                pct: 55,
                error: '',
                review: null,
                hydrating: false,
                hasReviewErrors: false,
                justReady: false,
                confidence: inv.ocr_confidence_level ?? current.confidence ?? null,
              });
            }
            return;
          }

          if (seedStatus === 'error') {
            if (current.status !== 'error') {
              clearHydrateState(key);
              touch(key, {
                ...current,
                status: 'error',
                pct: 100,
                error: inv.import_error || current.error || 'OCR failed',
                review: null,
                hydrating: false,
                hasReviewErrors: false,
              });
            }
            return;
          }

          // OCR finished — drop stale review and re-hydrate once.
          if (seedStatus === 'ready' && current.status === 'processing') {
            clearHydrateState(key);
            touch(key, {
              ...current,
              ...preview,
              fileName:
                inv.import_filename || inv.invoice_number || current.fileName,
              status: 'hydrating',
              pct: 90,
              error: '',
              review: null,
              hydrating: false,
              hasReviewErrors: false,
              confidence: inv.ocr_confidence_level ?? current.confidence ?? null,
              createSupplier:
                preview.needsCreate != null
                  ? Boolean(preview.needsCreate)
                  : Boolean(current.createSupplier),
            });
          }
        };

        if (appendNew) {
          focused.forEach((inv) => applyDraft(inv, { allowCreate: true }));
        } else {
          // Live upload batch: only refresh inbox-keyed rows already on the board.
          Object.keys(nextMap).forEach((key) => {
            if (!key.startsWith('inv-')) return;
            const inv = draftById.get(key.slice(4));
            if (inv) applyDraft(inv, { allowCreate: false });
          });
        }

        return changed ? nextMap : prev;
      });
    },
    [clearHydrateState, focusId]
  );

  // When opened from Inbox without a live batch, load inbox drafts.
  // Do not gate with a ref — React Strict Mode runs effect → cleanup → effect on the
  // same instance; a sticky ref would skip the second run and leave the board empty.
  useEffect(() => {
    if (queueBatchJobs.length) return;
    let cancelled = false;

    (async () => {
      setSeeding(true);
      setGlobalError('');
      try {
        const { data } = await api.get('/invoices/list', {
          params: { workspace: 'inbox' },
        });
        if (cancelled) return;
        const drafts = Array.isArray(data) ? data : [];
        hydrateRef.current.clear();
        hydratedRef.current.clear();
        hydrateQueueRef.current = [];
        hydrateActiveRef.current = 0;
        mergeInboxDrafts(drafts, { replace: true, bulkCurrentId: bulkCurrentIdRef.current });
      } catch (err) {
        if (!cancelled) {
          setGlobalError(
            err.response?.data?.error || err.message || 'Unable to load inbox drafts'
          );
        }
      } finally {
        if (!cancelled) setSeeding(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [queueBatchJobs.length, focusId, mergeInboxDrafts]);

  // Keep board in sync with bulk OCR re-runs and folder/inbox additions.
  // Slow cadence + backoff so polling does not trip the API rate limit.
  useEffect(() => {
    let cancelled = false;
    let timer = null;
    let delay = bulkOcrRunning ? 5000 : 10000;

    const schedule = (ms) => {
      if (cancelled) return;
      timer = setTimeout(run, ms);
    };

    const run = async () => {
      try {
        const [listRes, statusRes] = await Promise.all([
          api.get('/invoices/list', { params: { workspace: 'inbox' } }),
          api.get('/invoices/retry-ocr/needs-review/status').catch(() => null),
        ]);
        if (cancelled) return;

        const progress = statusRes?.data || null;
        const running = Boolean(progress?.running);
        const currentId = progress?.currentId || null;
        bulkCurrentIdRef.current = currentId;
        setBulkOcrRunning(running);

        const drafts = Array.isArray(listRes.data) ? listRes.data : [];
        // Live upload batch owns its rows — only refresh matching inbox keys, don't dump whole inbox.
        mergeInboxDrafts(drafts, {
          replace: false,
          bulkCurrentId: currentId,
          appendNew: queueBatchJobs.length === 0,
        });
        delay = running ? 5000 : 10000;
      } catch (err) {
        // Poll failures / 429 are non-fatal — back off quietly.
        delay = err?.response?.status === 429 ? Math.min(delay * 2, 30000) : delay;
      }
      schedule(delay);
    };

    run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [mergeInboxDrafts, bulkOcrRunning, queueBatchJobs.length]);

  const jobsById = useMemo(() => {
    const map = new Map();
    queueBatchJobs.forEach((job) => map.set(job.id, job));
    return map;
  }, [queueBatchJobs]);

  const patchRow = useCallback((key, patch) => {
    setRows((prev) => {
      const current = prev[key] || {};
      const next = { ...current, ...patch };
      const keys = Object.keys(patch);
      if (keys.length && keys.every((k) => Object.is(current[k], patch[k]))) {
        return prev;
      }
      return { ...prev, [key]: next };
    });
  }, []);

  const runHydrateRow = useCallback(
    async (item, job) => {
      const key = item.key;
      const invoiceId = job?.invoiceId || item.invoiceId;
      if (!invoiceId) return;
      if (hydratedRef.current.has(key)) return;
      if (hydrateRef.current.has(key)) return;
      hydrateRef.current.add(key);
      patchRow(key, { hydrating: true });

      try {
        const { data } = await api.get(`/invoices/${invoiceId}/review`);
        const inv = data.invoice || {};
        const suggested = data.suggested_supplier || null;
        const preview = previewFromInvoice(inv, suggested);
        hydratedRef.current.add(key);

        setRows((prev) => {
          const current = prev[key] || {};
          if (current.confirmed || current.status === 'confirmed') return prev;
          const userTouchedNumber =
            current.invoiceNumber != null &&
            current.invoiceNumber !== '' &&
            current.invoiceNumber !== (preview.invoiceNumber || '');
          const userTouchedTotal =
            current.totalAmount != null &&
            current.totalAmount !== '' &&
            String(current.totalAmount) !== String(preview.totalAmount || '');
          const mergedPreview = {
            ...current,
            ...preview,
            jobId: job?.id || current.jobId || item.jobId,
            invoiceId,
            fileName: job?.fileName || item.fileName || current.fileName,
            review: data,
            invoiceNumber: userTouchedNumber
              ? current.invoiceNumber
              : preview.invoiceNumber || current.invoiceNumber || '',
            totalAmount: userTouchedTotal
              ? current.totalAmount
              : preview.totalAmount || current.totalAmount || '',
            taxAmount: preview.taxAmount || current.taxAmount || '',
            status: preview.confirmed ? 'confirmed' : 'ready',
            hydrating: false,
            justReady: !preview.confirmed,
            error: '',
            pct: 100,
            confidence:
              data.review?.ocr_confidence_level ??
              inv.ocr_confidence_level ??
              current.confidence ??
              null,
            createSupplier: preview.needsCreate
              ? true
              : Boolean(current.createSupplier),
          };
          mergedPreview.hasReviewErrors = reviewHasBlockingErrors(data, mergedPreview);
          // Prefer repaired tax total for the Tax column so it matches Review.
          try {
            const repaired = repairInvoiceDraft({
              lines: data.lines || inv.line_items || [],
              taxes: taxRowsFromInvoice(inv.tax_items, inv.base_amount),
              header: {
                invoice_number: mergedPreview.invoiceNumber,
                invoice_date: inv.invoice_date,
                due_date: inv.due_date,
                base_amount: inv.base_amount,
                tax_amount: inv.tax_amount,
                total_amount: mergedPreview.totalAmount,
                round_off: inv.round_off,
              },
              mode: 'load',
              taxContext: taxContextFromInvoice(inv, data.suggested_supplier || mergedPreview.suggested),
            });
            const repairedTax = round2(
              repaired.taxes.reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
            );
            if (repairedTax > 0.005) {
              mergedPreview.taxAmount = String(repairedTax);
            }
          } catch {
            /* keep preview tax */
          }

          return {
            ...prev,
            [key]: mergedPreview,
          };
        });

        window.setTimeout(() => {
          setRows((prev) => {
            const current = prev[key];
            if (!current?.justReady) return prev;
            return {
              ...prev,
              [key]: { ...current, justReady: false, justReadyAcknowledged: true },
            };
          });
        }, 800);
      } catch (err) {
        patchRow(key, {
          hydrating: false,
          status: 'error',
          error:
            err.response?.data?.error ||
            err.message ||
            'Unable to load invoice for review',
        });
      } finally {
        hydrateRef.current.delete(key);
      }
    },
    [patchRow]
  );

  const pumpHydrateQueue = useCallback(() => {
    while (
      hydrateActiveRef.current < HYDRATE_CONCURRENCY &&
      hydrateQueueRef.current.length
    ) {
      const next = hydrateQueueRef.current.shift();
      if (!next) break;
      const { item, job } = next;
      const key = item.key;
      if (hydratedRef.current.has(key) || hydrateRef.current.has(key)) continue;
      hydrateActiveRef.current += 1;
      runHydrateRow(item, job).finally(() => {
        hydrateActiveRef.current = Math.max(0, hydrateActiveRef.current - 1);
        pumpHydrateQueue();
      });
    }
  }, [HYDRATE_CONCURRENCY, runHydrateRow]);

  const enqueueHydrate = useCallback(
    (item, job) => {
      const key = item?.key;
      if (!key) return;
      if (hydratedRef.current.has(key) || hydrateRef.current.has(key)) return;
      if (hydrateQueueRef.current.some((entry) => entry.item.key === key)) return;
      hydrateQueueRef.current.push({ item, job });
      pumpHydrateQueue();
    },
    [pumpHydrateQueue]
  );

  const hydrateRow = enqueueHydrate;

  // Soft-sync queue job progress.
  useEffect(() => {
    setRows((prev) => {
      let nextMap = prev;
      let changed = false;
      const touch = (key, nextRow) => {
        const current = nextMap[key];
        if (
          current &&
          current.status === nextRow.status &&
          current.pct === nextRow.pct &&
          current.invoiceId === nextRow.invoiceId &&
          current.supplierName === nextRow.supplierName &&
          current.invoiceNumber === nextRow.invoiceNumber &&
          current.totalAmount === nextRow.totalAmount &&
          current.taxAmount === nextRow.taxAmount &&
          current.error === nextRow.error &&
          current.hasReviewErrors === nextRow.hasReviewErrors
        ) {
          return;
        }
        if (!changed) {
          nextMap = { ...nextMap };
          changed = true;
        }
        nextMap[key] = nextRow;
      };

      sessionOrder.forEach((item) => {
        const job = item.jobId ? jobsById.get(item.jobId) : null;
        const key = item.key;
        const current = nextMap[key];
        if (current?.confirmed || current?.status === 'confirmed') return;
        if (current?.status === 'confirming') return;

        if (!job) {
          if (!current) {
            touch(key, {
              jobId: item.jobId,
              invoiceId: item.invoiceId,
              fileName: item.fileName,
              status: item.seedStatus === 'processing' ? 'processing' : item.invoiceId ? 'hydrating' : 'waiting',
              pct: item.seedStatus === 'processing' ? 55 : 5,
              error: '',
            });
            return;
          }
          // Inbox rows: reflect seedStatus while OCR re-runs (no live upload job).
          if (item.seedStatus === 'processing' && current.status !== 'processing') {
            clearHydrateState(key);
            touch(key, {
              ...current,
              status: 'processing',
              pct: 55,
              error: '',
              review: null,
              hydrating: false,
              hasReviewErrors: false,
              justReady: false,
            });
          }
          return;
        }

        const previewInvoice = job.result?.invoice || null;
        const preview = previewFromInvoice(previewInvoice, null);
        const busy = isInvoiceUploadBusy(job.status);
        const ready = isReadyStatus(job.status);
        const failed = job.status === 'error';

        let status = current?.status || 'waiting';
        if (failed) status = 'error';
        else if (current?.status === 'ready' && current?.review) status = 'ready';
        else if (ready && current?.review) status = 'ready';
        else if (ready && previewInvoice) status = current?.hydrating ? 'hydrating' : 'ready';
        else if (ready) status = 'hydrating';
        else if (busy) status = 'processing';

        touch(key, {
          ...(current || {}),
          jobId: job.id,
          invoiceId: job.invoiceId || item.invoiceId || current?.invoiceId,
          fileName: job.fileName || item.fileName,
          status,
          pct: stagePct(job.status),
          error: failed ? job.error || current?.error || '' : current?.error || '',
          supplierId: current?.supplierId || preview.supplierId || '',
          supplierName: current?.supplierName || preview.supplierName || '',
          suggested: current?.suggested || preview.suggested || null,
          needsCreate:
            current?.needsCreate != null ? current.needsCreate : Boolean(preview.needsCreate),
          createSupplier:
            current?.createSupplier != null
              ? current.createSupplier
              : Boolean(preview.needsCreate || preview.createSupplier),
          invoiceNumber:
            current?.invoiceNumber != null && current.invoiceNumber !== ''
              ? current.invoiceNumber
              : preview.invoiceNumber || '',
          totalAmount:
            current?.totalAmount != null && current.totalAmount !== ''
              ? current.totalAmount
              : preview.totalAmount || '',
          taxAmount:
            current?.taxAmount != null && current.taxAmount !== ''
              ? current.taxAmount
              : preview.taxAmount || '',
          registerSerial:
            current?.registerSerial != null && current.registerSerial !== ''
              ? current.registerSerial
              : preview.registerSerial || '',
          review: current?.review || null,
          source: current?.source || preview.source || 'upload',
          confirmed: Boolean(current?.confirmed),
          hydrating: Boolean(current?.hydrating),
          justReady: Boolean(current?.justReady),
          hasReviewErrors: Boolean(current?.hasReviewErrors),
          confidence:
            current?.confidence ??
            job.result?.ocr_confidence_level ??
            previewInvoice?.ocr_confidence_level ??
            null,
        });
      });

      return changed ? nextMap : prev;
    });
  }, [sessionOrder, jobsById, clearHydrateState]);

  useEffect(() => {
    sessionOrder.forEach((item) => {
      const job = item.jobId ? jobsById.get(item.jobId) : null;
      const invoiceId = job?.invoiceId || item.invoiceId;
      if (!invoiceId) return;
      if (hydratedRef.current.has(item.key) || hydrateRef.current.has(item.key)) return;

      if (job) {
        if (!isReadyStatus(job.status) && job.status !== 'error') return;
        hydrateRow(item, job);
        return;
      }

      // Inbox-seeded rows (no live queue job) — skip still-processing drafts.
      if (item.seedStatus === 'processing' || item.seedStatus === 'waiting') return;
      hydrateRow(item, null);
    });
  }, [sessionOrder, jobsById, hydrateRow]);

  // Refresh a single row after returning from the full editor.
  useEffect(() => {
    const refreshedId = location.state?.refreshedInvoiceId;
    if (!refreshedId) return;
    const entry = sessionOrder.find(
      (item) => String(item.invoiceId) === String(refreshedId)
    );
    if (!entry) return;

    hydratedRef.current.delete(entry.key);
    hydrateRef.current.delete(entry.key);
    (async () => {
      try {
        const detail = await api.get(`/invoices/${refreshedId}`);
        const inv = detail.data?.invoice;
        if (inv?.review_status === 'confirmed' || !isInboxInvoice(inv)) {
          patchRow(entry.key, {
            status: 'confirmed',
            confirmed: true,
            supplierName: inv?.suppliers?.name || '',
            invoiceNumber: inv?.invoice_number || '',
            totalAmount:
              inv?.total_amount == null || inv?.total_amount === ''
                ? ''
                : String(inv.total_amount),
            taxAmount: taxAmountFromInvoice(inv),
            registerSerial: String(inv?.register_serial || '').trim().toUpperCase(),
            hydrating: false,
            error: '',
            hasReviewErrors: false,
          });
          if (entry.jobId) dismissJob(entry.jobId);
          return;
        }
        await runHydrateRow(entry, entry.jobId ? jobsById.get(entry.jobId) : null);
      } catch {
        await runHydrateRow(entry, entry.jobId ? jobsById.get(entry.jobId) : null);
      }
    })();

    navigate(`${location.pathname}${location.search}`, { replace: true, state: {} });
  }, [
    location.state,
    location.pathname,
    location.search,
    sessionOrder,
    jobsById,
    runHydrateRow,
    patchRow,
    dismissJob,
    navigate,
  ]);

  const orderedRows = useMemo(() => {
    return sessionOrder.map((item) => {
      const job = item.jobId ? jobsById.get(item.jobId) || null : null;
      const row = rows[item.key] || {
        jobId: item.jobId,
        invoiceId: item.invoiceId,
        fileName: item.fileName,
        status: 'waiting',
        pct: 5,
        error: '',
      };
      return { key: item.key, item, job, row };
    });
  }, [sessionOrder, jobsById, rows]);

  const readyCount = orderedRows.filter(
    (r) =>
      r.row.status === 'ready' &&
      r.row.review &&
      !rowHasErrors(r.row) &&
      !rowNeedsAttention(r.row)
  ).length;
  const reviewNeededCount = orderedRows.filter(
    (r) =>
      (r.row.status === 'ready' &&
        r.row.review &&
        (rowHasErrors(r.row) || rowNeedsAttention(r.row))) ||
      r.row.status === 'error' ||
      Boolean(r.row.error)
  ).length;
  const confirmedCount = orderedRows.filter(
    (r) => r.row.status === 'confirmed' || r.row.confirmed
  ).length;
  const processingCount = orderedRows.filter((r) =>
    ['processing', 'waiting', 'hydrating'].includes(r.row.status)
  ).length;
  const failedCount = orderedRows.filter((r) => rowHasErrors(r.row)).length;

  function openFullEditor(entry) {
    const invoiceId = entry.row.invoiceId || entry.item.invoiceId;
    if (!invoiceId) return;
    const returnQs = encodeURIComponent(returnPath);
    navigate(`/invoices/${invoiceId}/review?return=${returnQs}`, {
      state: entry.row.review ? { reviewSeed: entry.row.review } : undefined,
    });
  }

  async function confirmOne(entry, { skipAlerts = false } = {}) {
    const { key, row } = entry;
    if (!row?.invoiceId || row.status !== 'ready' || !row.review) {
      return { ok: false, error: row?.hydrating ? 'Still loading details…' : 'Not ready' };
    }
    if (rowHasErrors(row)) {
      return {
        ok: false,
        error: 'This invoice has errors — open Review and fix them before confirming',
      };
    }
    if (!String(row.invoiceNumber || '').trim()) {
      return { ok: false, error: 'Invoice number is required' };
    }

    let supplierId = row.supplierId;
    const shouldCreate =
      Boolean(row.createSupplier) ||
      Boolean(row.needsCreate && (row.suggested?.name || row.suggested?.GSTIN));
    if (!supplierId && shouldCreate && (row.suggested?.name || row.suggested?.GSTIN)) {
      try {
        const { data } = await api.post(`/invoices/${row.invoiceId}/create-supplier`, {
          suggested_supplier: row.suggested,
        });
        supplierId = data.supplier_id || data.invoice?.supplier_id || '';
        patchRow(key, {
          supplierId,
          supplierName: data.invoice?.suppliers?.name || row.supplierName,
          needsCreate: false,
          createSupplier: false,
        });
      } catch (err) {
        return {
          ok: false,
          error: err.response?.data?.error || err.message || 'Could not create supplier',
        };
      }
    }

    if (!supplierId) {
      return { ok: false, error: 'Select or create a supplier before confirming' };
    }

    try {
      const inv = row.review?.invoice || {};
      const rawLines = Array.isArray(row.review?.lines)
        ? row.review.lines
        : Array.isArray(inv.line_items)
          ? inv.line_items
          : [];
      const repaired = repairInvoiceDraft({
        lines: rawLines,
        taxes: taxRowsFromInvoice(inv.tax_items, inv.base_amount),
        header: {
          invoice_number: row.invoiceNumber ?? inv.invoice_number,
          invoice_date: inv.invoice_date,
          due_date: inv.due_date,
          base_amount: inv.base_amount,
          tax_amount: inv.tax_amount,
          total_amount: row.totalAmount ?? inv.total_amount,
          round_off: inv.round_off,
        },
        mode: 'load',
        taxContext: taxContextFromInvoice(inv, row.suggested),
      });
      const taxTotal = round2(
        repaired.taxes.reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
      );
      const documentType = inv.document_type || inv.raw_ocr_response?.document_type || '';
      const taxMayBeZero =
        isTaxOptionalDocument(documentType) ||
        isFuelDocument(repaired.lines, documentType) ||
        (repaired.lines.length > 0 && repaired.lines.every((line) => line?.taxable === false));
      if (!(taxTotal > 0.005) && !taxMayBeZero) {
        return {
          ok: false,
          error: 'Tax cannot be 0 — open Review and enter tax before confirming',
        };
      }
      const expectedGrand = computeExpectedGrand(
        repaired.header.base_amount,
        taxTotal,
        repaired.header.round_off,
        sumUntaxedLineTotal(repaired.lines)
      );
      const reconciledTotal =
        expectedGrand !== '' ? expectedGrand : row.totalAmount;
      const payload = buildConfirmPayloadFromReview(
        {
          ...row.review,
          invoice: {
            ...inv,
            line_items: repaired.lines,
            tax_items: repaired.taxes,
            base_amount: repaired.header.base_amount,
            round_off: repaired.header.round_off,
            tax_amount: taxTotal,
            total_amount: reconciledTotal,
          },
          lines: repaired.lines,
        },
        {
          supplier_id: supplierId,
          invoice_number: row.invoiceNumber,
          total_amount: reconciledTotal,
          create_supplier: false,
          suggested_supplier: row.suggested,
        }
      );
      // Server asserts uniqueness; skip a separate check-duplicate round-trip.
      await api.post(`/invoices/${row.invoiceId}/confirm-review`, payload);
      markInvoiceAdded(row.invoiceId);
      if (row.jobId) dismissJob(row.jobId);
      patchRow(key, {
        status: 'confirmed',
        confirmed: true,
        error: '',
        hydrating: false,
        justReady: false,
      });
      return { ok: true };
    } catch (err) {
      const message = err.response?.data?.error || err.message || 'Confirm failed';
      const duplicate = isDuplicateInvoiceError(message);
      if (!skipAlerts && !duplicate) {
        await appAlert({ title: 'Could not confirm', message, tone: 'danger' });
      }
      patchRow(key, { error: message, duplicate: duplicate || Boolean(row.duplicate) });
      return { ok: false, error: message };
    }
  }

  async function handleConfirmOne(entry, event) {
    event?.stopPropagation?.();
    setGlobalError('');
    patchRow(entry.key, { status: 'confirming', error: '' });
    const result = await confirmOne(entry);
    if (!result.ok) {
      patchRow(entry.key, { status: 'ready', error: result.error || '' });
    }
  }

  async function handleDeleteDuplicate(entry, event) {
    event?.stopPropagation?.();
    const { key, row } = entry;
    if (!row?.invoiceId) return;
    const ok = await appConfirm({
      title: 'Delete this duplicate?',
      message: `${row.fileName || 'This invoice'} already exists${
        row.supplierName ? ` for ${row.supplierName}` : ''
      }${row.invoiceNumber ? ` (invoice ${row.invoiceNumber})` : ''}. Delete this draft? The saved invoice is not touched.`,
      tone: 'danger',
      confirmLabel: 'Delete',
      cancelLabel: 'Keep',
    });
    if (!ok) return;
    patchRow(key, { status: 'confirming' });
    try {
      await api.post(`/invoices/${row.invoiceId}/abandon-review`);
      unmarkInvoiceAdded?.(row.invoiceId);
      if (row.jobId) dismissJob(row.jobId);
      clearHydrateState(key);
      setSessionOrder((prev) => prev.filter((item) => item.key !== key));
      setRows((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch (err) {
      patchRow(key, { status: row.status });
      await appAlert({
        title: 'Could not delete',
        message: err.response?.data?.error || err.message || 'Delete failed',
        tone: 'danger',
      });
    }
  }

  async function handleConfirmAll() {
    const eligible = orderedRows.filter(
      (e) => e.row.status === 'ready' && e.row.review && !rowHasErrors(e.row)
    );
    if (!eligible.length) {
      await appAlert({
        title: 'Nothing to confirm',
        message: processingCount
          ? 'Wait for OCR to finish on remaining files.'
          : reviewNeededCount
            ? 'Rows with errors must be fixed in Review first.'
            : 'No invoices are ready to confirm.',
        tone: 'warning',
      });
      return;
    }

    const needingCreate = eligible.filter((e) => !e.row.supplierId && e.row.createSupplier);
    if (needingCreate.length) {
      const names = needingCreate
        .map((e) => e.row.supplierName || e.row.suggested?.name || 'Supplier')
        .slice(0, 5)
        .join(', ');
      const ok = await appConfirm({
        title: 'Create missing suppliers?',
        tone: 'warning',
        message:
          `${needingCreate.length} invoice(s) need a new supplier ` +
          `(${names}${needingCreate.length > 5 ? '…' : ''}).\n\n` +
          'Create them with the scanned name and GSTIN, then confirm all?',
        confirmLabel: 'Create & confirm',
        cancelLabel: 'Cancel',
      });
      if (!ok) return;
    }

    const missingSupplier = eligible.filter((e) => !e.row.supplierId && !e.row.createSupplier);
    if (missingSupplier.length) {
      await appAlert({
        title: 'Supplier required',
        message:
          `${missingSupplier.length} row(s) have no supplier. Open the editor for those rows.`,
        tone: 'danger',
      });
      return;
    }

    setConfirming(true);
    setGlobalError('');
    let okCount = 0;
    const failures = [];
    const CONCURRENCY = 3;

    for (let i = 0; i < eligible.length; i += CONCURRENCY) {
      const batch = eligible.slice(i, i + CONCURRENCY);
      batch.forEach((entry) => patchRow(entry.key, { status: 'confirming', error: '' }));
      const results = await Promise.all(
        batch.map((entry) => confirmOne(entry, { skipAlerts: true }))
      );
      results.forEach((result, idx) => {
        const entry = batch[idx];
        if (result.ok) okCount += 1;
        else {
          failures.push(`${entry.row.fileName}: ${result.error}`);
          patchRow(entry.key, { status: 'ready', error: result.error || '' });
        }
      });
    }

    setConfirming(false);

    if (failures.length) {
      setGlobalError(
        `Confirmed ${okCount}. ${failures.length} failed:\n${failures.join('\n')}`
      );
      return;
    }

    navigate('/invoices', { replace: true });
  }

  const fileCount = sessionOrder.length;

  if (!fileCount && seeding) {
    return (
      <main className="mes-shell page-shell invoice-quick-board-shell">
        <div className="invoice-quick-board">
          <SkeletonQuickBoard rows={6} statusLabel="Loading Quick board…" />
        </div>
      </main>
    );
  }

  if (!fileCount && !batchIdParam && !seeding) {
    return (
      <main className="mes-shell page-shell invoice-quick-board-shell">
        <div className="invoice-quick-board">
          <PageHeader
            title="Quick board"
            subtitle="Upload two or more invoices, or open Needs review from Inbox."
            actions={
              <button
                type="button"
                className="mes-btn mes-btn-ghost"
                onClick={() => navigate('/invoices')}
              >
                <ArrowLeft size={15} />
                Back to invoices
              </button>
            }
          />
          {globalError ? (
            <AlertBanner tone="danger">
              <pre className="invoice-bulk-review-error-pre">{globalError}</pre>
            </AlertBanner>
          ) : (
            <AlertBanner tone="info">No drafts to review right now.</AlertBanner>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="mes-shell page-shell invoice-quick-board-shell">
    <div className="invoice-quick-board">
      <header className="invoice-quick-board-hero">
        <div>
          <p className="invoice-quick-board-eyebrow">Inbox triage</p>
          <h1 className="invoice-quick-board-title">Quick board</h1>
          <p className="invoice-quick-board-sub">
            {fileCount} invoice{fileCount === 1 ? '' : 's'} · confirm clean rows here · click a
            row to edit in the full invoice window
          </p>
        </div>
        <div className="invoice-quick-board-hero-actions">
          <button
            type="button"
            className="mes-btn mes-btn-ghost"
            onClick={() => navigate('/invoices')}
            disabled={confirming}
          >
            <ArrowLeft size={15} />
            Inbox
          </button>
          <button
            type="button"
            className="mes-btn mes-btn-primary"
            onClick={handleConfirmAll}
            disabled={confirming || readyCount === 0}
          >
            {confirming ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
            Confirm all ready ({readyCount})
          </button>
        </div>
      </header>

      <div className="invoice-quick-board-meta">
        <span className="invoice-status-pill">
          {seeding
            ? 'Loading'
            : processingCount
              ? `${processingCount} processing`
              : 'Ready to confirm'}
        </span>
        <span className="muted">
          {readyCount} ready to confirm
          {reviewNeededCount ? ` · ${reviewNeededCount} need review` : ''}
          {confirmedCount ? ` · ${confirmedCount} confirmed` : ''}
        </span>
      </div>

      {globalError ? (
        <AlertBanner tone="danger">
          <pre className="invoice-bulk-review-error-pre">{globalError}</pre>
        </AlertBanner>
      ) : null}

      <div className="invoice-quick-board-list" role="list">
        {orderedRows.map(({ key, job, row }) => {
          const clickable =
            Boolean(row.invoiceId) &&
            row.status !== 'confirmed' &&
            row.status !== 'confirming' &&
            row.status !== 'waiting' &&
            row.status !== 'processing';
          const busy =
            row.status === 'processing' ||
            row.status === 'waiting' ||
            row.status === 'hydrating';
          const confidencePct = confidenceToPercent(
            row.confidence ?? job?.result?.ocr_confidence_level
          );
          const hasErrors = rowHasErrors(row);
          const isDuplicate = rowIsDuplicate(row);
          const needsAttention = rowNeedsAttention(row);
          const canConfirm =
            row.status === 'ready' &&
            Boolean(row.review) &&
            !hasErrors &&
            !needsAttention;

          return (
            <article
              key={key}
              role="listitem"
              className={[
                'invoice-quick-row',
                row.status === 'confirmed' ? 'is-confirmed' : '',
                hasErrors ? 'is-error' : '',
                row.status === 'ready' ? 'is-ready' : '',
                row.justReady ? 'is-just-ready' : '',
                busy ? 'is-busy' : '',
                needsAttention ? 'needs-attention' : '',
                clickable ? 'is-clickable' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              tabIndex={clickable ? 0 : undefined}
              onClick={() => {
                if (clickable) {
                  openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
                }
              }}
              onKeyDown={(event) => {
                if (!clickable) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
                }
              }}
            >
              <div className="invoice-quick-row-source">
                <span className="invoice-source-chip">
                  {row.source === 'folder' ? 'Folder' : 'Upload'}
                </span>
              </div>

              <div className="invoice-quick-row-series" title={row.registerSerial || ''}>
                <span className="invoice-quick-row-label">Series</span>
                <span className="invoice-quick-row-value is-emphasis is-series">
                  {busy && !row.registerSerial ? '…' : row.registerSerial || '—'}
                </span>
              </div>

              <div className="invoice-quick-row-supplier" title={row.supplierName || ''}>
                <span className="invoice-quick-row-label">Supplier</span>
                <span className="invoice-quick-row-value is-emphasis">
                  {busy && !row.supplierName
                    ? '…'
                    : row.supplierName || (needsAttention ? 'Missing' : '—')}
                </span>
                {row.needsCreate ? (
                  <span className="invoice-quick-row-flag">New</span>
                ) : null}
              </div>

              <div className="invoice-quick-row-number" title={row.invoiceNumber || ''}>
                <span className="invoice-quick-row-label">Invoice #</span>
                <span className="invoice-quick-row-value is-emphasis">
                  {busy && !row.invoiceNumber ? '…' : row.invoiceNumber || '—'}
                </span>
              </div>

              <div className="invoice-quick-row-total">
                <span className="invoice-quick-row-label">Total</span>
                <span className="invoice-quick-row-value is-total">
                  {busy && !row.totalAmount
                    ? '…'
                    : row.totalAmount !== '' && row.totalAmount != null
                      ? `₹${formatMoneyInr(row.totalAmount)}`
                      : '—'}
                </span>
              </div>

              <div className="invoice-quick-row-tax">
                <span className="invoice-quick-row-label">Tax</span>
                <span className="invoice-quick-row-value is-tax">
                  {busy && !row.taxAmount
                    ? '…'
                    : row.taxAmount !== '' && row.taxAmount != null
                      ? `₹${formatMoneyInr(row.taxAmount)}`
                      : '—'}
                </span>
              </div>

              <div className="invoice-quick-row-confidence">
                <span className="invoice-quick-row-label">OCR</span>
                <span
                  className={[
                    'invoice-quick-confidence',
                    confidencePct == null
                      ? ''
                      : confidencePct >= 80
                        ? 'is-high'
                        : confidencePct >= 55
                          ? 'is-mid'
                          : 'is-low',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {busy && confidencePct == null
                    ? '…'
                    : confidencePct == null
                      ? '—'
                      : `${confidencePct}%`}
                </span>
              </div>

              <div className="invoice-quick-row-status">
                {busy ? (
                  <div className="invoice-quick-row-progress">
                    <ProgressBar value={row.pct ?? 10} max={100} showLabel={false} />
                  </div>
                ) : null}
                <span
                  className={`invoice-status-pill${isDuplicate ? ' is-duplicate' : ''}`}
                  title={
                    isDuplicate
                      ? 'This supplier invoice number is already saved — review it or delete this draft'
                      : undefined
                  }
                >
                  {row.status === 'confirmed'
                    ? 'Confirmed'
                    : row.status === 'confirming'
                      ? 'Saving'
                      : isDuplicate
                        ? 'Already exists'
                        : row.status === 'ready'
                        ? 'Needs review'
                        : row.status === 'error' || hasErrors
                          ? 'Error'
                          : busy ||
                              row.status === 'processing' ||
                              row.status === 'waiting' ||
                              row.status === 'hydrating'
                            ? 'Processing'
                            : 'Needs review'}
                </span>
                {!isDuplicate && row.error ? (
                  <span className="invoice-quick-row-error" title={row.error}>
                    {row.error}
                  </span>
                ) : null}
              </div>

              <div className="invoice-quick-row-actions">
                {isDuplicate && row.invoiceId && row.status !== 'confirming' ? (
                  <>
                    <button
                      type="button"
                      className="mes-btn invoice-quick-action-btn invoice-quick-review-btn is-compact"
                      disabled={confirming}
                      onClick={(event) => {
                        event.stopPropagation();
                        openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
                      }}
                    >
                      Review
                    </button>
                    <button
                      type="button"
                      className="mes-btn invoice-quick-action-btn invoice-quick-delete-btn"
                      disabled={confirming}
                      onClick={(event) => handleDeleteDuplicate({ key, job, row }, event)}
                      aria-label="Delete duplicate draft"
                      title="Delete duplicate draft"
                    >
                      <Trash2 size={15} />
                    </button>
                  </>
                ) : canConfirm ? (
                  <button
                    type="button"
                    className="mes-btn mes-btn-primary invoice-quick-action-btn"
                    disabled={confirming}
                    onClick={(event) => handleConfirmOne({ key, job, row }, event)}
                  >
                    Confirm
                  </button>
                ) : clickable && (hasErrors || needsAttention || row.status === 'error' || row.error) ? (
                  <button
                    type="button"
                    className="mes-btn invoice-quick-action-btn invoice-quick-review-btn"
                    disabled={confirming}
                    onClick={(event) => {
                      event.stopPropagation();
                      openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
                    }}
                  >
                    Review
                  </button>
                ) : clickable ? (
                  <span className="invoice-quick-row-open muted">Open</span>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      {confirmedCount > 0 &&
      readyCount === 0 &&
      reviewNeededCount === 0 &&
      processingCount === 0 ? (
        <div className="invoice-quick-board-done">
          <p>All set on this board.</p>
          <button
            type="button"
            className="mes-btn mes-btn-primary"
            onClick={() => navigate('/invoices', { replace: true })}
          >
            Go to Register
          </button>
        </div>
      ) : null}
    </div>
    </main>
  );
}

function invoiceStatusFromList(inv, bulkCurrentId = null) {
  const raw = inv?.status || '';
  if (raw === 'error') return 'error';
  if (raw === 'extracting' || raw === 'saving') return 'processing';
  if (
    bulkCurrentId &&
    String(inv?.id || '') === String(bulkCurrentId)
  ) {
    return 'processing';
  }
  if (inv?.review_status === 'confirmed') return 'confirmed';
  if (raw === 'needs_review' || inv?.review_status === 'needs_review') return 'ready';
  if (isInboxInvoice(inv)) return 'ready';
  return 'waiting';
}

/** OCR confidence may be 0–1 or already 0–100. */
function confidenceToPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n <= 1) return Math.round(n * 100);
  return Math.round(Math.min(n, 100));
}
