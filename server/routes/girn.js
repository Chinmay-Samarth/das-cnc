const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { getDb } = require('../lib/db');
const { resolveGirnItems, validateGirnItem } = require('../services/girnItemResolver');
const { extractInvoiceNow } = require('../services/invoiceOcrEngine');
const { ensureSupplier, supplierPayloadFromInvoice } = require('../services/girnSupplierEngine');
const { buildDraftGirnFromInvoice } = require('../services/girnDraftEngine');
const { getCategoryConfig, girnNeedsInspection, girnCanAutoApprove } = require('../config/girnCategoryConfig');
const { applyStockForGirn, rollbackStock } = require('../services/girnStockEngine');
const {
  canReviewGirn,
  dismissGirnReadyNotification,
  notifyGirnApproved,
} = require('../services/girnApprovalEngine');
const { approvePendingGirn, postGirnApprovedHooks } = require('../services/girnApproveService');
const { emitGirnUpdated, emitInventoryUpdated } = require('../socket/emitter');

const router = express.Router();
router.use('/', require('./girn/inspections'));
const upload = multer({ storage: multer.memoryStorage() });

const supabase = getDb();

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';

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

async function generateGirnNumber() {
  const now = new Date();
  const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const prefix = `GIRN-${yyyymm}-`;

  const { data, error } = await supabase
    .from('girns')
    .select('girn_number')
    .ilike('girn_number', `${prefix}%`)
    .order('girn_number', { ascending: false })
    .limit(1);

  if (error) throw error;

  let nextSeq = 1;
  if (data && data.length > 0) {
    const last = data[0].girn_number;
    const parts = last.split('-');
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) nextSeq = lastSeq + 1;
  }

  return `${prefix}${String(nextSeq).padStart(4, '0')}`;
}

