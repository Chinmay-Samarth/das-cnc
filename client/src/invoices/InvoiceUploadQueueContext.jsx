import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import api from '../api/client';

const InvoiceUploadQueueContext = createContext(null);

const POLL_INTERVAL_MS = 4500;
const MAX_POLLS = 100; // ~7.5 minutes — custom OCR can take 60–90s+ (cold start longer)
const RECENT_ADDED_STORAGE_KEY = 'das-cnc-recent-added-invoices';
const RECENT_ADDED_TTL_MS = 5 * 60 * 1000;

function readRecentAddedFromStorage() {
  try {
    const raw = sessionStorage.getItem(RECENT_ADDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const cutoff = Date.now() - RECENT_ADDED_TTL_MS;
    const pruned = {};
    Object.entries(parsed).forEach(([id, ts]) => {
      const n = Number(ts);
      if (id && Number.isFinite(n) && n >= cutoff) pruned[String(id)] = n;
    });
    return pruned;
  } catch {
    return {};
  }
}

function writeRecentAddedToStorage(map) {
  try {
    const entries = Object.entries(map || {});
    if (!entries.length) sessionStorage.removeItem(RECENT_ADDED_STORAGE_KEY);
    else sessionStorage.setItem(RECENT_ADDED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore private-mode storage failures */
  }
}

export const INVOICE_UPLOAD_STAGES = {
  queued: { pct: 5, label: 'Queued…' },
  uploading: { pct: 15, label: 'Uploading…' },
  extracting: { pct: 55, label: 'Extracting data…' },
  saving: { pct: 90, label: 'Saving…' },
  needs_review: { pct: 100, label: 'Ready for review' },
  done: { pct: 100, label: 'Complete' },
  error: { pct: 100, label: 'Failed' },
};

function buildEditPath({ invoiceId, source, returnPath }) {
  if (!invoiceId) return null;
  const params = new URLSearchParams();
  if (source === 'girn') {
    params.set('context', 'girn');
    params.set('return', returnPath || '/girn/create');
  }
  const qs = params.toString();
  return qs ? `/invoices/${invoiceId}/review?${qs}` : `/invoices/${invoiceId}/review`;
}

function createJobId() {
  return `inv-upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function InvoiceUploadQueueProvider({ children }) {
  const [jobs, setJobs] = useState([]);
  const [recentAddedMap, setRecentAddedMap] = useState(readRecentAddedFromStorage);
  const jobsRef = useRef(jobs);
  const processingRef = useRef(false);
  const pollTimersRef = useRef(new Map());

  const markInvoiceAdded = useCallback((invoiceId) => {
    if (!invoiceId) return;
    const key = String(invoiceId);
    const now = Date.now();
    const cutoff = now - RECENT_ADDED_TTL_MS;
    setRecentAddedMap((prev) => {
      const next = {};
      Object.entries(prev).forEach(([id, ts]) => {
        if (Number(ts) >= cutoff) next[id] = ts;
      });
      next[key] = now;
      writeRecentAddedToStorage(next);
      return next;
    });
  }, []);

  const unmarkInvoiceAdded = useCallback((invoiceId) => {
    if (!invoiceId) return;
    const key = String(invoiceId);
    setRecentAddedMap((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      writeRecentAddedToStorage(next);
      return next;
    });
  }, []);

  const clearRecentAdded = useCallback(() => {
    setRecentAddedMap({});
    writeRecentAddedToStorage({});
  }, []);

  // Expire stale "added just now" highlights automatically while the page stays open.
  useEffect(() => {
    const keys = Object.keys(recentAddedMap);
    if (!keys.length) return undefined;
    const now = Date.now();
    const nextExpiry = Math.min(
      ...keys.map((id) => Number(recentAddedMap[id]) + RECENT_ADDED_TTL_MS - now)
    );
    const delay = Math.max(1000, nextExpiry + 50);
    const timer = setTimeout(() => {
      setRecentAddedMap((prev) => {
        const cutoff = Date.now() - RECENT_ADDED_TTL_MS;
        const next = {};
        Object.entries(prev).forEach(([id, ts]) => {
          if (Number(ts) >= cutoff) next[id] = ts;
        });
        writeRecentAddedToStorage(next);
        return next;
      });
    }, delay);
    return () => clearTimeout(timer);
  }, [recentAddedMap]);

  useEffect(() => {
    jobsRef.current = jobs;
  }, [jobs]);

  useEffect(() => {
    return () => {
      pollTimersRef.current.forEach((timer) => clearTimeout(timer));
      pollTimersRef.current.clear();
    };
  }, []);

  const patchJob = useCallback((jobId, patch) => {
    setJobs((prev) => {
      const next = prev.map((job) =>
        job.id === jobId ? { ...job, ...patch, updatedAt: Date.now() } : job
      );
      jobsRef.current = next;
      return next;
    });
  }, []);

  const dismissJob = useCallback((jobId) => {
    const timer = pollTimersRef.current.get(jobId);
    if (timer) {
      clearTimeout(timer);
      pollTimersRef.current.delete(jobId);
    }
    setJobs((prev) => {
      const target = prev.find((job) => job.id === jobId);
      if (target?.previewUrl) {
        try {
          URL.revokeObjectURL(target.previewUrl);
        } catch {
          /* ignore */
        }
      }
      return prev.filter((job) => job.id !== jobId);
    });
  }, []);

  const pollUntilReady = useCallback(
    async (jobId, invoiceId) => {
      let delay = POLL_INTERVAL_MS;
      for (let i = 0; i < MAX_POLLS; i++) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, delay);
          pollTimersRef.current.set(jobId, timer);
        });
        pollTimersRef.current.delete(jobId);

        // Job may have been dismissed
        if (!jobsRef.current.some((j) => j.id === jobId)) return null;

        try {
          const { data } = await api.get(`/invoices/${invoiceId}`);
          const invoice = data.invoice;
          const nextStatus = invoice?.status ?? 'extracting';
          delay = POLL_INTERVAL_MS;

          if (nextStatus === 'extracting' || nextStatus === 'saving') {
            patchJob(jobId, {
              status: nextStatus,
              pct: INVOICE_UPLOAD_STAGES[nextStatus]?.pct ?? 55,
              label: INVOICE_UPLOAD_STAGES[nextStatus]?.label ?? 'Processing…',
            });
            continue;
          }

          const needsReview =
            data.needs_review ||
            nextStatus === 'needs_review' ||
            invoice?.review_status === 'needs_review';

          return {
            invoice: { ...invoice, needs_review: needsReview },
            needs_review: needsReview,
            ocr_confidence_level: data.ocr_confidence_level,
            warning_count: data.warning_count,
          };
        } catch (err) {
          // Rate limits / blips: back off quietly and keep waiting
          if (err.response?.status === 429 || !err.response) {
            delay = Math.min(delay * 1.6, 20000);
            continue;
          }
          throw err;
        }
      }

      throw new Error('Processing timeout. Check back shortly.');
    },
    [patchJob]
  );

  const runJob = useCallback(
    async (job) => {
      const { id: jobId, file, source, returnPath } = job;
      try {
        patchJob(jobId, {
          status: 'uploading',
          pct: INVOICE_UPLOAD_STAGES.uploading.pct,
          label: INVOICE_UPLOAD_STAGES.uploading.label,
        });

        const form = new FormData();
        form.append('invoice', file);

        const { data } = await api.post('/invoices/upload', form, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });

        const invoiceId = data.id;
        if (!invoiceId) throw new Error('No invoice id returned from upload');

        if (source === 'invoices') {
          markInvoiceAdded(invoiceId);
        }

        const editPath = buildEditPath({ invoiceId, source, returnPath });

        patchJob(jobId, {
          invoiceId,
          editPath,
          status: data.status === 'saving' ? 'saving' : 'extracting',
          pct: INVOICE_UPLOAD_STAGES.extracting.pct,
          label: INVOICE_UPLOAD_STAGES.extracting.label,
        });

        const result = await pollUntilReady(jobId, invoiceId);
        if (!result) return;

        if (result.invoice?.status === 'error') {
          throw new Error('OCR processing failed');
        }

        // GIRN uploads always require the invoice editor before register.
        const finalStatus =
          source === 'girn' || result.needs_review ? 'needs_review' : 'done';
        if (source === 'invoices') {
          markInvoiceAdded(invoiceId);
        }
        patchJob(jobId, {
          status: finalStatus,
          pct: 100,
          label: INVOICE_UPLOAD_STAGES[finalStatus].label,
          result,
          file: null,
        });
      } catch (err) {
        console.error('Invoice upload queue job failed', err);
        patchJob(jobId, {
          status: 'error',
          pct: 100,
          label: INVOICE_UPLOAD_STAGES.error.label,
          error: err.response?.data?.error || err.message || 'Upload failed',
          file: null,
        });
      }
    },
    [patchJob, pollUntilReady, markInvoiceAdded]
  );

  const processQueue = useCallback(async () => {
    if (processingRef.current) return;
    processingRef.current = true;

    try {
      // One OCR job at a time to keep server / OCR load low.
      let next = jobsRef.current.find((j) => j.status === 'queued');
      while (next) {
        await runJob(next);
        // Brief gap before starting the next extraction.
        await new Promise((resolve) => setTimeout(resolve, 400));
        next = jobsRef.current.find((j) => j.status === 'queued');
      }
    } finally {
      processingRef.current = false;
    }
  }, [runJob]);

  useEffect(() => {
    if (jobs.some((j) => j.status === 'queued')) {
      processQueue();
    }
  }, [jobs, processQueue]);

  const buildJob = useCallback(({ file, source = 'invoices', returnPath = '', batchId = null }) => {
    if (!file) return null;

    const jobId = createJobId();
    let previewUrl = null;
    try {
      previewUrl = URL.createObjectURL(file);
    } catch {
      previewUrl = null;
    }

    return {
      id: jobId,
      batchId,
      invoiceId: null,
      fileName: file.name || 'Invoice',
      file,
      previewUrl,
      source,
      returnPath: returnPath || (source === 'girn' ? '/girn/create' : '/invoices'),
      editPath: null,
      status: 'queued',
      pct: INVOICE_UPLOAD_STAGES.queued.pct,
      label: INVOICE_UPLOAD_STAGES.queued.label,
      error: '',
      result: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }, []);

  const enqueueUpload = useCallback(
    ({ file, source = 'invoices', returnPath = '', batchId = null }) => {
      const job = buildJob({ file, source, returnPath, batchId });
      if (!job) return null;
      if (source === 'invoices') {
        clearRecentAdded();
      }
      setJobs((prev) => [...prev, job]);
      return job;
    },
    [buildJob, clearRecentAdded]
  );

  const enqueueUploads = useCallback(
    ({ files, source = 'invoices', returnPath = '' }) => {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return [];

      const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const jobsToAdd = list
        .map((file) => buildJob({ file, source, returnPath, batchId }))
        .filter(Boolean);

      if (jobsToAdd.length) {
        if (source === 'invoices') {
          clearRecentAdded();
        }
        setJobs((prev) => [...prev, ...jobsToAdd]);
      }
      return jobsToAdd;
    },
    [buildJob, clearRecentAdded]
  );

  const getJobByInvoiceId = useCallback(
    (invoiceId) => jobs.find((j) => String(j.invoiceId) === String(invoiceId)) || null,
    [jobs]
  );

  const activeJobs = useMemo(
    () =>
      jobs.filter((j) =>
        ['queued', 'uploading', 'extracting', 'saving', 'needs_review', 'done', 'error'].includes(
          j.status
        )
      ),
    [jobs]
  );

  const queueSummary = useMemo(() => {
    const queued = activeJobs.filter((j) => j.status === 'queued').length;
    const busy = activeJobs.filter((j) => isInvoiceUploadBusy(j.status)).length;
    const ready = activeJobs.filter(
      (j) => j.status === 'needs_review' || j.status === 'done'
    ).length;
    const failed = activeJobs.filter((j) => j.status === 'error').length;
    return { queued, busy, ready, failed, total: activeJobs.length };
  }, [activeJobs]);

  const recentlyAddedIds = useMemo(
    () =>
      Object.entries(recentAddedMap)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .map(([id]) => id),
    [recentAddedMap]
  );

  const value = useMemo(
    () => ({
      jobs: activeJobs,
      enqueueUpload,
      enqueueUploads,
      dismissJob,
      getJobByInvoiceId,
      patchJob,
      queueSummary,
      recentlyAddedIds,
      recentAddedMap,
      markInvoiceAdded,
      unmarkInvoiceAdded,
    }),
    [
      activeJobs,
      enqueueUpload,
      enqueueUploads,
      dismissJob,
      getJobByInvoiceId,
      patchJob,
      queueSummary,
      recentlyAddedIds,
      recentAddedMap,
      markInvoiceAdded,
      unmarkInvoiceAdded,
    ]
  );

  return (
    <InvoiceUploadQueueContext.Provider value={value}>
      {children}
    </InvoiceUploadQueueContext.Provider>
  );
}

export function useInvoiceUploadQueue() {
  const ctx = useContext(InvoiceUploadQueueContext);
  if (!ctx) {
    throw new Error('useInvoiceUploadQueue must be used within InvoiceUploadQueueProvider');
  }
  return ctx;
}

export function isInvoiceUploadBusy(status) {
  return ['queued', 'uploading', 'extracting', 'saving'].includes(status);
}
