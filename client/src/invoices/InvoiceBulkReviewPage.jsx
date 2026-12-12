import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Check, ExternalLink, Loader2, X } from 'lucide-react';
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

function isReadyStatus(status) {
  return status === 'needs_review' || status === 'done';
}

function jobKey(job) {
  return String(job?.id || '');
}

function previewFromInvoice(invoice, suggested) {
  if (!invoice && !suggested) return {};
  const supplierId = invoice?.supplier_id || '';
  const supplierName =
    invoice?.suppliers?.name || suggested?.name || '';
  const needsCreate =
    !supplierId && Boolean(suggested?.name || suggested?.GSTIN);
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
  };
}

function stagePct(status) {
  return INVOICE_UPLOAD_STAGES[status]?.pct ?? 10;
}

export default function InvoiceBulkReviewPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const batchIdParam = searchParams.get('batch') || '';
  const { jobs, dismissJob, markInvoiceAdded } = useInvoiceUploadQueue();

  /** Stable row order for this session — never drops confirmed rows when queue dismisses. */
  const [sessionOrder, setSessionOrder] = useState([]);
  const [rows, setRows] = useState({});
  const hydrateRef = useRef(new Set());
  const hydratedRef = useRef(new Set());
  const [confirming, setConfirming] = useState(false);
  const [globalError, setGlobalError] = useState('');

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

  // Merge live queue jobs into a stable session list (append / update only).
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
      // Preserve prior order; append new keys at end.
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

  const jobsById = useMemo(() => {
    const map = new Map();
    queueBatchJobs.forEach((job) => map.set(job.id, job));
    return map;
  }, [queueBatchJobs]);

  const patchRow = useCallback((key, patch) => {
    setRows((prev) => {
      const current = prev[key] || {};
      // Avoid pointless re-renders when OCR poll repeats the same status.
      const next = { ...current, ...patch };
      const keys = Object.keys(patch);
      if (
        keys.length &&
        keys.every((k) => Object.is(current[k], patch[k]))
      ) {
        return prev;
      }
      return { ...prev, [key]: next };
    });
  }, []);

  // Soft-sync live job progress into rows without wiping ready data.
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
          current.error === nextRow.error &&
          current.hydrating === nextRow.hydrating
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
        const job = jobsById.get(item.jobId);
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
            status: 'waiting',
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
        else if (ready && (current?.review || previewInvoice)) {
          status = current?.review ? 'ready' : current?.hydrating ? 'hydrating' : 'ready';
        } else if (ready) status = 'hydrating';
        else if (busy) status = 'processing';
        else status = current?.status || 'waiting';

        touch(key, {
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
            current?.needsCreate != null
              ? current.needsCreate
              : Boolean(preview.needsCreate),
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
          confirmed: Boolean(current?.confirmed),
          hydrating: Boolean(current?.hydrating),
          justReady: Boolean(current?.justReady),
          justReadyAcknowledged: Boolean(current?.justReadyAcknowledged),
        });
      });

      return changed ? nextMap : prev;
    });
  }, [sessionOrder, jobsById]);

  const hydrateRow = useCallback(async (item, job) => {
    const key = item.key;
    const invoiceId = job?.invoiceId || item.invoiceId;
    if (!invoiceId) return;
    if (hydrateRef.current.has(key) || hydratedRef.current.has(key)) return;
    hydrateRef.current.add(key);

    // Soft flag only — do not clear supplier / amount / invoice #.
    patchRow(key, { hydrating: true });

    try {
      const { data } = await api.get(`/invoices/${invoiceId}/review`);
      const inv = data.invoice || {};
      const suggested = data.suggested_supplier || null;
      const preview = previewFromInvoice(inv, suggested);

      hydratedRef.current.add(key);
      setRows((prev) => {
        const current = prev[key] || {};
        if (current.confirmed || current.status === 'confirmed') {
          return prev;
        }
        // Prefer values the user already typed over fresh OCR.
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
            justReady: true,
            justReadyAcknowledged: false,
            error: '',
            pct: 100,
          },
        };
      });

      // Brief highlight, then settle.
      window.setTimeout(() => {
        setRows((prev) => {
          const current = prev[key];
          if (!current?.justReady) return prev;
          return {
            ...prev,
            [key]: {
              ...current,
              justReady: false,
              justReadyAcknowledged: true,
            },
          };
        });
      }, 900);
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
  }, [patchRow]);

  // Hydrate ready jobs in the background once OCR finishes.
  useEffect(() => {
    sessionOrder.forEach((item) => {
      const job = jobsById.get(item.jobId);
      if (!job?.invoiceId) return;
      if (!isReadyStatus(job.status)) return;
      if (hydratedRef.current.has(item.key)) return;
      hydrateRow(item, job);
    });
  }, [sessionOrder, jobsById, hydrateRow]);

  const orderedRows = useMemo(() => {
    return sessionOrder.map((item) => {
      const job = jobsById.get(item.jobId) || null;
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

  const readyCount = orderedRows.filter((r) => r.row.status === 'ready').length;
  const confirmedCount = orderedRows.filter(
    (r) => r.row.status === 'confirmed' || r.row.confirmed
  ).length;
  const processingCount = orderedRows.filter((r) =>
    ['processing', 'waiting', 'hydrating'].includes(r.row.status)
  ).length;
  const failedCount = orderedRows.filter((r) => r.row.status === 'error').length;
  const allSettled =
    sessionOrder.length >= 2 &&
    orderedRows.every(
      (r) =>
        r.row.status === 'ready' ||
        r.row.status === 'confirmed' ||
        r.row.status === 'error' ||
        r.row.confirmed
    );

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
          error:
            err.response?.data?.error ||
            err.message ||
            'Could not create supplier',
        };
      }
    }

    if (!supplierId) {
      return {
        ok: false,
        error: 'Select or create a supplier before confirming',
      };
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
          error:
            dup.data.error ||
            'Invoice number already exists for this supplier',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error:
          err.response?.data?.error ||
          'Unable to verify invoice number uniqueness',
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
      const message =
        err.response?.data?.error || err.message || 'Confirm failed';
      if (!skipAlerts) {
        await appAlert({
          title: 'Could not confirm',
          message,
          tone: 'danger',
        });
      }
      patchRow(key, { error: message });
      return { ok: false, error: message };
    }
  }

  async function handleConfirmOne(entry) {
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

    const needingCreate = eligible.filter(
      (e) => !e.row.supplierId && e.row.createSupplier
    );
    if (needingCreate.length) {
      const names = needingCreate
        .map((e) => e.row.supplierName || e.row.suggested?.name || 'Supplier')
        .slice(0, 5)
        .join(', ');
      const ok = await appConfirm({
        title: 'Create missing suppliers?',
        tone: 'warning',
        message:
          `${needingCreate.length} invoice(s) need a new supplier ledger entry ` +
          `(${names}${needingCreate.length > 5 ? '…' : ''}).\n\n` +
          'Create them with the scanned name and GSTIN, then confirm all?',
        confirmLabel: 'Create & confirm',
        cancelLabel: 'Cancel',
      });
      if (!ok) return;
    }

    const missingSupplier = eligible.filter(
      (e) => !e.row.supplierId && !e.row.createSupplier
    );
    if (missingSupplier.length) {
      await appAlert({
        title: 'Supplier required',
        message:
          `${missingSupplier.length} row(s) have no supplier. ` +
          'Open full review for those, or enable “Create supplier”.',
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

  async function handleDone() {
    const pending = orderedRows.filter((e) => e.row.status === 'ready');
    if (pending.length) {
      const ok = await appConfirm({
        title: 'Leave without confirming?',
        tone: 'warning',
        message:
          `${pending.length} invoice(s) are still unconfirmed and will stay in Needs review. ` +
          'Continue to the purchase invoices list?',
        confirmLabel: 'Go to invoices',
        cancelLabel: 'Stay',
      });
      if (!ok) return;
    }
    navigate('/invoices');
  }

  const fileCount = Math.max(sessionOrder.length, queueBatchJobs.length);

  if (!fileCount && !batchIdParam) {
    return (
      <div className="form-page form-page-wide invoice-bulk-review">
        <PageHeader
          title="Bulk invoice review"
          subtitle="Upload 2 or more invoices to use the fast review window."
        />
        <AlertBanner tone="info">
          No bulk upload batch found.{' '}
          <button type="button" className="link-button" onClick={() => navigate('/invoices')}>
            Back to purchase invoices
          </button>
        </AlertBanner>
      </div>
    );
  }

  return (
    <div className="form-page form-page-wide invoice-bulk-review">
      <PageHeader
        title="Bulk invoice review"
        subtitle={
          activeBatchId
            ? `${fileCount} files · confirm supplier, amount, and invoice number`
            : 'Confirm supplier, amount, and invoice number'
        }
        actions={
          <div className="invoice-bulk-review-actions">
            <button
              type="button"
              className="mes-btn mes-btn-ghost"
              onClick={handleDone}
              disabled={confirming}
            >
              <X size={15} />
              Close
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
        }
      />

      <div className="invoice-bulk-review-summary">
        <StatusBadge status={processingCount ? 'info' : failedCount ? 'danger' : 'success'}>
          {processingCount
            ? `${processingCount} processing`
            : allSettled
              ? 'OCR complete'
              : 'Working…'}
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

      <div className="invoice-bulk-review-table-wrap">
        <table className="invoice-bulk-review-table">
          <thead>
            <tr>
              <th>File</th>
              <th>Supplier</th>
              <th>Invoice #</th>
              <th>Total</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {orderedRows.map(({ key, job, row }) => {
              const editable =
                row.status === 'ready' || row.status === 'confirming';
              const showFields =
                editable ||
                row.status === 'hydrating' ||
                Boolean(row.supplierName || row.invoiceNumber || row.totalAmount);
              const busy =
                row.status === 'processing' ||
                row.status === 'waiting' ||
                row.status === 'hydrating';

              return (
                <tr
                  key={key}
                  className={[
                    row.status === 'confirmed' ? 'is-confirmed' : '',
                    row.status === 'error' ? 'is-error' : '',
                    row.status === 'ready' ? 'is-ready' : '',
                    row.justReady ? 'is-just-ready' : '',
                    busy ? 'is-busy' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <td className="invoice-bulk-file">
                    <strong>{row.fileName}</strong>
                    {busy ? (
                      <div className="invoice-bulk-row-progress">
                        <ProgressBar
                          value={row.pct ?? 10}
                          max={100}
                          showLabel={false}
                        />
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {showFields ? (
                      <div className="invoice-bulk-supplier">
                        <input
                          className="invoice-bulk-input"
                          value={row.supplierName || ''}
                          readOnly
                          placeholder={busy ? 'Reading supplier…' : ''}
                          title={row.supplierName || ''}
                        />
                        {row.needsCreate && editable ? (
                          <label className="invoice-bulk-create">
                            <input
                              type="checkbox"
                              checked={Boolean(row.createSupplier)}
                              disabled={row.status === 'confirming'}
                              onChange={(e) =>
                                patchRow(key, { createSupplier: e.target.checked })
                              }
                            />
                            Create supplier
                            {row.suggested?.GSTIN
                              ? ` · ${row.suggested.GSTIN}`
                              : ''}
                          </label>
                        ) : null}
                        {editable && !row.supplierId && !row.needsCreate ? (
                          <span className="invoice-field-hint is-error">
                            No supplier on scan — open full review
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <span className="muted invoice-bulk-placeholder">
                        {busy ? 'Extracting…' : '—'}
                      </span>
                    )}
                  </td>
                  <td>
                    {showFields ? (
                      <input
                        className="invoice-bulk-input invoice-bulk-input--narrow"
                        value={row.invoiceNumber || ''}
                        disabled={!editable || row.status === 'confirming'}
                        placeholder={busy ? '…' : ''}
                        onChange={(e) =>
                          patchRow(key, { invoiceNumber: e.target.value })
                        }
                      />
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    {showFields ? (
                      <div className="invoice-bulk-amount">
                        <span className="muted">₹</span>
                        <input
                          className="invoice-bulk-input invoice-bulk-input--amount"
                          value={row.totalAmount ?? ''}
                          disabled={!editable || row.status === 'confirming'}
                          placeholder={busy ? '…' : ''}
                          onChange={(e) =>
                            patchRow(key, { totalAmount: e.target.value })
                          }
                        />
                      </div>
                    ) : row.totalAmount ? (
                      <span>₹{formatMoneyInr(row.totalAmount)}</span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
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
                      <StatusBadge status="info">
                        {job?.label || 'OCR…'}
                      </StatusBadge>
                    )}
                    {row.error ? (
                      <p className="invoice-bulk-row-error">{row.error}</p>
                    ) : null}
                  </td>
                  <td className="invoice-bulk-row-actions">
                    {row.status === 'ready' ? (
                      <>
                        <button
                          type="button"
                          className="mes-btn mes-btn-primary mes-btn-sm"
                          disabled={confirming}
                          onClick={() => handleConfirmOne({ key, job, row })}
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          className="mes-btn mes-btn-ghost mes-btn-sm"
                          title="Open full editor"
                          onClick={() =>
                            navigate(`/invoices/${row.invoiceId}/review`)
                          }
                        >
                          <ExternalLink size={14} />
                        </button>
                      </>
                    ) : row.invoiceId && row.status !== 'confirmed' ? (
                      <button
                        type="button"
                        className="mes-btn mes-btn-ghost mes-btn-sm"
                        onClick={() =>
                          navigate(`/invoices/${row.invoiceId}/review`)
                        }
                      >
                        <ExternalLink size={14} />
                        Full
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {allSettled && readyCount === 0 && confirmedCount > 0 ? (
        <div className="form-page-actions">
          <button
            type="button"
            className="mes-btn mes-btn-primary"
            onClick={() => navigate('/invoices', { replace: true })}
          >
            Go to purchase invoices
          </button>
        </div>
      ) : null}
    </div>
  );
}