function toNumber(value) {
  const number = parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

async function loadInspectionsForItems(itemIds = []) {
  if (!itemIds.length) return {};

  const { data: inspections, error } = await supabase
    .from('girn_inspections')
    .select('*')
    .in('girn_item_id', itemIds);

  if (error) throw error;
  if (!inspections?.length) return {};

  const inspectionIds = inspections.map((i) => i.id);
  const [{ data: values }, { data: documents }] = await Promise.all([
    supabase.from('girn_inspection_values').select('*').in('inspection_id', inspectionIds),
    supabase.from('girn_inspection_documents').select('*').in('inspection_id', inspectionIds),
  ]);

  const byItemId = {};
  for (const insp of inspections) {
    byItemId[insp.girn_item_id] = {
      ...insp,
      values: (values || []).filter((v) => v.inspection_id === insp.id),
      documents: (documents || []).filter((d) => d.inspection_id === insp.id),
    };
  }
  return byItemId;
}


function inferRmId(description = '') {
  const match = String(description).match(/\b\d{3,}\b/);
  return match ? match[0] : '';
}

function normalizeOcrGirnItems(lineItems = [], taxItems = []) {
  const rawDefaultVat = toNumber(taxItems[0]?.rate);
  // Normalize rate: if OCR gave a fractional rate (e.g. 0.18), convert to percent (18)
  let defaultVat = rawDefaultVat;
  if (defaultVat > 0 && defaultVat <= 1) {
    defaultVat = defaultVat * 100;
  }

  return lineItems.map((item) => {
    const description = item.description || '';
    const quantity = toNumber(item.quantity);
    const unitRate = toNumber(item.unit_price);
    const fallbackTotal = toNumber(item.total);
    const amount = quantity && unitRate ? quantity * unitRate : fallbackTotal;
    const vatPercentage = defaultVat || 0;
    const vatAmount = amount * (vatPercentage / 100);
    const totalAmount = amount + vatAmount;

    return {
      raw_material_id: null,
      raw_material_label: '',
      rm_id: inferRmId(description),
      rm_code: description,
      grade: '',
      inventory_number: '',
      unit: '',
      quantity,
      unit_rate: unitRate,
      amount,
      vat_percentage: vatPercentage,
      vat_amount: vatAmount,
      total_amount: totalAmount,
    };
  });
}

function mapItemToDbRow(girnId, item) {
  const category = item.item_category || 'raw_material';
  const masterId = item.master_record_id || item.raw_material_id || null;

  return {
    girn_id: girnId,
    item_category: category,
    master_record_id: masterId,
    raw_material_id: category === 'raw_material' ? masterId : item.raw_material_id || null,
    quantity_type: item.quantity_type || getCategoryConfig(category).quantityType,
    item_code: item.item_code || item.rm_id || null,
    item_description: item.item_description || item.rm_code || null,
    lot_number: item.lot_number || null,
    quantity_ok: item.quantity_ok != null ? toNumber(item.quantity_ok) : null,
    quantity_not_ok: item.quantity_not_ok != null ? toNumber(item.quantity_not_ok) : null,
    rm_code: item.rm_code || item.item_code || null,
    grade: item.grade || null,
    inventory_number: item.inventory_number || null,
    unit: item.unit || null,
    quantity: parseFloat(item.quantity) || 0,
    unit_rate: parseFloat(item.unit_rate) || 0,
    amount: parseFloat(item.amount) || 0,
    vat_percentage: parseFloat(item.vat_percentage) || 0,
    vat_amount: parseFloat(item.vat_amount) || 0,
    total_amount: parseFloat(item.total_amount) || 0,
    purchase_order_line_id: item.purchase_order_line_id || null,
  };
}

async function resolveGirnSupplier(body) {
  if (body.supplier_id) {
    return body.supplier_id;
  }

  const supplierId = await ensureSupplier({
    name: body.supplier_name,
    GSTIN: body.supplier_gstin,
    state: body.supplier_state,
    billing_address: body.supplier_billing_address,
  });

  if (supplierId) {
    return supplierId;
  }

  if (!body.invoice_id) {
    return null;
  }

  const { data: invoice, error } = await supabase
    .from('invoices')
    .select(`*,
      suppliers(
        id,
        name,
        billing_address,
        account_number,
        ifsc,
        GSTIN,
        state
      )`)
    .eq('id', body.invoice_id)
    .maybeSingle();

  if (error) throw error;
  if (!invoice) return null;

  return ensureSupplier(supplierPayloadFromInvoice(invoice));
}

// ─── LIST ──────────────────────────────────────────────────────────────────────
router.get('/', verifyEmployeeAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('girns')
      .select(`
        id,
        girn_number,
        invoice_id,
        received_date,
        received_by,
        po_reference,
        purchase_order_id,
        purchase_orders ( id, po_number ),
        csr,
        grand_total,
        status,
        source,
        outsource_shipment_id,
        notes,
        suppliers ( id, name ),
        invoices ( id, invoice_number, file_url ),
        employees!received_by ( id, full_name, employee_code )
      `)
      .order('received_date', { ascending: false });

    if (error) throw error;

    const girns = (data || []).map((g) => ({
      id: g.id,
      girn_number: g.girn_number,
      invoice_id: g.invoice_id,
      invoice_number: g.invoices?.invoice_number ?? null,
      invoice_file_url: g.invoices?.file_url ?? null,
      received_date: g.received_date,
      received_by: g.received_by,
      received_by_name: g.employees?.full_name ?? null,
      received_by_code: g.employees?.employee_code ?? null,
      po_reference: g.po_reference,
      purchase_order_id: g.purchase_order_id ?? g.purchase_orders?.id ?? null,
      purchase_order_number: g.purchase_orders?.po_number ?? null,
      csr: g.csr,
      grand_total: g.grand_total,
      status: g.status,
      source: g.source || 'standard',
      outsource_shipment_id: g.outsource_shipment_id ?? null,
      notes: g.notes,
      supplier_id: g.suppliers?.id ?? null,
      supplier_name: g.suppliers?.name ?? null,
    }));

    return res.json({ girns });
  } catch (err) {
    console.error('GIRN list error:', err);
    return res.status(500).json({ error: 'Unable to load GIRNs' });
  }
});

const STOCKABLE_EXPENSE_TYPES = new Set(['raw_material', 'spares_and_tools', 'consumable']);
const NON_STANDARD_GIRN_EXPENSE_TYPES = new Set(['labour', 'labour_service']);

function isConfirmedApInvoiceRow(inv) {
  if (!inv) return false;
  const status = String(inv.status || 'pending');
  const reviewStatus = String(inv.review_status || '');
  if (status === 'cancelled' || reviewStatus === 'superseded') return false;
  if (['needs_review', 'extracting', 'saving', 'error'].includes(status)) return false;
  if (reviewStatus === 'needs_review') return false;
  return reviewStatus === 'confirmed' || reviewStatus === 'auto_accepted' || ['pending', 'due', 'overdue', 'paid'].includes(status);
}

