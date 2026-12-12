import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, Loader2 } from 'lucide-react';
import api from '../api/client';
import { AlertBanner, PageHeader, ProgressBar, StatusBadge } from '../components/mes';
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
import { isInboxInvoice } from './invoiceWorkspace';

function isReadyStatus(status) {
  return status === 'needs_review' || status === 'done';
}

function jobKey(job) {
  return String(job?.id || '');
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
    totalAmount:
      invoice?.total_amount == null || invoice?.total_amount === ''
        ? ''
        : String(invoice.total_amount),
    confirmed: invoice?.review_status === 'confirmed',
    source: invoice?.import_source === 'folder' ? 'folder' : 'upload',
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
  } = useInvoiceUploadQueue();

  const [sessionOrder, setSessionOrder] = useState([]);
  const [rows, setRows] = useState({});
  const hydrateRef = useRef(new Set());
  const hydratedRef = useRef(new Set());
  const inboxSeededRef = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [globalError, setGlobalError] = useState('');
  const [seeding, setSeeding] = useState(false);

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

  // When opened from Inbox without a live batch, load inbox drafts once.
  useEffect(() => {
    if (queueBatchJobs.length) return;
    if (inboxSeededRef.current) return;
    inboxSeededRef.current = true;
    let cancelled = false;

    (async () => {
      setSeeding(true);
      try {
        const { data } = await api.get('/invoices/list');
        if (cancelled) return;
        const drafts = (Array.isArray(data) ? data : []).filter(isInboxInvoice);
        const focused = focusId
          ? drafts.filter((d) => String(d.id) === String(focusId)).concat(
              drafts.filter((d) => String(d.id) !== String(focusId))
            )
          : drafts;

        const order = focused.map((inv) => ({
          key: `inv-${inv.id}`,
          jobId: null,
          batchId: null,
          fileName: inv.import_filename || inv.invoice_number || 'Invoice',
          invoiceId: inv.id,
          seedStatus: invoiceStatusFromList(inv),
        }));
        setSessionOrder(order);

        const nextRows = {};
        focused.forEach((inv) => {
          const key = `inv-${inv.id}`;
          const preview = previewFromInvoice(inv, null);
          const status = invoiceStatusFromList(inv);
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
          };
        });
        setRows(nextRows);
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
  }, [queueBatchJobs.length, focusId]);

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

  const hydrateRow = useCallback(
    async (item, job) => {
      const key = item.key;
      const invoiceId = job?.invoiceId || item.invoiceId;
      if (!invoiceId) return;
      if (hydrateRef.current.has(key) || hydratedRef.current.has(key)) return;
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

          return {
            ...prev,
            [key]: {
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
              status: preview.confirmed ? 'confirmed' : 'ready',
              hydrating: false,
              justReady: !preview.confirmed,
              error: '',
              pct: 100,
            },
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
          current.error === nextRow.error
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
          if (current) return;
          touch(key, {
            jobId: item.jobId,
            invoiceId: item.invoiceId,
            fileName: item.fileName,
            status: item.invoiceId ? 'hydrating' : 'waiting',
            pct: 5,
            error: '',
          });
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
              : Boolean(preview.createSupplier),
          invoiceNumber:
            current?.invoiceNumber != null && current.invoiceNumber !== ''
              ? current.invoiceNumber
              : preview.invoiceNumber || '',
          totalAmount:
            current?.totalAmount != null && current.totalAmount !== ''
              ? current.totalAmount
              : preview.totalAmount || '',
          review: current?.review || null,
          source: current?.source || preview.source || 'upload',
          confirmed: Boolean(current?.confirmed),
          hydrating: Boolean(current?.hydrating),
          justReady: Boolean(current?.justReady),
        });
      });

      return changed ? nextMap : prev;
    });
  }, [sessionOrder, jobsById]);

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
            hydrating: false,
            error: '',
          });
          if (entry.jobId) dismissJob(entry.jobId);
          return;
        }
        await hydrateRow(entry, entry.jobId ? jobsById.get(entry.jobId) : null);
      } catch {
        await hydrateRow(entry, entry.jobId ? jobsById.get(entry.jobId) : null);
      }
    })();

    navigate(`${location.pathname}${location.search}`, { replace: true, state: {} });
  }, [
    location.state,
    location.pathname,
    location.search,
    sessionOrder,
    jobsById,
    hydrateRow,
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

  const readyCount = orderedRows.filter((r) => r.row.status === 'ready' && r.row.review).length;
  const confirmedCount = orderedRows.filter(
    (r) => r.row.status === 'confirmed' || r.row.confirmed
  ).length;
  const processingCount = orderedRows.filter((r) =>
    ['processing', 'waiting', 'hydrating'].includes(r.row.status)
  ).length;
  const failedCount = orderedRows.filter((r) => r.row.status === 'error').length;

  function openFullEditor(entry) {
    const invoiceId = entry.row.invoiceId || entry.item.invoiceId;
    if (!invoiceId) return;
    const returnQs = encodeURIComponent(returnPath);
    navigate(`/invoices/${invoiceId}/review?return=${returnQs}`);
  }

  async function confirmOne(entry, { skipAlerts = false } = {}) {
    const { key, row } = entry;
    if (!row?.invoiceId || row.status !== 'ready' || !row.review) {
      return { ok: false, error: row?.hydrating ? 'Still loading details…' : 'Not ready' };
    }
    if (!String(row.invoiceNumber || '').trim()) {
      return { ok: false, error: 'Invoice number is required' };
    }

    let supplierId = row.supplierId;
    if (!supplierId && row.createSupplier && (row.suggested?.name || row.suggested?.GSTIN)) {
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
      const dup = await api.get('/invoices/check-duplicate', {
        params: {
          supplier_id: supplierId,
          invoice_number: String(row.invoiceNumber).trim(),
          exclude_id: row.invoiceId,
        },
      });
      if (dup.data?.duplicate) {
        return {
          ok: false,
          error: dup.data.error || 'Invoice number already exists for this supplier',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: err.response?.data?.error || 'Unable to verify invoice number uniqueness',
      };
    }

    try {
      const payload = buildConfirmPayloadFromReview(row.review, {
        supplier_id: supplierId,
        invoice_number: row.invoiceNumber,
        total_amount: row.totalAmount,
        create_supplier: false,
        suggested_supplier: row.suggested,
      });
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
      if (!skipAlerts) {
        await appAlert({ title: 'Could not confirm', message, tone: 'danger' });
      }
      patchRow(key, { error: message });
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

  async function handleConfirmAll() {
    const eligible = orderedRows.filter((e) => e.row.status === 'ready' && e.row.review);
    if (!eligible.length) {
      await appAlert({
        title: 'Nothing to confirm',
        message: processingCount
          ? 'Wait for OCR to finish on remaining files.'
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

    for (const entry of eligible) {
      patchRow(entry.key, { status: 'confirming', error: '' });
      const result = await confirmOne(entry, { skipAlerts: true });
      if (result.ok) okCount += 1;
      else {
        failures.push(`${entry.row.fileName}: ${result.error}`);
        patchRow(entry.key, { status: 'ready', error: result.error || '' });
      }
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

  if (!fileCount && !batchIdParam && !seeding) {
    return (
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
        <AlertBanner tone="info">
          No drafts to review right now.
        </AlertBanner>
      </div>
    );
  }

  return (
    <div className="invoice-quick-board">
      <header className="invoice-quick-board-hero">
        <div>
          <p className="invoice-quick-board-eyebrow">Inbox triage</p>
          <h1 className="invoice-quick-board-title">Quick board</h1>
          <p className="invoice-quick-board-sub">
            {fileCount} invoice{fileCount === 1 ? '' : 's'} · confirm clean rows here, or open
            any row to fix details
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
        <StatusBadge status={processingCount ? 'info' : failedCount ? 'danger' : 'success'}>
          {seeding
            ? 'Loading…'
            : processingCount
              ? `${processingCount} processing`
              : 'Ready to confirm'}
        </StatusBadge>
        <span className="muted">
          {readyCount} ready · {confirmedCount} confirmed
          {failedCount ? ` · ${failedCount} failed` : ''}
        </span>
      </div>

      {globalError ? (
        <AlertBanner tone="danger">
          <pre className="invoice-bulk-review-error-pre">{globalError}</pre>
        </AlertBanner>
      ) : null}

      <div className="invoice-quick-board-list">
        {orderedRows.map(({ key, job, row }) => {
          const editable = row.status === 'ready' || row.status === 'confirming';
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

          return (
            <article
              key={key}
              className={[
                'invoice-quick-card',
                row.status === 'confirmed' ? 'is-confirmed' : '',
                row.status === 'error' ? 'is-error' : '',
                row.status === 'ready' ? 'is-ready' : '',
                row.justReady ? 'is-just-ready' : '',
                busy ? 'is-busy' : '',
                clickable ? 'is-clickable' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              role={clickable ? 'button' : undefined}
              tabIndex={clickable ? 0 : undefined}
              onClick={() => {
                if (clickable) openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
              }}
              onKeyDown={(event) => {
                if (!clickable) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openFullEditor({ key, job, row, item: { invoiceId: row.invoiceId } });
                }
              }}
            >
              <div className="invoice-quick-card-main">
                <div className="invoice-quick-card-file">
                  <span className="invoice-source-chip">
                    {row.source === 'folder' ? 'Folder' : 'Upload'}
                  </span>
                  <strong>{row.fileName}</strong>
                  {busy ? (
                    <div className="invoice-bulk-row-progress">
                      <ProgressBar value={row.pct ?? 10} max={100} showLabel={false} />
                    </div>
                  ) : null}
                  {clickable ? (
                    <span className="invoice-quick-card-hint muted">
                      Click to open editor
                    </span>
                  ) : null}
                </div>

                <div className="invoice-quick-card-fields">
                  <label>
                    <span>Supplier</span>
                    <input
                      className="invoice-bulk-input"
                      value={row.supplierName || ''}
                      readOnly
                      placeholder={busy ? 'Reading…' : '—'}
                      onClick={(e) => e.stopPropagation()}
                    />
                    {row.needsCreate && editable ? (
                      <label
                        className="invoice-bulk-create"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={Boolean(row.createSupplier)}
                          disabled={row.status === 'confirming'}
                          onChange={(e) =>
                            patchRow(key, { createSupplier: e.target.checked })
                          }
                        />
                        Create supplier
                        {row.suggested?.GSTIN ? ` · ${row.suggested.GSTIN}` : ''}
                      </label>
                    ) : null}
                  </label>

                  <label>
                    <span>Invoice #</span>
                    <input
                      className="invoice-bulk-input"
                      value={row.invoiceNumber || ''}
                      disabled={!editable || row.status === 'confirming'}
                      placeholder={busy ? '…' : ''}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => patchRow(key, { invoiceNumber: e.target.value })}
                    />
                  </label>

                  <label>
                    <span>Total</span>
                    <div className="invoice-bulk-amount" onClick={(e) => e.stopPropagation()}>
                      <span className="muted">₹</span>
                      <input
                        className="invoice-bulk-input invoice-bulk-input--amount"
                        value={row.totalAmount ?? ''}
                        disabled={!editable || row.status === 'confirming'}
                        placeholder={busy ? '…' : ''}
                        onChange={(e) => patchRow(key, { totalAmount: e.target.value })}
                      />
                    </div>
                  </label>
                </div>
              </div>

              <div className="invoice-quick-card-side">
                {row.status === 'confirmed' ? (
                  <StatusBadge status="success">Confirmed</StatusBadge>
                ) : row.status === 'confirming' ? (
                  <StatusBadge status="info">Saving…</StatusBadge>
                ) : row.status === 'ready' ? (
                  <StatusBadge status="warning">Ready</StatusBadge>
                ) : row.status === 'hydrating' ? (
                  <StatusBadge status="info">Finishing…</StatusBadge>
                ) : row.status === 'error' ? (
                  <StatusBadge status="danger">Error</StatusBadge>
                ) : (
                  <StatusBadge status="info">{job?.label || 'OCR…'}</StatusBadge>
                )}
                {row.error ? <p className="invoice-bulk-row-error">{row.error}</p> : null}
                {row.status === 'ready' ? (
                  <button
                    type="button"
                    className="mes-btn mes-btn-primary mes-btn-sm"
                    disabled={confirming}
                    onClick={(event) => handleConfirmOne({ key, job, row }, event)}
                  >
                    Confirm
                  </button>
                ) : null}
                {row.totalAmount && row.status === 'confirmed' ? (
                  <span className="muted">₹{formatMoneyInr(row.totalAmount)}</span>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      {confirmedCount > 0 && readyCount === 0 && processingCount === 0 ? (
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
  );
}

function invoiceStatusFromList(inv) {
  const raw = inv?.status || '';
  if (raw === 'error') return 'error';
  if (raw === 'extracting' || raw === 'saving') return 'processing';
  if (inv?.review_status === 'confirmed') return 'confirmed';
  if (raw === 'needs_review' || inv?.review_status === 'needs_review') return 'ready';
  if (isInboxInvoice(inv)) return 'ready';
  return 'waiting';
}
