const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const {
  getInvoice,
  startInvoiceOCR,
  retryInvoiceOCR,
  updateInvoiceStatus,
  markInvoiceOcrFailed,
} = require('../services/invoiceOcrEngine');
const {
  recordVendorInvoicePayment,
  recordBulkVendorPayments,
  listPayableInvoices,
  updateInvoiceTallyFields,
  retryVendorInvoicePurchaseSync,
  retryVendorInvoicePaymentSync,
  syncAllUnsyncedPurchaseVouchers,
  resolvePoAdvanceForInvoice,
} = require('../services/invoicePaymentEngine');
const { isTallyEnabled, tallyCompany, tallyUrl } = require('../services/tallyClient');
const { fetchBankLedgersFromTally } = require('../services/tallyBankLedgers');
const {
  fetchSupplierOutstandingFromTally,
} = require('../services/tallyCustomerOutstanding');
const { getDb } = require('../lib/db');
const { readFileByUrl } = require('../lib/storage');

const supabaseAdmin = getDb();
const {
  syncPurchaseVoucherOnGirnRegister,
} = require('../services/girnTallyPurchaseSync');
const {
  parseInvoiceDateRange,
  listInvoicesByDateRange,
  listInboxDrafts,
  exportVendorInvoicesExcel,
  loadGirnByInvoiceIds,
} = require('../services/invoiceExportEngine');
const {
  buildReviewPayload,
  confirmReview,
  createSupplierForInvoice,
  abandonReviewDraft,
  assertUniqueSupplierInvoiceNumber,
} = require('../services/invoiceReviewEngine');
const { buildDraftGirnFromInvoice } = require('../services/girnDraftEngine');
const { isAdminUser } = require('../utils/accessLevel');

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';

const upload = multer({ storage: multer.memoryStorage() });
const router = express.Router();

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }

    const token = authHeader.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireAdmin(req, res, next) {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: 'Only admins can edit or delete saved invoices' });
  }
  return next();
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

function sendServiceError(res, err) {
  const status = err.status || 500;
  return res.status(status).json({ error: err.message || 'Request failed' });
}

function actorId(req) {
  return req.user?.sub || req.user?.id || null;
}

router.post('/upload', verifyEmployeeAuth, upload.single('invoice'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No file Uploaded' });
    }

    // Bulk / browser upload: V01.jpg → register_serial V01 (same series rule as folder import).
    const { parseRegisterSerialFromFilename } = require('../services/invoiceFolderImportEngine');
    const parsed = parseRegisterSerialFromFilename(file.originalname || '');
    const options = {
      importSource: 'upload',
      importFilename: file.originalname || null,
    };
    if (parsed.ok) {
      options.preferredRegisterSerial = parsed.serial;
    }

    const { invoice, processing } = await startInvoiceOCR(file, actorId(req), options);
    res.json({
      status: 'extracting',
      id: invoice.id,
      register_serial: invoice.register_serial || options.preferredRegisterSerial || null,
    });
    await processing;
  } catch (err) {
    console.error('Invoice processing error ', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/list', verifyEmployeeAuth, async (req, res) => {
  try {
    const workspace = String(req.query.workspace || '').trim().toLowerCase();
    if (workspace === 'inbox') {
      const invoices = await listInboxDrafts({
        limit: req.query.limit,
      });
      return res.json(invoices);
    }
    const range = parseInvoiceDateRange(req.query.from, req.query.to);
    const invoices = await listInvoicesByDateRange(range);
    res.json(invoices);
  } catch (err) {
    console.error('Invoice list error:', err);
    return sendServiceError(res, err);
  }
});

/** Pre-save check: same invoice number for the same supplier (active rows). */
router.get('/check-duplicate', verifyEmployeeAuth, async (req, res) => {
  try {
    await assertUniqueSupplierInvoiceNumber({
      supplierId: req.query.supplier_id,
      invoiceNumber: req.query.invoice_number,
      excludeInvoiceId: req.query.exclude_id,
    });
    return res.json({ duplicate: false });
  } catch (err) {
    if (err.status === 409) {
      return res.json({
        duplicate: true,
        error:
          err.message ||
          'Invoice number already exists for this supplier. Duplicate invoices are not allowed.',
      });
    }
    console.error('Invoice duplicate check error:', err);
    return sendServiceError(res, err);
  }
});

router.get('/export', verifyEmployeeAuth, async (req, res) => {
  try {
    const { buffer, filename } = await exportVendorInvoicesExcel({
      from: req.query.from,
      to: req.query.to,
    });

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    return res.end(buffer);
  } catch (err) {
    console.error('Invoice export error:', err);
    return sendServiceError(res, err);
  }
});