// ─── ELIGIBLE CONFIRMED INVOICES FOR GIRN PICKER ──────────────────────────────
router.get('/eligible-invoices', verifyEmployeeAuth, async (req, res) => {
  try {
    const mode = String(req.query.mode || 'standard').trim().toLowerCase();
    const supplierIdFilter = String(req.query.supplier_id || '').trim() || null;

    let query = supabase
      .from('invoices')
      .select(`
        id,
        invoice_number,
        invoice_date,
        total_amount,
        status,
        review_status,
        supplier_id,
        register_serial,
        suppliers ( id, name, GSTIN, tally_expense_ledger_type )
      `)
      .order('invoice_date', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(300);

    if (supplierIdFilter) {
      query = query.eq('supplier_id', supplierIdFilter);
    }

    const { data, error } = await query;
    if (error) throw error;

    const confirmed = (data || []).filter(isConfirmedApInvoiceRow);
    const ids = confirmed.map((inv) => inv.id);

    const linkedSet = new Set();
    if (ids.length) {
      const { data: linkedGirns, error: girnErr } = await supabase
        .from('girns')
        .select('invoice_id')
        .in('invoice_id', ids);
      if (girnErr) throw girnErr;
      for (const row of linkedGirns || []) {
        if (row.invoice_id) linkedSet.add(row.invoice_id);
      }
    }

    const invoices = confirmed
      .filter((inv) => !linkedSet.has(inv.id))
      .filter((inv) => {
        const expType = inv.suppliers?.tally_expense_ledger_type || null;
        if (mode === 'outsource') {
          return expType === 'labour_service';
        }
        // Standard GIRN picker: only stockable goods invoices (untyped suppliers can still register from InvoiceDetails)
        return Boolean(expType && STOCKABLE_EXPENSE_TYPES.has(expType));
      })
      .map((inv) => ({
        id: inv.id,
        invoice_number: inv.invoice_number,
        invoice_date: inv.invoice_date,
        total_amount: inv.total_amount,
        register_serial: inv.register_serial,
        supplier_id: inv.supplier_id,
        supplier_name: inv.suppliers?.name || null,
        supplier_gstin: inv.suppliers?.GSTIN || null,
        supplier_expense_type: inv.suppliers?.tally_expense_ledger_type || null,
      }));

    return res.json({ invoices });
  } catch (err) {
    console.error('GIRN eligible invoices error:', err);
    return res.status(500).json({ error: 'Unable to load eligible invoices' });
  }
});

// ─── DRAFT GIRN FROM EXISTING CONFIRMED INVOICE ───────────────────────────────
router.get('/draft-from-invoice/:invoiceId', verifyEmployeeAuth, async (req, res) => {
  try {
    const mode = String(req.query.mode || 'standard').trim().toLowerCase();
    const { getInvoice } = require('../services/invoiceOcrEngine');
    const invoice = await getInvoice(req.params.invoiceId);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!isConfirmedApInvoiceRow(invoice)) {
      return res.status(422).json({ error: 'Invoice must be reviewed and confirmed before filing a GIRN.' });
    }

    const { data: existingGirn } = await supabase
      .from('girns')
      .select('id, girn_number')
      .eq('invoice_id', invoice.id)
      .limit(1)
      .maybeSingle();
    if (existingGirn) {
      return res.status(409).json({
        error: `This invoice is already linked to ${existingGirn.girn_number}.`,
        girn_id: existingGirn.id,
      });
    }

    const expType = invoice.suppliers?.tally_expense_ledger_type || null;
    if (mode === 'outsource') {
      if (expType && expType !== 'labour_service') {
        return res.status(422).json({
          error: 'Outsource GIRN requires a Labour Service supplier invoice.',
        });
      }
    } else if (NON_STANDARD_GIRN_EXPENSE_TYPES.has(expType)) {
      return res.status(422).json({
        error:
          expType === 'labour_service'
            ? 'Labour Service invoices are linked via Outsourcing — file the Outsource GIRN from the Outsourcing tab.'
            : 'Labour invoices do not require a GIRN.',
      });
    }

    const draft_girn = await buildDraftGirnFromInvoice(invoice, req.user?.sub);
    return res.json({ invoice, draft_girn });
  } catch (err) {
    console.error('GIRN draft-from-invoice error:', err);
    return res.status(500).json({ error: err.message || 'Unable to build GIRN draft from invoice' });
  }
});

