import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams, Link, useLocation } from 'react-router-dom';
import api from '../api/client';
import { mediaUrl } from '../utils/mediaUrl';
import { useAuth } from '../auth/authContext';
import { appAlert } from '../components/dialog';
import {
  AlertBanner,
  EmptyState,
  PageHeader,
  SkeletonList,
  StatusBadge,
} from '../components/mes';
import { Check, ClipboardList, FileText, Plus, Trash2 } from 'lucide-react';
import EmployeeSelect from './EmployeeSelect';
import GIRNInvoiceUpload from './GIRNInvoiceUpload';
import MasterItemSelect from './MasterItemSelect';
import { CATEGORY_OPTIONS, getCategoryConfig } from './girnCategoryConfig';
import DateInput from '../components/mes/DateInput';

const STEPS = [
  { id: 1, title: 'Scan invoice', hint: 'Confirm receiver and upload' },
  { id: 2, title: 'Review & register', hint: 'Correct fields, link items, save' },
];

const EMPTY_ITEM = {
  item_category: 'raw_material',
  master_record_id: null,
  master_record_label: '',
  raw_material_id: null,
  raw_material_label: '',
  item_code: '',
  item_description: '',
  quantity_type: 'kg',
  rm_id: '',
  rm_code: '',
  grade: '',
  inventory_number: '',
  unit: '',
  quantity: '',
  unit_rate: '',
  vat_percentage: '',
  amount: '',
  vat_amount: '',
  total_amount: '',
  match_confidence: '',
  purchase_order_line_id: null,
};

