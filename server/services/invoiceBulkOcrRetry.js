const { getDb } = require('../lib/db');
const { readFileByUrl } = require('../lib/storage');
const {
  retryInvoiceOCR,
  markInvoiceOcrFailed,
} = require('./invoiceOcrEngine');

const supabase = getDb();

const state = {
  running: false,
  runId: 0,
  total: 0,
  done: 0,
  failed: 0,
  remaining: 0,
  currentId: null,
  currentLabel: null,
  startedAt: null,
  finishedAt: null,
  lastError: null,
};

function snapshot() {
  return {
    running: state.running,
    total: state.total,
    done: state.done,
    failed: state.failed,
    remaining: state.remaining,
    processed: state.done + state.failed,
    currentId: state.currentId,
    currentLabel: state.currentLabel,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    lastError: state.lastError,
  };
}

function isUnconfirmedInvoiceDraft(invoice) {
  if (!invoice) return false;
  const status = String(invoice.status || '');
  const reviewStatus = String(invoice.review_status || '');
  if (reviewStatus === 'confirmed' || reviewStatus === 'auto_accepted') return false;
  if (['paid', 'overdue', 'partial', 'cancelled'].includes(status)) return false;
  return (
    reviewStatus === 'needs_review' ||
    ['needs_review', 'extracting', 'saving', 'error', 'queued', 'uploading'].includes(status)
  );
}

async function loadInvoiceSourceFile(existing) {
  const stored = await readFileByUrl(existing.file_url);
  const buffer = stored.buffer;
  const contentType =
    (stored.contentType && stored.contentType !== 'application/octet-stream'
      ? stored.contentType
      : null) ||
    (String(existing.import_filename || '').toLowerCase().endsWith('.pdf')
      ? 'application/pdf'
      : 'application/octet-stream');
  return {
    buffer,
    originalname: existing.import_filename || existing.file_url.split('/').pop() || 'invoice.pdf',
    mimetype: String(contentType).split(';')[0].trim(),
    size: buffer.length,
  };
}

/**
 * Drafts waiting for (or stuck mid) OCR re-run.
 * Includes stuck `extracting` rows so a restart can resume after a hang.
 */
async function listRetryCandidates() {
  const { data, error } = await supabase
    .from('invoices')
    .select('id, status, review_status, file_url, import_filename, register_serial, invoice_number')
    .or(
      'status.eq.needs_review,review_status.eq.needs_review,status.eq.extracting,status.eq.error,status.eq.saving'
    )
    .not('file_url', 'is', null)
    .order('created_at', { ascending: true })
    .limit(1000);
  if (error) throw error;
  return (data || []).filter(isUnconfirmedInvoiceDraft);
}

async function runQueue(queue, runId) {
  for (const inv of queue) {
    if (runId !== state.runId) {
      console.log('[invoice-ocr] Bulk re-run superseded by a newer start');
      return;
    }

    state.currentId = inv.id;
    state.currentLabel =
      inv.invoice_number || inv.import_filename || inv.register_serial || inv.id;
    state.remaining = Math.max(0, state.total - state.done - state.failed);

    try {
      const file = await loadInvoiceSourceFile(inv);
      if (runId !== state.runId) return;
      await retryInvoiceOCR(inv.id, file, {
        preferredRegisterSerial: inv.register_serial || null,
      });
      if (runId !== state.runId) return;
      state.done += 1;
    } catch (err) {
      if (runId !== state.runId) return;
      state.failed += 1;
      state.lastError = err?.message || String(err);
      await markInvoiceOcrFailed(inv.id, err).catch(() => {});
    }

    state.remaining = Math.max(0, state.total - state.done - state.failed);
  }
}

/**
 * Start (or force-restart) sequential OCR for needs-review / stuck drafts.
 */
async function startBulkNeedsReviewRetry({ force = false } = {}) {
  if (state.running && !force) {
    const err = new Error('A bulk OCR re-run is already in progress');
    err.status = 409;
    err.progress = snapshot();
    throw err;
  }

  const queue = await listRetryCandidates();
  if (!queue.length) {
    state.running = false;
    state.currentId = null;
    state.currentLabel = null;
    state.remaining = 0;
    return { queued: 0, ids: [], progress: snapshot() };
  }

  // Bump runId so any prior loop exits on its next check.
  state.runId += 1;
  const runId = state.runId;
  state.running = true;
  state.total = queue.length;
  state.done = 0;
  state.failed = 0;
  state.remaining = queue.length;
  state.currentId = null;
  state.currentLabel = null;
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;

  const ids = queue.map((inv) => inv.id);

  setImmediate(() => {
    (async () => {
      try {
        await runQueue(queue, runId);
        if (runId === state.runId) {
          console.log(
            `[invoice-ocr] Needs-review re-run finished: ${state.done} done, ${state.failed} failed`
          );
        }
      } catch (err) {
        if (runId === state.runId) {
          state.lastError = err?.message || String(err);
          console.error('[invoice-ocr] Needs-review re-run stopped:', state.lastError);
        }
      } finally {
        if (runId === state.runId) {
          state.running = false;
          state.currentId = null;
          state.currentLabel = null;
          state.remaining = Math.max(0, state.total - state.done - state.failed);
          state.finishedAt = new Date().toISOString();
        }
      }
    })();
  });

  return { queued: queue.length, ids, progress: snapshot(), forced: Boolean(force) };
}

module.exports = {
  getBulkOcrRetryStatus: snapshot,
  startBulkNeedsReviewRetry,
  listRetryCandidates,
};