// ─── CREATE ────────────────────────────────────────────────────────────────────
router.post('/', verifyEmployeeAuth, async (req, res) => {
  try {
    const {
      invoice_id,
      supplier_id,
      supplier_name,
      supplier_gstin,
      supplier_state,
      supplier_billing_address,
      received_by,
      po_reference,
      received_date,
      csr,
      notes,
      items = [],
      auto_approve = false,
      outsource_shipment_id = null,
      purchase_order_id = null,
    } = req.body;

    if (!received_by || !received_date) {
      return res.status(400).json({ error: 'received_by and received_date are required' });
    }

    if (!supplier_id && !String(supplier_name || '').trim() && !String(supplier_gstin || '').trim() && !invoice_id) {
      return res.status(400).json({ error: 'Supplier details are required' });
    }

    let outsourceShipment = null;
    const isOutsourceReturn = !!outsource_shipment_id;
    if (isOutsourceReturn) {
      const { getOutsourceShipmentById } = require('../services/outsourceEngine');
      outsourceShipment = await getOutsourceShipmentById(outsource_shipment_id);
      if (outsourceShipment.status !== 'sent') {
        return res.status(409).json({ error: 'Outsource shipment must be at supplier (sent) to file GIRN' });
      }
      if (outsourceShipment.girn_id) {
        return res.status(409).json({ error: 'A GIRN is already linked to this outsource shipment' });
      }
    }

    const resolvedSupplierId = await resolveGirnSupplier(
      isOutsourceReturn && outsourceShipment?.supplier_id
        ? { ...req.body, supplier_id: outsourceShipment.supplier_id || supplier_id }
        : req.body
    );
    if (!resolvedSupplierId) {
      return res.status(400).json({ error: 'Unable to resolve supplier from the provided details' });
    }

    if (isOutsourceReturn &&
      outsourceShipment.supplier_id &&
      resolvedSupplierId !== outsourceShipment.supplier_id
    ) {
      return res.status(400).json({
        error: 'GIRN supplier must match the outsource shipment supplier',
      });
    }

    let linkedPo = null;
    if (purchase_order_id) {
      const { data: poRow, error: poErr } = await supabase
        .from('purchase_orders')
        .select('id, po_number, supplier_id, status')
        .eq('id', purchase_order_id)
        .maybeSingle();
      if (poErr) throw poErr;
      if (!poRow) return res.status(404).json({ error: 'Purchase order not found' });
      if (poRow.supplier_id && poRow.supplier_id !== resolvedSupplierId) {
        return res.status(400).json({ error: 'GIRN supplier must match the purchase order supplier' });
      }
      linkedPo = poRow;
    }

    if (items.length === 0) {
      return res.status(400).json({ error: 'At least one line item is required' });
    }

    for (const item of items) {
      const validationError = validateGirnItem(item);
      if (validationError) {
        return res.status(400).json({ error: validationError });
      }
    }

    const resolvedItems = await resolveGirnItems(items);

    const girnNumber = await generateGirnNumber();

    // Pre-check Tally Purchase readiness + supplier vs GIRN type match
    if (invoice_id || resolvedSupplierId) {
      try {
        const { getInvoice } = require('../services/invoiceOcrEngine');
        const { assertReadyForTallySync } = require('../services/tallyPurchaseVoucher');
        const { isTallyEnabled } = require('../services/tallyClient');
        const {
          compareSupplierAndGirnTypes,
          expenseTypeLabel,
        } = require('../config/tallyLedgers');

        let supplierType = null;
        const { data: supplierRow } = await supabase
          .from('suppliers')
          .select('id, ledger_name, tally_expense_ledger_type, name')
          .eq('id', resolvedSupplierId)
          .maybeSingle();
        supplierType = supplierRow?.tally_expense_ledger_type || null;

        if (!isOutsourceReturn && NON_STANDARD_GIRN_EXPENSE_TYPES.has(supplierType)) {
          return res.status(422).json({
            error:
              supplierType === 'labour_service'
                ? 'Labour Service invoices must be filed as an Outsource GIRN from the Outsourcing tab.'
                : 'Labour invoices do not require a GIRN.',
            supplier_type: supplierType,
            supplier_type_label: expenseTypeLabel(supplierType),
          });
        }

        const typeCheck = compareSupplierAndGirnTypes(supplierType, resolvedItems);
        if (!typeCheck.ok) {
          return res.status(422).json({
            error: typeCheck.message,
            supplier_type: typeCheck.supplierType,
            supplier_type_label: expenseTypeLabel(typeCheck.supplierType),
            girn_types: typeCheck.girnTypes,
            girn_type_labels: typeCheck.girnTypes.map(expenseTypeLabel),
          });
        }

        if (invoice_id && isTallyEnabled()) {
          const inv = await getInvoice(invoice_id);
          if (inv) {
            const block = assertReadyForTallySync(inv, inv.suppliers || supplierRow || null);
            if (block) {
              return res.status(422).json({ error: block });
            }
          }
        }
      } catch (preErr) {
        if (preErr.status === 422) {
          return res.status(422).json({ error: preErr.message });
        }
        console.error('Tally / type pre-check failed:', preErr.message);
      }
    }

    const grandTotal = resolvedItems.reduce((sum, item) => {
      return sum + (parseFloat(item.total_amount) || 0);
    }, 0);

    // Outsource returns are documentary — never auto-stock WIP as FG
    const shouldAutoApprove =
      !isOutsourceReturn && auto_approve && girnCanAutoApprove(resolvedItems);
    const initialStatus = shouldAutoApprove ? 'approved' : 'draft';

    const autoApproveNow = new Date().toISOString();
    const { data: newGirn, error: girnError } = await supabase
      .from('girns')
      .insert({
        girn_number: girnNumber,
        invoice_id: invoice_id || null,
        supplier_id: resolvedSupplierId,
        received_by,
        po_reference: po_reference || linkedPo?.po_number || outsourceShipment?.shipment_number || null,
        received_date,
        csr: csr || null,
        notes: notes || null,
        grand_total: grandTotal,
        status: initialStatus,
        source: isOutsourceReturn ? 'outsource_return' : 'standard',
        outsource_shipment_id: isOutsourceReturn ? outsource_shipment_id : null,
        purchase_order_id: linkedPo?.id || purchase_order_id || null,
        ...(shouldAutoApprove
          ? {
              approved_by: req.user?.sub || received_by || null,
              approved_at: autoApproveNow,
            }
          : {}),
      })
      .select()
      .single();

    if (girnError) throw girnError;

    try {
      const { linkPoInvoiceFromGirn } = require('../services/purchaseOrderEngine');
      await linkPoInvoiceFromGirn(newGirn.id);
    } catch (linkErr) {
      console.error('Link PO invoice from GIRN create failed:', linkErr.message);
    }

    if (resolvedItems.length > 0) {
      const itemRows = resolvedItems.map((item) => mapItemToDbRow(newGirn.id, item));

      const { error: itemsError } = await supabase
        .from('girn_items')
        .insert(itemRows);

      if (itemsError) throw itemsError;
    }

    if (shouldAutoApprove) {
      const { data: insertedItems } = await supabase
        .from('girn_items')
        .select('*')
        .eq('girn_id', newGirn.id);

      try {
        await applyStockForGirn(newGirn.id, insertedItems || []);
        await postGirnApprovedHooks(newGirn.id);
        await notifyGirnApproved(newGirn.id, { auto: true }).catch((e) =>
          console.error('GIRN approved notification failed:', e.message)
        );
      } catch (stockErr) {
        await supabase.from('girn_items').delete().eq('girn_id', newGirn.id);
        await supabase.from('girns').delete().eq('id', newGirn.id);
        throw stockErr;
      }
    }

    let outsourceReceive = null;
    if (isOutsourceReturn) {
      try {
        const { receiveOutsourceAfterGirn } = require('../services/outsourceEngine');
        outsourceReceive = await receiveOutsourceAfterGirn(
          outsource_shipment_id,
          newGirn.id,
          req.user?.sub || received_by,
          { isManager: true }
        );
      } catch (recvErr) {
        // Roll back GIRN if receive fails so operator can retry cleanly
        await supabase.from('girn_items').delete().eq('girn_id', newGirn.id);
        await supabase.from('girns').delete().eq('id', newGirn.id);
        throw recvErr;
      }

      try {
        const { broadcastProductionRealtime } = require('../socket/productionRealtime');
        const cardId = outsourceReceive?.shipment?.production_card_id;
        broadcastProductionRealtime({
          action: 'outsource_received',
          card: cardId ? { id: cardId } : null,
          operatorId: req.user?.sub || null,
        });
        for (const adv of outsourceReceive?.lots || []) {
          if (adv?.lot) {
            broadcastProductionRealtime({
              action: adv.ready_for_dispatch ? 'lot_ready_for_dispatch' : 'lot_advanced',
              card: cardId ? { id: cardId } : null,
              lot: adv.lot,
              operatorId: req.user?.sub || null,
              previousEmployeeId: adv.from_employee_id || null,
              previousWorkCenterId: adv.from_work_center_id || null,
              advance: {
                advanced: !!adv.advanced,
                from_employee_id: adv.from_employee_id,
                from_work_center_id: adv.from_work_center_id,
              },
            });
          }
        }
      } catch (rtErr) {
        console.error('Outsource receive realtime fan-out failed:', rtErr.message);
      }
    }

    emitGirnUpdated({ girnId: newGirn.id, action: 'created', status: initialStatus });
    if (shouldAutoApprove) {
      emitInventoryUpdated({ action: 'girn_approved', girnId: newGirn.id });
    }

    try {
      const { recordActivityEvent, EVENT_TYPES } = require('../services/activityFeedEngine');
      let supplierLabel = String(supplier_name || '').trim();
      if (!supplierLabel && resolvedSupplierId) {
        const { data: supRow } = await supabase
          .from('suppliers')
          .select('name')
          .eq('id', resolvedSupplierId)
          .maybeSingle();
        supplierLabel = supRow?.name || '';
      }
      void recordActivityEvent({
        eventType: EVENT_TYPES.GIRN_UPLOADED,
        title: 'GIRN uploaded',
        body: supplierLabel ? `${girnNumber} · ${supplierLabel}` : girnNumber,
        entityType: 'girn',
        entityId: newGirn.id,
        href: `/girn/${newGirn.id}`,
        actorId: req.user?.sub || received_by || null,
        payload: {
          girn_number: girnNumber,
          supplier_id: resolvedSupplierId,
          status: initialStatus,
        },
      });
    } catch (activityErr) {
      console.error('GIRN activity feed failed:', activityErr.message);
    }

    let tallyPurchase = null;
    if (invoice_id) {
      try {
        const { syncPurchaseVoucherOnGirnRegister } = require('../services/girnTallyPurchaseSync');
        tallyPurchase = await syncPurchaseVoucherOnGirnRegister(invoice_id);
      } catch (tallyErr) {
        console.error('GIRN Tally Purchase sync failed:', tallyErr.message);
        if (tallyErr.status === 422) {
          return res.status(422).json({
            error: tallyErr.message,
            girn: { ...newGirn, status: initialStatus },
          });
        }
        tallyPurchase = { error: tallyErr.message };
      }
    }

    return res.status(201).json({
      message: isOutsourceReturn
        ? 'GIRN registered and outsource shipment received'
        : shouldAutoApprove
          ? 'GIRN registered and approved'
          : 'GIRN created successfully',
      girn: { ...newGirn, status: initialStatus },
      outsource_receive: outsourceReceive,
      tally_purchase: tallyPurchase,
    });
  } catch (err) {
    console.error('GIRN create error:', err);
    const isClientError =
      err.status === 400 ||
      err.status === 409 ||
      err.message?.includes('RM ID') ||
      err.message?.includes('raw material') ||
      err.message?.includes('RM Code') ||
      err.message?.includes('Supplier') ||
      err.message?.includes('line item') ||
      err.message?.includes('Master') ||
      err.message?.includes('existing') ||
      err.message?.includes('GIRN') ||
      err.message?.includes('shipment');
    return res.status(err.status || (isClientError ? 400 : 500)).json({
      error: isClientError || err.status ? err.message : 'Unable to create GIRN',
    });
  }
});