function toNumber(value) {
  const number = parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

function calcItem(item) {
  const quantity = toNumber(item.quantity);
  const unitRate = toNumber(item.unit_rate);
  const vatPercentage = toNumber(item.vat_percentage);
  const amount = quantity * unitRate;
  const vatAmount = amount * (vatPercentage / 100);
  const totalAmount = amount + vatAmount;

  return {
    ...item,
    amount: amount.toFixed(2),
    vat_amount: vatAmount.toFixed(2),
    total_amount: totalAmount.toFixed(2),
  };
}

function fmt(value) {
  const number = parseFloat(value);
  return Number.isFinite(number)
    ? number.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '0.00';
}

function normalizeDraftItems(items = []) {
  if (!items.length) return [{ ...EMPTY_ITEM }];
  return items.map((item) => calcItem({ ...EMPTY_ITEM, ...item }));
}

function ReqMark() {
  return <span className="required-mark">*</span>;
}

function itemNeedsLink(item) {
  const cat = item.item_category || 'raw_material';
  if (cat === 'other') return false;
  return !(item.master_record_id || item.raw_material_id);
}

function itemIsReady(item) {
  if (toNumber(item.quantity) <= 0) return false;
  if (item.item_category === 'other') {
    return Boolean(String(item.item_description || '').trim());
  }
  return Boolean(item.master_record_id || item.raw_material_id);
}

function registerBlockers({ header, items }) {
  const blockers = [];
  if (!(header.supplier_id || String(header.supplier_name || '').trim())) {
    blockers.push('Supplier required');
  }
  if (!header.received_by) blockers.push('Receiver required');
  if (!header.received_date) blockers.push('Received date required');
  if (!items.length) blockers.push('Add at least one line');
  const unlinked = items.filter(itemNeedsLink).length;
  if (unlinked) blockers.push(`${unlinked} line${unlinked === 1 ? ' needs' : 's need'} master link`);
  const badQty = items.filter((item) => toNumber(item.quantity) <= 0).length;
  if (badQty) blockers.push(`${badQty} line${badQty === 1 ? ' needs' : 's need'} quantity`);
  const otherMissing = items.filter(
    (item) =>
      item.item_category === 'other' && !String(item.item_description || '').trim()
  ).length;
  if (otherMissing) blockers.push(`${otherMissing} Other line${otherMissing === 1 ? ' needs' : 's need'} description`);
  return blockers;
}

function ReceivedByField({ employees, header, user, onReceivedByChange }) {
  const [overrideEmployee, setOverrideEmployee] = useState(false);
  const selectedEmployee = employees.find((e) => String(e.id) === String(header.received_by));
  const fullName = selectedEmployee?.full_name || user?.name || '';
  const empCode = selectedEmployee?.employee_code || user?.code || '';
  const employeeLabel = fullName
    ? `${fullName}${empCode ? ` (${empCode})` : ''}`
    : 'Select employee';
  const initials =
    fullName
      .split(' ')
      .filter(Boolean)
      .map((n) => n[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?';

  return (
    <div className="girn-edit-field">
      <span className="girn-edit-field-label">Received by<ReqMark /></span>
      {!overrideEmployee ? (
        <div className="girn-review-received-row">
          <div className="girn-receiver-chip">
            <div className="sidebar-avatar">{initials}</div>
            <span>{employeeLabel}</span>
          </div>
          <button
            type="button"
            className="mes-btn mes-btn-secondary mes-btn-sm"
            onClick={() => setOverrideEmployee(true)}
          >
            Change
          </button>
        </div>
      ) : (
        <EmployeeSelect value={header.received_by} onChange={onReceivedByChange} />
      )}
    </div>
  );
}

function buildOutsourceComponentItem(shipment, invoiceData = null) {
  const qty = toNumber(shipment?.sent_qty_total);
  const baseAmt = toNumber(invoiceData?.base_amount);
  const taxAmt = toNumber(invoiceData?.tax_amount);
  const totalAmt = toNumber(invoiceData?.total_amount);

  let unitRate = '';
  let vatPct = '';
  if (qty > 0 && baseAmt > 0) {
    unitRate = (baseAmt / qty).toFixed(4).replace(/\.?0+$/, '');
    if (taxAmt > 0) {
      vatPct = ((taxAmt / baseAmt) * 100).toFixed(2).replace(/\.?0+$/, '');
    }
  } else if (qty > 0 && totalAmt > 0) {
    unitRate = (totalAmt / qty).toFixed(4).replace(/\.?0+$/, '');
  }

  return calcItem({
    ...EMPTY_ITEM,
    item_category: 'component',
    quantity_type: 'number',
    unit: 'nos',
    master_record_id: shipment?.master_record_id || null,
    master_record_label: shipment?.component_label || '',
    item_description: shipment?.component_label || '',
    quantity: shipment?.sent_qty_total ? String(shipment.sent_qty_total) : '',
    unit_rate: unitRate,
    vat_percentage: vatPct,
  });
}

function GirnReviewHeader({
  invoice,
  header,
  suppliers,
  employees,
  user,
  supplierLocked,
  isOutsourceReturn,
  outsourceShipment,
  onChange,
  onSupplierSelect,
  onReceivedByChange,
}) {
  const [supplierOpen, setSupplierOpen] = useState(!header.supplier_id && !supplierLocked);
  const supplierName = header.supplier_name || invoice?.suppliers?.name || 'Set supplier';

  return (
    <section className="mes-card girn-edit-card">
      <div className="girn-edit-header-top">
        <div>
          <h2 className="girn-edit-supplier-title">{supplierName}</h2>
          <div className="girn-edit-meta-row">
            {invoice?.invoice_number ? (
              <span>Invoice <strong>{invoice.invoice_number}</strong></span>
            ) : null}
            {header.supplier_gstin ? <span>· GSTIN {header.supplier_gstin}</span> : null}
            {header.purchase_order_id ? (
              <Link
                to={`/purchase-orders/${header.purchase_order_id}`}
                className="mes-btn mes-btn-secondary mes-btn-sm"
              >
                <ClipboardList size={14} />
                {header.po_reference || 'Open PO'}
              </Link>
            ) : null}
            {isOutsourceReturn ? (
              <span className="invoice-soft-tag is-muted">
                Outsourcing GIRN{outsourceShipment?.shipment_number ? ` · ${outsourceShipment.shipment_number}` : ''}
              </span>
            ) : null}
            {invoice?.file_url ? (
              <a
                href={mediaUrl(invoice.file_url)}
                target="_blank"
                rel="noreferrer"
                className="mes-btn mes-btn-secondary mes-btn-sm"
              >
                <FileText size={14} />
                View scan
              </a>
            ) : null}
            {!supplierLocked ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary mes-btn-sm"
                onClick={() => setSupplierOpen((v) => !v)}
              >
                {supplierOpen ? 'Done' : 'Change supplier'}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {supplierOpen && !supplierLocked ? (
        <>
          <hr className="girn-edit-divider" />
          <div className="girn-edit-receipt-grid">
            <label className="girn-edit-field">
              <span className="girn-edit-field-label">Supplier name<ReqMark /></span>
              <input
                type="text"
                name="supplier_name"
                value={header.supplier_name || ''}
                onChange={onChange}
                required={!header.supplier_id}
                disabled={Boolean(header.supplier_id)}
              />
            </label>
            <label className="girn-edit-field">
              <span className="girn-edit-field-label">GSTIN</span>
              <input
                type="text"
                name="supplier_gstin"
                value={header.supplier_gstin || ''}
                onChange={onChange}
                disabled={Boolean(header.supplier_id)}
              />
            </label>
            <label className="girn-edit-field">
              <span className="girn-edit-field-label">Link existing supplier</span>
              <select
                name="supplier_id"
                value={header.supplier_id}
                onChange={onSupplierSelect}
              >
                <option value="">Create from details above</option>
                {suppliers.map((supplier) => (
                  <option key={supplier.id} value={supplier.id}>
                    {supplier.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </>
      ) : null}

      <hr className="girn-edit-divider" />

      <div className="girn-edit-receipt-grid girn-edit-receipt-grid-2">
        <label className="girn-edit-field">
          <span className="girn-edit-field-label">Received date<ReqMark /></span>
          <DateInput
            className="date-bar"
            name="received_date"
            value={header.received_date}
            onChange={onChange}
            required
          />
        </label>

        <ReceivedByField
          employees={employees}
          header={header}
          user={user}
          onReceivedByChange={onReceivedByChange}
        />
      </div>
    </section>
  );
}

function GirnLineTable({
  items,
  isOutsourceReturn,
  outsourceShipment,
  onItemChange,
  onMeasureChange,
  onMasterSelect,
  onCategoryChange,
  onAddItem,
  onRemoveItem,
}) {
  const readyCount = items.filter(itemIsReady).length;
  const blocked = items.length - readyCount;

  const qtySummary = useMemo(() => {
    let kg = 0;
    let nos = 0;
    for (const item of items) {
      const q = toNumber(item.quantity);
      if (q <= 0) continue;
      const isKg = item.quantity_type === 'kg' || String(item.unit || '').toLowerCase() === 'kg';
      if (isKg) kg += q;
      else nos += q;
    }
    const parts = [];
    if (kg > 0) parts.push(`${kg.toLocaleString('en-IN', { maximumFractionDigits: 3 })} kg`);
    if (nos > 0) parts.push(`${nos.toLocaleString('en-IN', { maximumFractionDigits: 3 })} nos`);
    return parts.join(' · ') || '—';
  }, [items]);

  return (
    <section className="mes-card girn-edit-card">
      <div className="girn-edit-table-head">
        <h3 className="girn-edit-section-title">Line items</h3>
        <div className="girn-edit-head-actions">
          <StatusBadge status={blocked ? 'ready' : 'completed'}>
            {readyCount}/{items.length} ready
          </StatusBadge>
          {!isOutsourceReturn ? (
            <button
              type="button"
              className="mes-btn mes-btn-secondary mes-btn-sm"
              onClick={onAddItem}
            >
              <Plus size={14} />
              Add line
            </button>
          ) : null}
        </div>
      </div>

      {blocked > 0 ? (
        <AlertBanner tone="amber">
          {blocked} line{blocked === 1 ? ' needs' : 's need'} a linked master item or quantity.
        </AlertBanner>
      ) : null}

      {items.length === 0 ? (
        <EmptyState title="No line items" description="Add a line item to register this GIRN." />
      ) : (
        <div className="girn-edit-table-wrap">
          <table className="girn-edit-table">
            <thead>
              <tr>
                <th className="col-sno">#</th>
                <th className="girn-edit-col-line">Item</th>
                <th className="girn-edit-col-cat">Category</th>
                <th className="girn-edit-col-master">
                  {isOutsourceReturn ? 'Component (auto-linked)' : 'Linked master (stock)'}
                </th>
                <th className="girn-edit-col-qty is-num">Qty</th>
                <th className="girn-edit-col-measure">Measure</th>
                {!isOutsourceReturn ? <th className="girn-edit-col-act" aria-label="Actions" /> : null}
              </tr>
            </thead>
            <tbody>
              {items.map((item, idx) => {
                const category = item.item_category || 'raw_material';
                const cfg = getCategoryConfig(category);
                const isOther = category === 'other';
                const linked = Boolean(item.master_record_id || item.raw_material_id);
                const ready = itemIsReady(item);
                const autoLockedComponent =
                  isOutsourceReturn && Boolean(outsourceShipment?.master_record_id);
                const measureValue =
                  item.quantity_type === 'kg' || String(item.unit || '').toLowerCase() === 'kg'
                    ? 'kg'
                    : 'number';

                return (
                  <tr key={idx} className={!ready ? 'is-blocked' : undefined}>
                    <td className="col-sno">{idx + 1}</td>
                    <td className="girn-edit-col-line">
                      <input
                        type="text"
                        className="invoice-recheck-input"
                        value={item.item_description || item.rm_code || ''}
                        onChange={(e) => onItemChange(idx, 'item_description', e.target.value)}
                        placeholder="Item description"
                        aria-label={`Line ${idx + 1} description`}
                      />
                    </td>
                    <td className="girn-edit-col-cat">
                      {isOutsourceReturn ? (
                        <span className="invoice-soft-tag is-muted">Component</span>
                      ) : (
                        <select
                          className="invoice-recheck-select"
                          value={category}
                          onChange={(e) => onCategoryChange(idx, e.target.value)}
                          aria-label={`Line ${idx + 1} category`}
                        >
                          {CATEGORY_OPTIONS.filter((opt) => opt.value !== 'component').map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td className="girn-edit-col-master">
                      {autoLockedComponent ? (
                        <div className="girn-edit-auto-chip">
                          <span>{item.master_record_label || outsourceShipment.component_label || 'Component'}</span>
                        </div>
                      ) : !isOther && cfg.masterSlug ? (
                        <div>
                          <MasterItemSelect
                            key={`${idx}-${category}-${cfg.masterSlug}`}
                            masterSlug={cfg.masterSlug}
                            category={category}
                            value={item.master_record_id || item.raw_material_id}
                            label={item.master_record_label || item.raw_material_label}
                            onChange={(mapped) => onMasterSelect(idx, mapped)}
                          />
                          {!linked ? (
                            <div className="girn-edit-cell-hint">
                              Link {cfg.label.toLowerCase()} to track stock
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <span className="muted">Not stocked</span>
                      )}
                    </td>
                    <td className="girn-edit-col-qty">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        className="invoice-recheck-input invoice-recheck-input-num"
                        value={item.quantity}
                        onChange={(e) => onItemChange(idx, 'quantity', e.target.value)}
                        aria-label={`Line ${idx + 1} quantity`}
                      />
                    </td>
                    <td className="girn-edit-col-measure">
                      <select
                        className="invoice-recheck-select"
                        value={measureValue}
                        onChange={(e) => onMeasureChange(idx, e.target.value)}
                        aria-label={`Line ${idx + 1} stock measure`}
                      >
                        <option value="kg">kg</option>
                        <option value="number">nos</option>
                      </select>
                    </td>
                    {!isOutsourceReturn ? (
                      <td className="girn-edit-col-act">
                        {items.length > 1 ? (
                          <button
                            type="button"
                            className="mes-btn mes-btn-secondary mes-btn-sm"
                            onClick={() => onRemoveItem(idx)}
                            aria-label={`Remove line ${idx + 1}`}
                            title="Remove line"
                          >
                            <Trash2 size={14} />
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="girn-edit-table-footer">
            <span>
              {items.length} line{items.length === 1 ? '' : 's'}
            </span>
            <strong>Total received: {qtySummary}</strong>
          </div>
        </div>
      )}
    </section>
  );
}

function ReviewActions({
  canRegister,
  submitting,
  blockers,
  isOutsourceReturn,
  invoiceReviewConfirmed,
  onBack,
  onCancel,
  onRegister,
  onRegisterAndSubmit,
}) {
  return (
    <div className="girn-review-sticky-actions">
      {blockers.length ? (
        <p className="girn-review-blocker-hint">{blockers[0]}</p>
      ) : (
        <p className="girn-review-ready-hint">
          <Check size={14} strokeWidth={3} />
          Ready to register
        </p>
      )}
      <div className="girn-review-actions">
        <button
          type="button"
          className="mes-btn mes-btn-secondary"
          onClick={onBack}
          disabled={submitting || invoiceReviewConfirmed}
        >
          Back
        </button>
        <div className="girn-review-actions-end">
          <button
            type="button"
            className="mes-btn mes-btn-secondary"
            disabled={submitting}
            onClick={onCancel}
          >
            Cancel
          </button>
          {!isOutsourceReturn ? (
            <>
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                disabled={!canRegister || submitting}
                onClick={() => onRegister(false)}
              >
                {submitting ? 'Registering…' : 'Save draft'}
              </button>
              <button
                type="button"
                className="mes-btn mes-btn-primary"
                disabled={!canRegister || submitting}
                onClick={() => onRegisterAndSubmit(true)}
              >
                {submitting ? 'Submitting…' : 'Register & submit'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="mes-btn mes-btn-primary"
              disabled={!canRegister || submitting}
              onClick={() => onRegister(false)}
            >
              {submitting ? 'Registering…' : 'Register Outsource GIRN'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CreateGIRNPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
  const outsourceShipmentId = searchParams.get('outsource_shipment_id') || '';
  const querySupplierId = searchParams.get('supplier_id') || '';
  const queryPoReference = searchParams.get('po_reference') || '';
  const purchaseOrderId = searchParams.get('purchase_order_id') || '';
  const invoiceIdFromQuery = searchParams.get('invoice_id') || '';
  const reviewedFlag = searchParams.get('reviewed') || '';
  const isOutsourceReturn = Boolean(outsourceShipmentId);

  const directToReview =
    Boolean(invoiceIdFromQuery && reviewedFlag === '1') ||
    Boolean(purchaseOrderId && !isOutsourceReturn);

  const [suppliers, setSuppliers] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [invoice, setInvoice] = useState(null);
  const [invoiceReviewConfirmed, setInvoiceReviewConfirmed] = useState(false);
  const [step, setStep] = useState(directToReview ? 2 : 1);
  const [loadingDraft, setLoadingDraft] = useState(
    Boolean(invoiceIdFromQuery && reviewedFlag === '1' && !location.state?.invoice)
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [outsourceShipment, setOutsourceShipment] = useState(null);
  const [supplierLocked, setSupplierLocked] = useState(false);
  const [header, setHeader] = useState({
    invoice_id: '',
    supplier_id: querySupplierId || '',
    supplier_name: '',
    supplier_gstin: '',
    po_reference: queryPoReference || '',
    received_date: new Date().toISOString().slice(0, 10),
    received_by: '',
    csr: '',
    notes: '',
    outsource_shipment_id: outsourceShipmentId || '',
    purchase_order_id: purchaseOrderId || '',
  });
  const [items, setItems] = useState([{ ...EMPTY_ITEM }]);
  const reviewLoadedRef = useRef(false);
  const outsourceShipmentRef = useRef(null);
  const invoiceRef = useRef(null);

  const reviewReturnPath = useMemo(() => {
    const params = new URLSearchParams(searchParams);
    params.delete('invoice_id');
    params.delete('reviewed');
    const qs = params.toString();
    return qs ? `/girn/create?${qs}` : '/girn/create';
  }, [searchParams]);

  function applyReviewConfirmed(invoiceData, draftGirn = {}) {
    invoiceRef.current = invoiceData;
    setInvoice(invoiceData);
    setInvoiceReviewConfirmed(true);
    setSupplierLocked(Boolean(draftGirn.supplier_id || invoiceData?.supplier_id));
    setHeader((prev) => ({
      ...prev,
      invoice_id: draftGirn.invoice_id || invoiceData?.id || prev.invoice_id,
      supplier_id: draftGirn.supplier_id || invoiceData?.supplier_id || prev.supplier_id,
      supplier_name: draftGirn.supplier_name || invoiceData?.suppliers?.name || prev.supplier_name,
      supplier_gstin: draftGirn.supplier_gstin || prev.supplier_gstin,
      po_reference: prev.po_reference || draftGirn.po_reference || '',
      received_date: draftGirn.received_date || prev.received_date,
      received_by: user?.id || draftGirn.received_by || prev.received_by,
      csr: draftGirn.csr || prev.csr,
      notes: draftGirn.notes || prev.notes,
      outsource_shipment_id: prev.outsource_shipment_id || outsourceShipmentId || '',
      purchase_order_id: prev.purchase_order_id || purchaseOrderId || '',
    }));

    // Outsource GIRN: always automatically take the Component record from the outsource shipment.
    if (isOutsourceReturn && outsourceShipmentRef.current?.master_record_id) {
      setItems([buildOutsourceComponentItem(outsourceShipmentRef.current, invoiceData)]);
      setStep(2);
      return;
    }

    const expType = String(invoiceData?.suppliers?.tally_expense_ledger_type || '').trim();
    const supplierDefaultCategory =
      expType === 'raw_material'
        ? 'raw_material'
        : expType === 'spares_and_tools'
          ? 'tool'
          : expType === 'consumable'
            ? 'oil'
            : null;

    const resolveCategory = (rawCategory) => {
      if (rawCategory && rawCategory !== 'other') return rawCategory;
      return supplierDefaultCategory || rawCategory || 'raw_material';
    };

    if (draftGirn.items?.length) {
      setItems(
        normalizeDraftItems(
          draftGirn.items.map((item) => {
            const cat = resolveCategory(item.item_category);
            const cfg = getCategoryConfig(cat);
            return {
              ...item,
              item_category: cat,
              quantity_type: item.quantity_type || cfg.quantityType,
              unit: item.unit || (cfg.quantityType === 'kg' ? 'kg' : 'nos'),
            };
          })
        )
      );
    } else if (invoiceData?.line_items?.length) {
      setItems(
        normalizeDraftItems(
          invoiceData.line_items.map((line) => {
            const cat = resolveCategory(line.item_category);
            const cfg = getCategoryConfig(cat);
            return {
              item_category: cat,
              quantity_type: cfg.quantityType,
              unit: line.unit || (cfg.quantityType === 'kg' ? 'kg' : 'nos'),
              master_record_id: line.master_record_id,
              master_record_label: line.master_record_label,
              item_description: line.scanned_description || line.description,
              quantity: line.quantity,
              unit_rate: line.unit_price,
              total_amount: line.total,
            };
          })
        )
      );
    }
    setStep(2);
  }

  useEffect(() => {
    if (reviewLoadedRef.current) return;

    const state = location.state;
    // Only continue GIRN register after the invoice editor was explicitly confirmed.
    if (state?.invoice?.review_status === 'confirmed') {
      reviewLoadedRef.current = true;
      applyReviewConfirmed(state.invoice, state.draft_girn || {});
      return;
    }

    if (state?.invoice && reviewedFlag === '1' && state.invoice.review_status !== 'confirmed') {
      navigate(
        `/invoices/${state.invoice.id || invoiceIdFromQuery}/review?context=girn&return=${encodeURIComponent(reviewReturnPath)}`,
        { replace: true }
      );
      return;
    }

    if (!invoiceIdFromQuery || reviewedFlag !== '1' || state?.invoice) return;

    let cancelled = false;
    setLoadingDraft(true);
    (async () => {
      try {
        const mode = isOutsourceReturn ? 'outsource' : 'standard';
        const { data } = await api.get(
          `/girn/draft-from-invoice/${encodeURIComponent(invoiceIdFromQuery)}?mode=${mode}`
        );
        if (cancelled || !data.invoice) return;
        reviewLoadedRef.current = true;
        applyReviewConfirmed(data.invoice, data.draft_girn || {});
      } catch (err) {
        if (cancelled) return;
        const status = err.response?.status;
        if (status === 422 || status === 409) {
          setError(err.response?.data?.error || 'Unable to register GIRN for this invoice.');
          return;
        }
        try {
          const { data } = await api.get(`/invoices/${invoiceIdFromQuery}`);
          if (cancelled || !data.invoice) return;
          if (data.invoice.review_status !== 'confirmed') {
            navigate(
              `/invoices/${invoiceIdFromQuery}/review?context=girn&return=${encodeURIComponent(reviewReturnPath)}`,
              { replace: true }
            );
            return;
          }
          reviewLoadedRef.current = true;
          applyReviewConfirmed(data.invoice, {});
        } catch (fallbackErr) {
          if (!cancelled) {
            setError(fallbackErr.response?.data?.error || 'Unable to load confirmed invoice.');
          }
        }
      } finally {
        if (!cancelled) setLoadingDraft(false);
      }
    })();

    return () => { cancelled = true; };
  }, [location.state, invoiceIdFromQuery, reviewedFlag, navigate, reviewReturnPath]);

  useEffect(() => {
    api.get('/suppliers').then(({ data }) => setSuppliers(data.suppliers || []));
    api.get('/employees').then(({ data }) => setEmployees(data.employees || []));
  }, []);

  useEffect(() => {
    if (!purchaseOrderId || isOutsourceReturn) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get(`/purchase-orders/${purchaseOrderId}/girn-draft`);
        const draft = data.draft;
        if (cancelled || !draft) return;
        setSupplierLocked(true);
        setHeader((prev) => ({
          ...prev,
          purchase_order_id: draft.purchase_order_id,
          supplier_id: draft.supplier_id || prev.supplier_id,
          supplier_name: draft.supplier_name || prev.supplier_name,
          supplier_gstin: draft.supplier_gstin || prev.supplier_gstin,
          po_reference: draft.po_reference || prev.po_reference,
          received_date: draft.received_date || prev.received_date,
        }));
        if (draft.items?.length) {
          setItems(normalizeDraftItems(draft.items));
        }
        setStep(2);
      } catch (err) {
        if (!cancelled) {
          setError(err.response?.data?.error || 'Unable to load PO for GIRN.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [purchaseOrderId, isOutsourceReturn]);

  useEffect(() => {
    if (!outsourceShipmentId) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get(`/production/outsource/shipments/${outsourceShipmentId}`);
        const shipment = data.shipment;
        if (cancelled || !shipment) return;
        outsourceShipmentRef.current = shipment;
        setOutsourceShipment(shipment);
        setSupplierLocked(!!shipment.supplier_id);
        setHeader((prev) => ({
          ...prev,
          outsource_shipment_id: shipment.id,
          supplier_id: shipment.supplier_id || prev.supplier_id || querySupplierId,
          supplier_name: shipment.supplier_name || prev.supplier_name,
          po_reference: shipment.shipment_number || queryPoReference || prev.po_reference,
        }));
        if (shipment.master_record_id || shipment.sent_qty_total) {
          setItems([buildOutsourceComponentItem(shipment, invoiceRef.current)]);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err.response?.data?.error || 'Unable to load outsource shipment.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [outsourceShipmentId, querySupplierId, queryPoReference]);

  useEffect(() => {
    if (user?.id && !header.received_by) {
      setHeader((prev) => ({ ...prev, received_by: user.id }));
    }
  }, [user, header.received_by]);

  const selectedEmployee = useMemo(
    () => employees.find((employee) => String(employee.id) === String(header.received_by)),
    [employees, header.received_by]
  );
  const initials = selectedEmployee?.full_name?.split(' ')
      .map((n) => n[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?';

  function handleHeaderChange(event) {
    const { name, value } = event.target;
    setHeader((prev) => ({ ...prev, [name]: value }));
  }

  function handleSupplierSelect(event) {
    if (supplierLocked) return;
    const supplierId = event.target.value;
    if (!supplierId) {
      setHeader((prev) => ({ ...prev, supplier_id: '' }));
      return;
    }

    const supplier = suppliers.find((entry) => String(entry.id) === String(supplierId));
    setHeader((prev) => ({
      ...prev,
      supplier_id: supplierId,
      supplier_name: supplier?.name || prev.supplier_name,
      supplier_gstin: supplier?.GSTIN || prev.supplier_gstin,
    }));
  }

  function handleMasterSelect(idx, mapped) {
    setItems((prev) => {
      const next = [...prev];
      next[idx] = calcItem({
        ...next[idx],
        master_record_id: mapped.master_record_id,
        master_record_label: mapped.master_record_label,
        raw_material_id: mapped.raw_material_id,
        raw_material_label: mapped.raw_material_label,
        item_code: mapped.item_code || mapped.rm_id || next[idx].item_code,
        rm_id: mapped.rm_id || next[idx].rm_id,
        rm_code: mapped.rm_code || next[idx].rm_code,
        item_description: mapped.item_description || mapped.rm_code || next[idx].item_description,
        grade: mapped.grade || next[idx].grade,
        unit: mapped.unit || next[idx].unit,
        inventory_number: mapped.inventory_number || next[idx].inventory_number,
      });
      return next;
    });
  }

  function handleCategoryChange(idx, category) {
    const cfg = getCategoryConfig(category);
    setItems((prev) => {
      const next = [...prev];
      next[idx] = calcItem({
        ...EMPTY_ITEM,
        item_description: next[idx].item_description,
        quantity: next[idx].quantity,
        unit_rate: next[idx].unit_rate,
        vat_percentage: next[idx].vat_percentage,
        item_category: category,
        quantity_type: cfg.quantityType,
        unit: cfg.quantityType === 'kg' ? 'kg' : 'nos',
      });
      return next;
    });
  }

  function handleItemChange(idx, field, value) {
    setItems((prev) => {
      const next = [...prev];
      const item = { ...next[idx], [field]: value };
      next[idx] = calcItem(item);
      return next;
    });
  }

  function handleMeasureChange(idx, measure) {
    const qtyType = measure === 'kg' ? 'kg' : 'number';
    const unit = qtyType === 'kg' ? 'kg' : 'nos';
    setItems((prev) => {
      const next = [...prev];
      next[idx] = calcItem({ ...next[idx], quantity_type: qtyType, unit });
      return next;
    });
  }

  function itemIsValid(item) {
    return itemIsReady(item);
  }

  const canRegister =
    (header.supplier_id || String(header.supplier_name || '').trim()) &&
    header.received_by &&
    header.received_date &&
    items.length > 0 &&
    items.every(itemIsValid);

  const blockers = useMemo(
    () => registerBlockers({ header, items }),
    [header, items]
  );

  const allOilOrOther = items.length > 0 && items.every((item) => {
    const cat = item.item_category || 'raw_material';
    return cat === 'oil' || cat === 'other';
  });

  function addItem() {
    setItems((prev) => [...prev, { ...EMPTY_ITEM }]);
  }

  function removeItem(idx) {
    setItems((prev) => prev.filter((_, itemIdx) => itemIdx !== idx));
  }

  async function registerGirn(submitForInspection = false) {
    setSubmitting(true);
    setError(null);

    try {
      const payload = {
        ...header,
        purchase_order_id: header.purchase_order_id || purchaseOrderId || null,
        outsource_shipment_id: header.outsource_shipment_id || outsourceShipmentId || null,
        auto_approve: allOilOrOther && !submitForInspection && !isOutsourceReturn,
        items: items.map((item) => ({
          item_category: item.item_category || 'raw_material',
          master_record_id: item.master_record_id || item.raw_material_id || null,
          quantity_type: item.quantity_type || getCategoryConfig(item.item_category).quantityType,
          item_code: item.item_code || item.rm_id || null,
          item_description: item.item_description || item.rm_code || null,
          raw_material_id: item.item_category === 'raw_material' ? (item.master_record_id || item.raw_material_id) : null,
          rm_id: item.rm_id || item.item_code || null,
          rm_code: item.rm_code || item.item_description || null,
          grade: item.grade || null,
          inventory_number: item.inventory_number || null,
          unit: item.unit || null,
          quantity: toNumber(item.quantity),
          unit_rate: toNumber(item.unit_rate),
          vat_percentage: toNumber(item.vat_percentage),
          amount: toNumber(item.amount),
          vat_amount: toNumber(item.vat_amount),
          total_amount: toNumber(item.total_amount),
          purchase_order_line_id: item.purchase_order_line_id || null,
        })),
      };

      const { data } = await api.post('/girn', payload);
      const newId = data.girn.id;
      if (submitForInspection && !allOilOrOther && !isOutsourceReturn) {
        await api.post(`/girn/${newId}/submit`);
      }
      if (isOutsourceReturn) {
        await appAlert({
          title: 'Shipment received',
          message:
            data.message ||
            'GIRN registered. Outsource lots have been received and will continue routing.',
          tone: 'success',
        });
        navigate('/production/outsource');
        return;
      }
      navigate(`/girn/${newId}`);
    } catch (err) {
      console.error('GIRN register error:', err);
      setError(err.response?.data?.error || 'Unable to register GIRN.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mes-shell bpo-setup-page girn-setup-page">
      <PageHeader
        eyebrow={isOutsourceReturn ? 'Outsourcing return' : 'Procurement'}
        title={isOutsourceReturn ? 'GIRN — outsource inward' : 'New GIRN'}
        subtitle={null}
      />

      <nav className="bpo-steps" aria-label="GIRN setup steps">
        {STEPS.map((s) => (
          <button
            key={s.id}
            type="button"
            className={`bpo-step${step === s.id ? ' is-active' : ''}${step > s.id ? ' is-done' : ''}`}
            onClick={() => {
              if (s.id < step) setStep(s.id);
            }}
            disabled={s.id > step || submitting}
          >
            <span className="bpo-step-num">
              {step > s.id ? <Check size={14} strokeWidth={3} /> : s.id}
            </span>
            <span className="bpo-step-text">
              <strong>{s.title}</strong>
              <small>{s.hint}</small>
            </span>
          </button>
        ))}
      </nav>

      {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}
      {header.purchase_order_id ? (
        <AlertBanner tone="amber">
          Receiving against{' '}
          <Link to={`/purchase-orders/${header.purchase_order_id}`}>
            {header.po_reference || 'purchase order'}
          </Link>
          . Lines stay linked so receipts roll up on the PO.
        </AlertBanner>
      ) : null}

      {step === 1 ? (
        <section className="card bpo-setup-card">
          <div className="bpo-panel">
            <h2>{isOutsourceReturn ? 'Scan outsource invoice' : 'Scan supplier invoice'}</h2>
            <p className="muted bpo-lead">
              {isOutsourceReturn
                ? 'Upload the Labour Service invoice to register Outsource GIRN.'
                : 'Upload a scanned invoice to register GIRN. For an already-confirmed invoice, open it in '}
              {!isOutsourceReturn ? (
                <Link to="/invoices" className="girn-inline-link">
                  Purchase Invoices
                </Link>
              ) : null}
              {!isOutsourceReturn ? ' and click Register GIRN.' : null}
            </p>

            <div className="bpo-grid-2">
              <div>
                <p className="component-detail-label">Received by</p>
                <div className="bpo-step is-active">
                  <div className="sidebar-avatar">{initials}</div>
                  {selectedEmployee
                    ? `${selectedEmployee.full_name}${selectedEmployee.employee_code ? ` (${selectedEmployee.employee_code})` : ''}`
                    : user?.name
                      ? `${user.name}${user.code ? ` (${user.code})` : ''}`
                      : 'Not selected'}
                </div>
              </div>

              <div>
                <h3 className="girn-review-upload-title">Upload scanned invoice</h3>
                <GIRNInvoiceUpload
                  disabled={!header.received_by}
                  reviewReturnPath={reviewReturnPath}
                />
              </div>
            </div>
          </div>
        </section>
      ) : loadingDraft ? (
        <section className="mes-card girn-edit-card">
          <SkeletonList rows={3} />
        </section>
      ) : (
        <div className="girn-review-step">
          <div className="girn-edit-stack">
            <GirnReviewHeader
              invoice={invoice}
              header={header}
              suppliers={suppliers}
              employees={employees}
              user={user}
              supplierLocked={supplierLocked}
              isOutsourceReturn={isOutsourceReturn}
              outsourceShipment={outsourceShipment}
              onChange={handleHeaderChange}
              onSupplierSelect={handleSupplierSelect}
              onReceivedByChange={(employeeId) =>
                setHeader((prev) => ({ ...prev, received_by: employeeId }))
              }
            />

            <GirnLineTable
              items={items}
              isOutsourceReturn={isOutsourceReturn}
              outsourceShipment={outsourceShipment}
              onItemChange={handleItemChange}
              onMeasureChange={handleMeasureChange}
              onMasterSelect={handleMasterSelect}
              onCategoryChange={handleCategoryChange}
              onAddItem={addItem}
              onRemoveItem={removeItem}
            />
          </div>

          <ReviewActions
            canRegister={canRegister}
            submitting={submitting}
            blockers={blockers}
            isOutsourceReturn={isOutsourceReturn}
            invoiceReviewConfirmed={invoiceReviewConfirmed}
            onBack={() => setStep(1)}
            onCancel={() => navigate(isOutsourceReturn ? '/production/outsource' : '/girn')}
            onRegister={registerGirn}
            onRegisterAndSubmit={registerGirn}
          />
        </div>
      )}
    </main>
  );
}
