import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FileText, RotateCcw, X } from 'lucide-react';
import api from '../api/client';
import { ProgressBar } from '../components/mes';
import {
  INVOICE_UPLOAD_STAGES,
  isInvoiceUploadBusy,
  useInvoiceUploadQueue,
} from './InvoiceUploadQueueContext';

function isOnJobEditPath(pathname, search, job) {
  if (!job?.invoiceId) return false;
  if (!pathname.startsWith(`/invoices/${job.invoiceId}/review`)) return false;
  if (job.source === 'girn') {
    const params = new URLSearchParams(search);
    return params.get('context') === 'girn';
  }
  return true;
}

function JobStatusCard({ job, variant = 'floating', queueIndex, queueTotal, onOpen, onDismiss }) {
  const stage = INVOICE_UPLOAD_STAGES[job.status] || INVOICE_UPLOAD_STAGES.extracting;
  const busy = isInvoiceUploadBusy(job.status);
  const failed = job.status === 'error';
  const ready = job.status === 'needs_review' || job.status === 'done';
  const clickable = Boolean(onOpen && (job.editPath || ready || failed));
  const positionLabel =
    job.status === 'queued' && queueTotal > 1 && queueIndex != null
      ? `Queued · #${queueIndex} of ${queueTotal}`
      : job.label || stage.label;

  return (
    <div
      className={`invoice-upload-status invoice-upload-status--${variant}${failed ? ' is-error' : ''}${ready ? ' is-ready' : ''}${clickable ? ' is-clickable' : ''}`}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={() => {
        if (clickable) onOpen?.(job);
      }}
      onKeyDown={(event) => {
        if (clickable && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onOpen?.(job);
        }
      }}
    >
      <div className="invoice-upload-status-top">
        <div className="invoice-upload-status-title">
          <FileText size={16} />
          <div>
            <strong>{job.fileName}</strong>
            <span className="muted">{positionLabel}</span>
          </div>
        </div>
        {onDismiss ? (
          <button
            type="button"
            className="invoice-upload-status-dismiss"
            aria-label="Dismiss"
            onClick={(event) => {
              event.stopPropagation();
              onDismiss(job.id);
            }}
          >
            <X size={14} />
          </button>
        ) : null}
      </div>

      <ProgressBar value={job.pct ?? stage.pct} max={100} showLabel={false} />

      {failed && job.error ? <p className="invoice-upload-status-error">{job.error}</p> : null}
      {clickable && variant === 'floating' ? (
        <p className="invoice-upload-status-hint">
          {busy
            ? 'Click to return to edit window'
            : job.status === 'needs_review'
              ? 'Click to open review'
              : 'Click to open'}
        </p>
      ) : null}
      {busy && variant === 'inline' ? (
        <p className="invoice-upload-status-hint muted">
          You can leave this page — processing continues in the background.
        </p>
      ) : null}
    </div>
  );
}

function BulkOcrRerunCard({ progress, restarting, onRestart }) {
  if (!progress) return null;
  const total = Number(progress.total) || 0;
  const done = Number(progress.done) || 0;
  const failed = Number(progress.failed) || 0;
  const remaining = Number(progress.remaining) || 0;
  const processed = done + failed;
  const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
  const show =
    progress.running ||
    (total > 0 && remaining > 0) ||
    (progress.finishedAt && processed > 0 && Date.now() - Date.parse(progress.finishedAt) < 120000);
  if (!show) return null;

  return (
    <div className={`invoice-upload-status${progress.running ? '' : ' is-ready'}`}>
      <div className="invoice-upload-status-top">
        <div className="invoice-upload-status-title">
          <RotateCcw size={16} />
          <div>
            <strong>Bulk OCR re-run</strong>
            <span className="muted">
              {progress.running
                ? `${remaining} left · ${done} done${failed ? ` · ${failed} failed` : ''}`
                : remaining > 0
                  ? `Stopped · ${remaining} still waiting`
                  : `Finished · ${done} done${failed ? ` · ${failed} failed` : ''}`}
            </span>
          </div>
        </div>
      </div>
      <ProgressBar value={pct} max={100} showLabel={false} />
      {progress.running && progress.currentLabel ? (
        <p className="invoice-upload-status-hint muted">
          Processing now: {progress.currentLabel}
        </p>
      ) : null}
      {progress.lastError ? (
        <p className="invoice-upload-status-error">{progress.lastError}</p>
      ) : null}
      <div className="invoice-upload-queue-summary-actions" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="mes-btn mes-btn-primary mes-btn-sm"
          disabled={restarting}
          onClick={onRestart}
        >
          <RotateCcw size={14} />
          {restarting ? 'Restarting…' : progress.running ? 'Restart now' : 'Resume / restart'}
        </button>
      </div>
    </div>
  );
}