// ─── EXTRACT INVOICE FOR GIRN REVIEW ──────────────────────────────────────────
router.post('/extract-invoice', verifyEmployeeAuth, upload.single('invoice'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No invoice file uploaded' });
    }

    const result = await extractInvoiceNow(file);
    const invoice = result.invoice;
    const draftGirn = await buildDraftGirnFromInvoice(invoice, req.user?.sub);

    return res.json({
      invoice,
      draft_girn: draftGirn,
      needs_review: result.needs_review,
      ocr_confidence_level: result.ocr_confidence_level,
      warning_count: result.warning_count,
      ocr_warnings: result.ocr_warnings,
    });
  } catch (err) {
    console.error('GIRN invoice extraction error:', err);
    return res.status(500).json({ error: err.message || 'Unable to extract invoice' });
  }
});

// ─── GET SINGLE ────────────────────────────────────────────────────────────────
router.get('/:id', verifyEmployeeAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const { data: girn, error: girnError } = await supabase
      .from('girns')
      .select(`
        id,
        girn_number,
        invoice_id,
        received_date,
        received_by,
        po_reference,
        purchase_order_id,
        purchase_orders ( id, po_number ),
        csr,
        grand_total,
        status,
        notes,
        approved_at,
        rejected_at,
        suppliers ( id, name ),
        invoices ( id, invoice_number, file_url ),
        employees!received_by ( id, full_name, employee_code ),
        approver:employees!girns_approved_by_fkey ( id, full_name, employee_code ),
        rejecter:employees!girns_rejected_by_fkey ( id, full_name, employee_code )
      `)
      .eq('id', id)
      .maybeSingle();

    if (girnError) throw girnError;
    if (!girn) return res.status(404).json({ error: 'GIRN not found' });

    const { data: items, error: itemsError } = await supabase
      .from('girn_items')
      .select('*')
      .eq('girn_id', id)
      .order('id', { ascending: true });

    if (itemsError) throw itemsError;

    const itemIds = (items || []).map((i) => i.id);
    const inspectionsByItem = await loadInspectionsForItems(itemIds);

    const masterRecordIds = (items || [])
      .map((i) => i.master_record_id || i.raw_material_id)
      .filter(Boolean);

    let masterLabelMap = {};
    if (masterRecordIds.length > 0) {
      const { data: lookupRows, error: lookupError } = await supabase
        .from('v_master_lookup')
        .select('record_id, label, master_slug')
        .in('record_id', masterRecordIds);

      if (lookupError) throw lookupError;
      masterLabelMap = Object.fromEntries(
        (lookupRows || []).map((row) => [row.record_id, { label: row.label, master_slug: row.master_slug }])
      );
    }

    const itemsWithLogs = (items || []).map((item) => {
      const recordId = item.master_record_id || item.raw_material_id;
      const lookup = masterLabelMap[recordId] || {};
      return {
        ...item,
        master_record_label: lookup.label ?? null,
        raw_material_label: lookup.label ?? null,
        inspection: inspectionsByItem[item.id] || null,
      };
    });

    return res.json({
      girn: {
        ...girn,
        supplier_id: girn.suppliers?.id ?? null,
        supplier_name: girn.suppliers?.name ?? null,
        invoice_number: girn.invoices?.invoice_number ?? null,
        invoice_file_url: girn.invoices?.file_url ?? null,
        purchase_order_id: girn.purchase_order_id ?? girn.purchase_orders?.id ?? null,
        purchase_order_number: girn.purchase_orders?.po_number ?? null,
        received_by_name: girn.employees?.full_name ?? null,
        received_by_code: girn.employees?.employee_code ?? null,
        approver_name: girn.approver?.full_name ?? null,
        approver_code: girn.approver?.employee_code ?? null,
        rejecter_name: girn.rejecter?.full_name ?? null,
        rejecter_code: girn.rejecter?.employee_code ?? null,
        items: itemsWithLogs,
      },
    });
  } catch (err) {
    console.error('GIRN detail error:', err);
    return res.status(500).json({ error: 'Unable to load GIRN' });
  }
});