router.get('/tally/status', verifyEmployeeAuth, async (req, res) => {
  return res.json({
    tally_enabled: isTallyEnabled(),
    tally_company_configured: Boolean(tallyCompany()),
    tally_company: tallyCompany() || null,
    tally_url: tallyUrl(),
  });
});

router.get('/tally/bank-ledgers', verifyEmployeeAuth, async (req, res) => {
  try {
    if (!isTallyEnabled()) {
      return res.json({ bank_ledgers: [], tally_enabled: false });
    }
    const bank_ledgers = await fetchBankLedgersFromTally({
      force: req.query.refresh === '1',
    });
    return res.json({ bank_ledgers, tally_enabled: true });
  } catch (err) {
    console.error('Bank ledgers fetch error:', err);
    return res.status(err.code === 'TALLY_UNREACHABLE' ? 503 : 502).json({
      error: err.message || 'Unable to load bank ledgers from Tally',
      bank_ledgers: [],
      tally_enabled: true,
    });
  }
});

router.get(
  '/tally/supplier-outstanding/:supplierId',
  verifyEmployeeAuth,
  async (req, res) => {
    try {
      const supplierId = req.params.supplierId;
      const { data: supplier, error } = await supabaseAdmin
        .from('suppliers')
        .select('id, name, ledger_name')
        .eq('id', supplierId)
        .maybeSingle();
      if (error) throw error;
      if (!supplier) {
        return res.status(404).json({ error: 'Supplier not found' });
      }

      let ledger =
        String(supplier.ledger_name || '').trim() ||
        String(supplier.name || '').trim();
      try {
        const { resolvePartyLedgerAgainstTally } = require('../services/tallyLedgerMatch');
        ledger = (await resolvePartyLedgerAgainstTally(ledger, { side: 'creditor' })) || ledger;
      } catch {
        /* keep stored ledger name */
      }
      const result = await fetchSupplierOutstandingFromTally(ledger);
      return res.json({
        supplier_id: supplier.id,
        supplier_name: supplier.name,
        tally_enabled: isTallyEnabled(),
        ...result,
      });
    } catch (err) {
      console.error('Supplier outstanding error:', err);
      return sendServiceError(res, err);
    }
  }
);