/** Inline progress for the review / edit window. */
export function InvoiceUploadInlineStatus({ invoiceId }) {
  const { getJobByInvoiceId, dismissJob } = useInvoiceUploadQueue();
  const job = getJobByInvoiceId(invoiceId);

  if (!job || (!isInvoiceUploadBusy(job.status) && job.status !== 'error')) {
    return null;
  }

  return (
    <JobStatusCard
      job={job}
      variant="inline"
      onDismiss={job.status === 'error' ? dismissJob : undefined}
    />
  );
}

/** Right-edge collapsible OCR queue dock. */
export default function InvoiceUploadQueueStatus() {
  const navigate = useNavigate();
  const location = useLocation();
  const { jobs, dismissJob, queueSummary } = useInvoiceUploadQueue();
  const [expanded, setExpanded] = useState(false);
  const openedReviewRef = useRef(new Set());
  const dismissedDoneRef = useRef(new Set());
  const [bulkProgress, setBulkProgress] = useState(null);
  const [restartingBulk, setRestartingBulk] = useState(false);

  const bulkBatchParam =
    location.pathname.startsWith('/invoices/bulk-review')
      ? new URLSearchParams(location.search).get('batch')
      : '';

  const refreshBulkProgress = useCallback(async () => {
    try {
      const { data } = await api.get('/invoices/retry-ocr/needs-review/status');
      setBulkProgress(data || null);
      return data || null;
    } catch {
      // Status endpoint may be unavailable on older servers — ignore.
      return null;
    }
  }, []);

  // Poll bulk OCR status sparsely; speed up only while a run is active.
  useEffect(() => {
    let cancelled = false;
    let timer = null;
    let delay = 20000;

    const tick = async () => {
      const data = await refreshBulkProgress();
      if (cancelled) return;
      delay = data?.running ? 6000 : 20000;
      timer = setTimeout(tick, delay);
    };

    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [refreshBulkProgress]);

  const restartBulkOcr = useCallback(async () => {
    if (restartingBulk) return;
    setRestartingBulk(true);
    try {
      const { data } = await api.post('/invoices/retry-ocr/needs-review', { force: true });
      setBulkProgress(data?.progress || null);
      await refreshBulkProgress();
      setExpanded(true);
    } catch (err) {
      console.error('Bulk OCR restart failed', err);
    } finally {
      setRestartingBulk(false);
    }
  }, [restartingBulk, refreshBulkProgress]);

  // Auto-accepted purchase invoices go straight to the normal table — clear them from the dock.
  useEffect(() => {
    jobs.forEach((job) => {
      if (job.source !== 'invoices') return;
      if (job.status !== 'done') return;
      if (dismissedDoneRef.current.has(job.id)) return;
      dismissedDoneRef.current.add(job.id);
      dismissJob(job.id);
    });
  }, [jobs, dismissJob]);

  // Progress-only while Quick board is open — never auto-hijack to the full editor.
  const onQuickBoard = location.pathname.startsWith('/invoices/bulk-review');

  const visibleJobs = useMemo(
    () =>
      jobs.filter((job) => {
        if (job.source === 'invoices' && job.status === 'done') return false;
        if (isOnJobEditPath(location.pathname, location.search, job)) return false;
        if (onQuickBoard && job.batchId && (!bulkBatchParam || job.batchId === bulkBatchParam)) {
          return false;
        }
        return true;
      }),
    [jobs, location.pathname, location.search, onQuickBoard, bulkBatchParam]
  );

  const queuedOnly = useMemo(
    () => visibleJobs.filter((job) => job.status === 'queued'),
    [visibleJobs]
  );

  const bulkActive =
    Boolean(bulkProgress?.running) ||
    (Number(bulkProgress?.remaining) || 0) > 0 ||
    (Number(bulkProgress?.total) || 0) > 0;

  if (!visibleJobs.length && !bulkActive) return null;

  function openJob(job) {
    if (job.source === 'invoices' && job.status === 'done') {
      navigate('/invoices');
      dismissJob(job.id);
      return;
    }

    // Multi-file batches open the Quick board instead of the full editor.
    if (job.source === 'invoices' && job.batchId) {
      const batchSize = jobs.filter(
        (j) => j.source === 'invoices' && j.batchId === job.batchId
      ).length;
      if (batchSize >= 2) {
        navigate(`/invoices/bulk-review?batch=${encodeURIComponent(job.batchId)}`);
        return;
      }
    }

    if (job.editPath) {
      if (job.status === 'needs_review') {
        openedReviewRef.current.add(job.id);
      }
      navigate(job.editPath);
      if (job.status === 'error') {
        dismissJob(job.id);
      }
      return;
    }

    if (job.source === 'girn') {
      navigate(job.returnPath || '/girn/create');
    } else {
      navigate('/invoices');
    }
    if (job.status === 'done' || job.status === 'error') {
      dismissJob(job.id);
    }
  }

  const summaryParts = [];
  if (bulkProgress?.running) {
    summaryParts.push(
      `bulk ${Number(bulkProgress.done) + Number(bulkProgress.failed)}/${bulkProgress.total}`
    );
    if (bulkProgress.remaining) summaryParts.push(`${bulkProgress.remaining} left`);
  }
  if (queueSummary.busy) summaryParts.push(`${queueSummary.busy} processing`);
  if (queueSummary.queued) summaryParts.push(`${queueSummary.queued} waiting`);
  if (queueSummary.ready) summaryParts.push(`${queueSummary.ready} ready`);
  if (queueSummary.failed) summaryParts.push(`${queueSummary.failed} failed`);

  const hasReady = visibleJobs.some(
    (job) => job.status === 'needs_review' || job.status === 'done'
  );
  const hasError = visibleJobs.some((job) => job.status === 'error');
  const tabTone = hasError
    ? 'is-error'
    : hasReady
      ? 'is-ready'
      : bulkProgress?.running || queueSummary.busy
        ? 'is-busy'
        : 'is-busy';
  const dockCount = visibleJobs.length + (bulkActive ? 1 : 0);

  return (
    <div
      className={`invoice-upload-queue-dock${expanded ? ' is-expanded' : ' is-collapsed'}`}
      aria-live="polite"
    >
      <button
        type="button"
        className={`invoice-upload-queue-tab ${tabTone}`}
        aria-expanded={expanded}
        aria-label={expanded ? 'Collapse OCR queue' : 'Expand OCR queue'}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="invoice-upload-queue-tab-icon">
          {expanded ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
        </span>
        <span className="invoice-upload-queue-tab-label">OCR</span>
        <span className="invoice-upload-queue-tab-count">{dockCount}</span>
      </button>

      <div className="invoice-upload-queue-panel">
        <div className="invoice-upload-queue-summary">
          <div>
            <strong>OCR queue · {dockCount}</strong>
            <span className="muted">
              {summaryParts.join(' · ') || 'Working…'} · one at a time
            </span>
          </div>
          <div className="invoice-upload-queue-summary-actions">
            {(() => {
              const bulkBatch = visibleJobs.find(
                (j) =>
                  j.source === 'invoices' &&
                  j.batchId &&
                  visibleJobs.filter(
                    (x) => x.batchId === j.batchId && x.source === 'invoices'
                  ).length >= 2
              );
              if (!bulkBatch?.batchId) return null;
              return (
                <button
                  type="button"
                  className="mes-btn mes-btn-primary mes-btn-sm"
                  onClick={() =>
                    navigate(
                      `/invoices/bulk-review?batch=${encodeURIComponent(bulkBatch.batchId)}`
                    )
                  }
                >
                  Quick board
                </button>
              );
            })()}
            <button
              type="button"
              className="invoice-upload-status-dismiss"
              aria-label="Collapse queue"
              onClick={() => setExpanded(false)}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>

        <div className="invoice-upload-queue-list">
          <BulkOcrRerunCard
            progress={bulkProgress}
            restarting={restartingBulk}
            onRestart={restartBulkOcr}
          />
          {visibleJobs.map((job) => {
            const queueIndex =
              job.status === 'queued'
                ? queuedOnly.findIndex((item) => item.id === job.id) + 1
                : null;
            return (
              <JobStatusCard
                key={job.id}
                job={job}
                variant="floating"
                queueIndex={queueIndex || undefined}
                queueTotal={queuedOnly.length || undefined}
                onOpen={openJob}
                onDismiss={
                  job.status === 'done' || job.status === 'error' || job.status === 'needs_review'
                    ? dismissJob
                    : undefined
                }
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