// ─── UPDATE ────────────────────────────────────────────────────────────────────
router.put('/:id', verifyEmployeeAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('girns')
      .select('id, status')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ error: 'GIRN not found' });
    if (existing.status !== 'draft') {
      return res.status(409).json({ error: 'Only draft GIRNs can be edited' });
    }

    const {
      invoice_id,
      supplier_id,
      supplier_name,
      supplier_gstin,
      supplier_state,
      supplier_billing_address,
      received_by,
      po_reference,
      received_date,
      csr,
      notes,
      items = [],
    } = req.body;

    const resolvedSupplierId = supplier_id
      ? supplier_id
      : await resolveGirnSupplier(req.body);

    if (!resolvedSupplierId) {
      return res.status(400).json({ error: 'Unable to resolve supplier from the provided details' });
    }

    if (items.length === 0) {
      return res.status(400).json({ error: 'At least one line item is required' });
    }

    for (const item of items) {
      const validationError = validateGirnItem(item);
      if (validationError) {
        return res.status(400).json({ error: validationError });
      }
    }

    const resolvedItems = await resolveGirnItems(items);

    const grandTotal = resolvedItems.reduce((sum, item) => {
      return sum + (parseFloat(item.total_amount) || 0);
    }, 0);

    const { data: updatedGirn, error: updateError } = await supabase
      .from('girns')
      .update({
        supplier_id: resolvedSupplierId,
        invoice_id: invoice_id ?? null,
        received_by: received_by || undefined,
        po_reference: po_reference ?? null,
        received_date: received_date || undefined,
        csr: csr ?? null,
        notes: notes ?? null,
        grand_total: grandTotal,
      })
      .eq('id', id)
      .select()
      .single();

    if (updateError) throw updateError;

    try {
      const { linkPoInvoiceFromGirn } = require('../services/purchaseOrderEngine');
      await linkPoInvoiceFromGirn(updatedGirn.id);
    } catch (linkErr) {
      console.error('Link PO invoice from GIRN update failed:', linkErr.message);
    }

    // Replace items — delete existing, re-insert
    const { error: deleteError } = await supabase
      .from('girn_items')
      .delete()
      .eq('girn_id', id);

    if (deleteError) throw deleteError;

    if (resolvedItems.length > 0) {
      const itemRows = resolvedItems.map((item) => mapItemToDbRow(id, item));

      const { error: insertError } = await supabase
        .from('girn_items')
        .insert(itemRows);

      if (insertError) throw insertError;
    }

    emitGirnUpdated({ girnId: updatedGirn.id, action: 'updated', status: updatedGirn.status });

    return res.json({ message: 'GIRN updated successfully', girn: updatedGirn });
  } catch (err) {
    console.error('GIRN update error:', err);
    const isClientError =
      err.message?.includes('RM ID') ||
      err.message?.includes('raw material') ||
      err.message?.includes('RM Code') ||
      err.message?.includes('Supplier') ||
      err.message?.includes('line item') ||
      err.message?.includes('Master') ||
      err.message?.includes('existing');
    return res.status(isClientError ? 400 : 500).json({
      error: isClientError ? err.message : 'Unable to update GIRN',
    });
  }
});