router.get('/payable', verifyEmployeeAuth, async (req, res) => {
  try {
    const invoices = await listPayableInvoices({
      supplierId: req.query.supplier_id || null,
    });
    return res.json({ invoices, tally_enabled: isTallyEnabled() });
  } catch (err) {
    console.error('Payable invoices list error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/bulk-payments', verifyEmployeeAuth, async (req, res) => {
  try {
    const result = await recordBulkVendorPayments(actorId(req), req.body || {});
    return res.json({ ...result, tally_enabled: isTallyEnabled() });
  } catch (err) {
    console.error('Bulk invoice payment error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/payments', verifyEmployeeAuth, async (req, res) => {
  try {
    const invoice = await recordVendorInvoicePayment(
      req.params.id,
      actorId(req),
      req.body || {}
    );
    return res.json({ invoice, tally_enabled: isTallyEnabled() });
  } catch (err) {
    console.error('Invoice payment error:', err);
    return sendServiceError(res, err);
  }
});

router.patch('/:id/tally', verifyEmployeeAuth, async (req, res) => {
  try {
    const invoice = await updateInvoiceTallyFields(req.params.id, req.body || {});
    return res.json({ invoice, tally_enabled: isTallyEnabled() });
  } catch (err) {
    console.error('Invoice tally update error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/tally/sync-all', verifyEmployeeAuth, async (req, res) => {
  try {
    if (!isTallyEnabled()) {
      return res.status(400).json({
        error: 'Tally sync is disabled. Set TALLY_ENABLED=true and restart the API.',
        tally_enabled: false,
      });
    }
    const summary = await syncAllUnsyncedPurchaseVouchers();
    return res.json({
      ...summary,
      tally_enabled: true,
      tally_company_configured: Boolean(tallyCompany()),
      tally_url: tallyUrl(),
    });
  } catch (err) {
    console.error('Invoice tally sync-all error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/tally/sync', verifyEmployeeAuth, async (req, res) => {
  try {
    const kind = String(req.body?.kind || req.query.kind || 'payment').toLowerCase();
    const invoice =
      kind === 'purchase'
        ? await retryVendorInvoicePurchaseSync(req.params.id)
        : await retryVendorInvoicePaymentSync(req.params.id);
    return res.json({
      invoice,
      tally_enabled: isTallyEnabled(),
      tally_company_configured: Boolean(tallyCompany()),
      tally_url: tallyUrl(),
      sync_kind: kind === 'purchase' ? 'purchase' : 'payment',
    });
  } catch (err) {
    console.error('Invoice tally sync retry error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/tally/purchase-sync', verifyEmployeeAuth, async (req, res) => {
  try {
    const result = await syncPurchaseVoucherOnGirnRegister(req.params.id);
    const invoice = result.invoice || (await getInvoice(req.params.id));
    return res.json({
      invoice,
      tally_enabled: isTallyEnabled(),
      result,
    });
  } catch (err) {
    console.error('Invoice purchase sync error:', err);
    return sendServiceError(res, err);
  }
});

router.get('/:id/review', verifyEmployeeAuth, async (req, res) => {
  try {
    const payload = await buildReviewPayload(req.params.id);
    const invoice = payload?.invoice;
    // Draft OCR review is open to anyone; reopening a saved invoice is admin-only.
    if (invoice && !isUnconfirmedInvoiceDraft(invoice) && !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can edit saved invoices' });
    }
    return res.json(payload);
  } catch (err) {
    console.error('Invoice review load error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/confirm-review', verifyEmployeeAuth, async (req, res) => {
  try {
    const existing = await getInvoice(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!isUnconfirmedInvoiceDraft(existing) && !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can edit saved invoices' });
    }

    const invoice = await confirmReview(req.params.id, req.body || {}, actorId(req));
    // Always build a GIRN draft — confirmed purchase invoices are due for
    // Register & review next (Tally purchase sync runs on GIRN register).
    const draft_girn = await buildDraftGirnFromInvoice(invoice, actorId(req));
    return res.json({ invoice, draft_girn });
  } catch (err) {
    console.error('Invoice review confirm error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/create-supplier', verifyEmployeeAuth, async (req, res) => {
  try {
    const existing = await getInvoice(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!isUnconfirmedInvoiceDraft(existing) && !isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can edit saved invoices' });
    }

    const result = await createSupplierForInvoice(req.params.id, req.body || {});
    return res.json(result);
  } catch (err) {
    console.error('Invoice create-supplier error:', err);
    return sendServiceError(res, err);
  }
});

router.post('/:id/abandon-review', verifyEmployeeAuth, async (req, res) => {
  try {
    const result = await abandonReviewDraft(req.params.id);
    return res.json({ message: 'OCR draft discarded', ...result });
  } catch (err) {
    console.error('Invoice review abandon error:', err);
    return sendServiceError(res, err);
  }
});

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

let bulkRetryRunning = false;

/**
 * Re-run OCR on every invoice waiting in Needs review.
 * Runs one file at a time in the background so the OCR service is not flooded;
 * each invoice shows "extracting" until its turn finishes.
 */
router.post('/retry-ocr/needs-review', verifyEmployeeAuth, async (req, res) => {
  try {
    if (bulkRetryRunning) {
      return res.status(409).json({ error: 'A bulk OCR re-run is already in progress' });
    }
    const { data, error } = await supabaseAdmin
      .from('invoices')
      .select('id, status, review_status, file_url, import_filename, register_serial')
      .or('status.eq.needs_review,review_status.eq.needs_review')
      .not('file_url', 'is', null)
      .order('created_at', { ascending: true })
      .limit(1000);
    if (error) throw error;

    const queue = (data || []).filter(isUnconfirmedInvoiceDraft);
    if (!queue.length) {
      return res.json({ queued: 0, ids: [] });
    }

    await Promise.all(
      queue.map((inv) => updateInvoiceStatus(inv.id, 'extracting', { import_error: null }))
    );
    res.json({ queued: queue.length, ids: queue.map((inv) => inv.id) });

    bulkRetryRunning = true;
    (async () => {
      let ok = 0;
      let failed = 0;
      for (const inv of queue) {
        try {
          const file = await loadInvoiceSourceFile(inv);
          await retryInvoiceOCR(inv.id, file, {
            preferredRegisterSerial: inv.register_serial || null,
          });
          ok += 1;
        } catch (err) {
          failed += 1;
          await markInvoiceOcrFailed(inv.id, err).catch(() => {});
        }
      }
      console.log(`[invoice-ocr] Needs-review re-run finished: ${ok} done, ${failed} failed`);
    })()
      .catch((err) => console.error('[invoice-ocr] Needs-review re-run stopped:', err.message || err))
      .finally(() => {
        bulkRetryRunning = false;
      });
  } catch (err) {
    console.error('Bulk OCR retry error:', err);
    return sendServiceError(res, err);
  }
});

/** Re-run OCR for error / failed / needs-review drafts (e.g. folder import). */
router.post('/:id/retry-ocr', verifyEmployeeAuth, async (req, res) => {
  try {
    const existing = await getInvoice(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!isUnconfirmedInvoiceDraft(existing)) {
      return res.status(400).json({ error: 'Only draft / error invoices can retry OCR' });
    }
    if (!existing.file_url) {
      return res.status(400).json({ error: 'No source file on this invoice' });
    }

    const file = await loadInvoiceSourceFile(existing);

    res.json({ status: 'extracting', id: existing.id });

    retryInvoiceOCR(existing.id, file, {
      preferredRegisterSerial: existing.register_serial || null,
    }).catch((err) => {
      console.error('Invoice OCR retry failed:', err.message || err);
    });
  } catch (err) {
    console.error('Invoice OCR retry error:', err);
    return sendServiceError(res, err);
  }
});

/** Admin-only hard delete for saved (confirmed) purchase invoices. */
router.delete('/:id', verifyEmployeeAuth, requireAdmin, async (req, res) => {
  try {
    const invoice = await getInvoice(req.params.id);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (isUnconfirmedInvoiceDraft(invoice)) {
      return res.status(409).json({
        error: 'Use discard draft for unscanned / needs-review invoices',
      });
    }

    const { data: girns, error: girnErr } = await supabaseAdmin
      .from('girns')
      .select('id, girn_number')
      .eq('invoice_id', req.params.id)
      .limit(1);
    if (girnErr) throw girnErr;
    if (girns?.length) {
      return res.status(409).json({
        error: `Cannot delete invoice linked to GIRN ${girns[0].girn_number || girns[0].id}`,
      });
    }

    const { error } = await supabaseAdmin.from('invoices').delete().eq('id', req.params.id);
    if (error) throw error;
    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    console.error('Invoice delete error:', err);
    return sendServiceError(res, err);
  }
});

router.get('/:id', verifyEmployeeAuth, async (req, res) => {
  try {
    const invoiceId = req.params.id;
    const invoice = await getInvoice(invoiceId);

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const needs_review =
      invoice.review_status === 'needs_review' || invoice.status === 'needs_review';

    let poAdvance = Number(invoice.po_advance_amount) || 0;
    try {
      const resolved = await resolvePoAdvanceForInvoice(invoiceId);
      if (resolved.advance_amount > 0) poAdvance = resolved.advance_amount;
    } catch (_) {
      /* ignore */
    }
    const total = Number(invoice.total_amount) || 0;
    const amount_due_after_advance = Math.max(
      Math.round((total - poAdvance) * 100) / 100,
      0
    );

    const girnMap = await loadGirnByInvoiceIds([invoiceId]);
    const girns = girnMap.get(invoiceId) || [];
    const primaryGirn = girns[0] || null;

    const {
      loadInvoiceUploadAudits,
      resolveActorName,
    } = require('../services/activityFeedEngine');
    const auditMap = await loadInvoiceUploadAudits([invoiceId]);
    const uploadAudit = auditMap.get(String(invoiceId)) || null;
    const uploadedBy = invoice.uploaded_by || uploadAudit?.actor_id || null;
    const uploadedByName =
      (uploadedBy && (await resolveActorName(uploadedBy))) ||
      uploadAudit?.actor_name ||
      null;
    const reviewedByName = invoice.reviewed_by
      ? await resolveActorName(invoice.reviewed_by)
      : null;

    return res.json({
      invoice: {
        ...invoice,
        uploaded_by: uploadedBy,
        uploaded_by_name: uploadedByName,
        uploaded_at: invoice.created_at || uploadAudit?.uploaded_at || null,
        reviewed_by_name: reviewedByName,
        po_advance_amount: poAdvance || invoice.po_advance_amount || 0,
        amount_due_after_advance,
        has_girn: girns.length > 0,
        girn_id: primaryGirn?.id || null,
        girn_number: primaryGirn?.girn_number || null,
      },
      needs_review,
      ocr_confidence_level: invoice.ocr_confidence_level,
      warning_count: Array.isArray(invoice.ocr_warnings) ? invoice.ocr_warnings.length : 0,
      tally_enabled: isTallyEnabled(),
    });
  } catch (err) {
    console.error('Invoice detail error:', err);
    return res.status(500).json({ error: 'Unable to load invoice details' });
  }
});

module.exports = router;