// ─── SUBMIT FOR INSPECTION ─────────────────────────────────────────────────────
router.post('/:id/submit', verifyEmployeeAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('girns')
      .select('id, status, source')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ error: 'GIRN not found' });
    if (existing.status !== 'draft') {
      return res.status(409).json({ error: 'Only draft GIRNs can be submitted' });
    }

    const { data: girnItems, error: itemsError } = await supabase
      .from('girn_items')
      .select('item_category')
      .eq('girn_id', id);

    if (itemsError) throw itemsError;

    if (!girnNeedsInspection(girnItems || [])) {
      const { data: fullItems } = await supabase
        .from('girn_items')
        .select('*')
        .eq('girn_id', id);

      const skipStock = existing.source === 'outsource_return';
      let stockUpdates = [];
      let ledgerIds = [];
      if (!skipStock) {
        const stock = await applyStockForGirn(id, fullItems || []);
        stockUpdates = stock.stockUpdates;
        ledgerIds = stock.ledgerIds;
      }

      try {
        const now = new Date().toISOString();
        const { data: approved, error: approveError } = await supabase
          .from('girns')
          .update({
            status: 'approved',
            approved_by: req.user?.sub || null,
            approved_at: now,
            rejected_by: null,
            rejected_at: null,
          })
          .eq('id', id)
          .select()
          .single();

        if (approveError) throw approveError;
        emitGirnUpdated({ girnId: id, action: 'approved', status: 'approved' });
        if (!skipStock) {
          emitInventoryUpdated({ action: 'girn_approved', girnId: id });
        }
        await postGirnApprovedHooks(id);
        await notifyGirnApproved(id, { auto: true }).catch((e) =>
          console.error('GIRN approved notification failed:', e.message)
        );
        return res.json({ message: 'GIRN approved (no inspection required)', girn: approved });
      } catch (approveErr) {
        await rollbackStock(stockUpdates, ledgerIds);
        throw approveErr;
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from('girns')
      .update({ status: 'pending_inspection' })
      .eq('id', id)
      .select()
      .single();

    if (updateError) throw updateError;

    emitGirnUpdated({ girnId: id, action: 'submitted', status: 'pending_inspection' });

    return res.json({ message: 'GIRN submitted for inspection', girn: updated });
  } catch (err) {
    console.error('GIRN submit error:', err);
    return res.status(500).json({ error: 'Unable to submit GIRN' });
  }
});

// ─── APPROVE ───────────────────────────────────────────────────────────────────
router.post('/:id/approve', verifyEmployeeAuth, async (req, res) => {
  const { id } = req.params;

  try {
    if (!canReviewGirn(req.user)) {
      return res.status(403).json({ error: 'Only admins or supervisors can approve/reject GIRNs' });
    }

    const result = await approvePendingGirn({
      girnId: id,
      approvedBy: req.user?.sub || null,
      auto: false,
    });

    return res.json({
      message: result.message,
      girn: result.girn,
    });
  } catch (err) {
    console.error('GIRN approve error — rolling back:', err);
    const status = err.status || 500;
    return res.status(status).json({ error: err.message || 'Unable to approve GIRN' });
  }
});

// ─── REJECT ────────────────────────────────────────────────────────────────────
router.post('/:id/reject', verifyEmployeeAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { notes } = req.body;

    if (!canReviewGirn(req.user)) {
      return res.status(403).json({ error: 'Only admins or supervisors can approve/reject GIRNs' });
    }

    const { data: existing, error: fetchError } = await supabase
      .from('girns')
      .select('id, status')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!existing) return res.status(404).json({ error: 'GIRN not found' });
    if (existing.status !== 'pending_inspection') {
      return res.status(409).json({ error: 'Only GIRNs pending inspection can be rejected' });
    }

    const now = new Date().toISOString();
    const updatePayload = {
      status: 'rejected',
      rejected_by: req.user?.sub || null,
      rejected_at: now,
      approved_by: null,
      approved_at: null,
    };
    if (notes) updatePayload.notes = notes;

    const { data: rejected, error: updateError } = await supabase
      .from('girns')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (updateError) throw updateError;

    await dismissGirnReadyNotification(id).catch((e) =>
      console.error('Dismiss GIRN ready notification failed:', e.message)
    );

    emitGirnUpdated({ girnId: id, action: 'rejected', status: 'rejected' });

    return res.json({ message: 'GIRN rejected', girn: rejected });
  } catch (err) {
    console.error('GIRN reject error:', err);
    return res.status(500).json({ error: 'Unable to reject GIRN' });
  }
});

module.exports = router;
