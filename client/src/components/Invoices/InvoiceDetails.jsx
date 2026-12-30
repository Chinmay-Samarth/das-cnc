import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  Calendar,
  MapPin,
  Download,
  BadgeCheck,
  Banknote,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import api from "../../api/client";
import { appAlert, appConfirm, appForm } from "../../components/dialog";
import InvoicePdfViewer from "./InvoicePdfViewer";
import { mediaUrl } from "../../utils/mediaUrl";
import { formatDisplayDate, formatDisplayDateTime, toISODateString } from '../../utils/dateFormat';
import { useAuth } from '../../auth/authContext';
import { SkeletonInvoiceDetails } from '../../components/mes';
import { invoiceDocumentType, keepsNamedTaxKinds } from '../../invoices/invoiceFuelLine';
import {
  canRegisterStandardGirn,
  isOutsourcingInvoice,
  supplierExpenseType,
} from '../../invoices/invoiceWorkspace';

const STATUS_STYLES = {
  paid:       { bg: '#f0fdf4', color: '#16a34a', label: 'PAID' },
  due:        { bg: '#fff7ed', color: '#ea580c', label: 'DUE' },
  pending:    { bg: '#fff7ed', color: '#ea580c', label: 'DUE' },
  overdue:    { bg: '#fef2f2', color: '#dc2626', label: 'OVERDUE' },
  extracting: { bg: '#eff6ff', color: '#2563eb', label: 'EXTRACTING' },
  saving:     { bg: '#eff6ff', color: '#2563eb', label: 'PROCESSING' },
  error:      { bg: '#fef2f2', color: '#dc2626', label: 'ERROR' },
};

function todayYmdIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function invoiceDisplayStatus(invoice) {
  const raw = invoice?.status || 'pending';
  if (raw === 'paid') return 'paid';
  if (raw === 'extracting' || raw === 'saving' || raw === 'error') return raw;
  const due = invoice?.due_date ? String(invoice.due_date).slice(0, 10) : '';
  if (due && due < todayYmdIst()) return 'overdue';
  return 'due';
}

const fmt = (val) => isNaN(Number(val)) || val == null
  ? '—'
  : Number(val).toLocaleString('en-IN');

const fmtMoney = (val) => isNaN(Number(val)) || val == null
  ? '—'
  : Number(val).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function toNumberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** InvoiceOCR uses percent (9/18); Mindee used fractions (0.09/0.18). */
function taxRatePercent(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 0 && n <= 1 ? n * 100 : n;
}

function taxRateFraction(rate) {
  const pct = taxRatePercent(rate);
  return pct == null ? null : pct / 100;
}

function taxLineAmount(tax, baseAmount) {
  const amount = Number(tax?.amount);
  if (Number.isFinite(amount) && amount !== 0) return amount;
  const base = Number(tax?.base ?? baseAmount ?? 0);
  const fraction = taxRateFraction(tax?.rate);
  if (Number.isFinite(base) && fraction != null) return base * fraction;
  return 0;
}

function untaxedLineTotal(invoice) {
  const lines = Array.isArray(invoice?.line_items) ? invoice.line_items : [];
  return Math.round(
    lines.reduce((sum, line) => {
      if (line?.taxable !== false) return sum;
      const total = Number(line?.total);
      return sum + (Number.isFinite(total) ? total : 0);
    }, 0) * 100
  ) / 100;
}

/** Prefer taxable + no-tax lines + tax + signed round_off when stored total is out of sync. */
function reconcileGrandTotal(invoice, taxFallback = 0) {
  const base = Number(invoice?.base_amount);
  const taxRaw = invoice?.tax_amount != null ? Number(invoice.tax_amount) : Number(taxFallback);
  const roundOff = Number(invoice?.round_off) || 0;
  const untaxed = untaxedLineTotal(invoice);
  const stored = Number(invoice?.total_amount);
  if (!Number.isFinite(base) || !Number.isFinite(taxRaw)) {
    return Number.isFinite(stored) ? stored : 0;
  }
  const computed = Math.round((base + untaxed + taxRaw + roundOff) * 100) / 100;
  if (!Number.isFinite(stored) || Math.abs(stored - computed) >= 0.005) return computed;
  return stored;
}

function taxKindFromRate(rate) {
  const pct = taxRatePercent(rate);
  if (pct == null) return 'GST';
  if (Math.abs(pct - 9) < 0.6) return 'CGST/SGST';
  if (Math.abs(pct - 18) < 0.6) return 'IGST';
  return 'GST';
}

function taxKindBadge(kind) {
  const k = String(kind || '').toUpperCase();
  if (k === 'CGST') return { label: 'CGST', bg: '#e0f2fe', color: '#0369a1' };
  if (k === 'SGST' || k === 'UTGST') return { label: k, bg: '#fef3c7', color: '#b45309' };
  if (k === 'IGST') return { label: 'IGST', bg: '#ede9fe', color: '#6d28d9' };
  return { label: k || 'GST', bg: '#f3f4f6', color: '#4b5563' };
}

function resolveTaxKind(tax, index, siblingCount) {
  const kind = String(tax?.kind || '').toUpperCase();
  if (kind === 'CGST' || kind === 'SGST' || kind === 'IGST' || kind === 'UTGST') return kind;

  const inferred = taxKindFromRate(tax?.rate);
  if (inferred === 'CGST/SGST') {
    return siblingCount >= 2 ? (index === 0 ? 'CGST' : 'SGST') : 'CGST/SGST';
  }
  if (inferred === 'IGST') return 'IGST';
  return 'GST';
}

function taxRateDisplay(tax) {
  const pct = taxRatePercent(tax?.rate);
  if (pct == null) return '—';
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

function taxLabel(tax, index, siblingCount) {
  const kind = resolveTaxKind(tax, index, siblingCount);
  const pctLabel = taxRateDisplay(tax);
  if (pctLabel === '—') return kind;
  return `${kind} (${pctLabel})`;
}

function synthesizeTaxItems(invoice) {
  const taxAmountValue = Number(invoice?.tax_amount);
  const base = Number(invoice?.base_amount);
  if (!Number.isFinite(taxAmountValue) || taxAmountValue <= 0) return [];

  const supplierState = String(invoice?.suppliers?.state || '').toLowerCase();
  const isIntraState =
    supplierState.includes('karnataka') ||
    supplierState.includes('bangalore') ||
    supplierState.includes('bengaluru') ||
    !supplierState;

  if (isIntraState) {
    const half = Math.round((taxAmountValue / 2) * 100) / 100;
    return [
      { kind: 'CGST', rate: 9, base, amount: half },
      { kind: 'SGST', rate: 9, base, amount: Math.round((taxAmountValue - half) * 100) / 100 },
    ];
  }

  return [{ kind: 'IGST', rate: 18, base, amount: taxAmountValue }];
}

export default function InvoiceDetails() {
  const navigate = useNavigate();
  const { id } = useParams();
  const { isAdmin } = useAuth();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [invoice, setInvoice] = useState(null);
  const [lineItems, setLineItems] = useState([]);
  const [taxLines, setTaxLines] = useState([]);
  const [actionMessage, setActionMessage] = useState('');
  const [paying, setPaying] = useState(false);
  const [tallyEnabled, setTallyEnabled] = useState(false);
  const [syncingTally, setSyncingTally] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let mounted = true;

    async function loadInvoice() {
      try {
        setLoading(true);
        setError(null);
        setInvoice(null);
        setLineItems([]);
        setTaxLines([]);

        const invoiceRes = await api.get(`/invoices/${id}`);
        if (!mounted) return;

        const data = invoiceRes.data.invoice;
        const st = String(data?.status || '');
        const rs = String(data?.review_status || '');
        if (
          st === 'error' ||
          st === 'needs_review' ||
          rs === 'needs_review' ||
          st === 'extracting' ||
          st === 'saving'
        ) {
          navigate(`/invoices/${id}/review`, { replace: true });
          return;
        }
        setInvoice(data);
        setTallyEnabled(Boolean(invoiceRes.data.tally_enabled));
        setLineItems(data.line_items ?? []);

        const storedTaxes = Array.isArray(data.tax_items) ? data.tax_items : [];
        if (keepsNamedTaxKinds(invoiceDocumentType(data))) {
          // Electricity bills list every printed tax row as-is; never invent CGST/SGST.
          setTaxLines(storedTaxes.filter((t) => Math.abs(Number(t?.amount) || 0) > 0.005));
          return;
        }
        const usableTaxes = storedTaxes.filter((t) => {
          const amount = taxLineAmount(t, data.base_amount);
          const pct = taxRatePercent(t?.rate);
          return amount > 0 || (pct != null && pct > 0);
        });
        setTaxLines(usableTaxes.length ? usableTaxes : synthesizeTaxItems(data));
      } catch (err) {
        console.error("Failed to load invoice details", err);
        if (!mounted) return;
        setError(err.response?.data?.error || "Unable to load invoice details");
      } finally {
        if (mounted) setLoading(false);
      }
    }

    loadInvoice();
    return () => { mounted = false; };
  }, [id, navigate]);

  useEffect(() => {
    if (!actionMessage) return undefined;
    const timer = setTimeout(() => setActionMessage(''), 2500);
    return () => clearTimeout(timer);
  }, [actionMessage]);

  if (loading) {
    return (
      <div style={styles.pageWrapper}>
        <SkeletonInvoiceDetails />
      </div>
    );
  }
  if (error) return <div style={styles.stateScreen}>Error: {error}</div>;
  if (!invoice) return <div style={styles.stateScreen}>Invoice not found.</div>;

  const statusKey = invoiceDisplayStatus(invoice);
  const status = STATUS_STYLES[statusKey] ?? STATUS_STYLES.due;
  const supplier = invoice.suppliers ?? {};
  const canPay = statusKey === 'due' || statusKey === 'overdue';
  const isReviewDraft =
    invoice.status === 'needs_review' ||
    invoice.review_status === 'needs_review' ||
    invoice.status === 'cancelled' ||
    invoice.review_status === 'superseded';
  const canSyncPurchaseTally = !isReviewDraft && invoice.tally_sync_status !== 'synced';
  const documentType = invoiceDocumentType(invoice);
  const namedTaxKinds = keepsNamedTaxKinds(documentType);
  const isJournalBill =
    supplier.tally_voucher_type === 'journal' ||
    (!supplier.tally_voucher_type &&
      (documentType.startsWith('thermal') || documentType === 'electricity_bill'));
  const bookingVoucher = isJournalBill ? 'Journal' : 'Purchase';
  const canSyncPaymentTally =
    invoice.status === 'paid' && invoice.tally_payment_sync_status !== 'synced';
  const totalGst = taxLines.reduce((sum, tax) => sum + taxLineAmount(tax, invoice.base_amount), 0);
  const untaxedDisplay = untaxedLineTotal(invoice);
  const taxAmountDisplay = Number(invoice.tax_amount ?? totalGst) || 0;
  const roundOffDisplay = Number(invoice.round_off) || 0;
  const grandTotal = reconcileGrandTotal(invoice, totalGst);
  const combinedGstRate = (() => {
    const percents = taxLines.map((t) => taxRatePercent(t.rate)).filter((n) => n != null);
    if (!percents.length) return invoice.gst_rate ?? 18;
    const looksSplit = percents.length >= 2 && percents.every((p) => Math.abs(p - 9) < 0.6);
    return looksSplit ? Math.round(percents.reduce((a, b) => a + b, 0)) : Math.round(percents[0]);
  })();

  const handleRetryTallySync = async (kind = 'payment') => {
    setSyncingTally(true);
    try {
      const { data } = await api.post(`/invoices/${id}/tally/sync`, { kind });
      setInvoice(data.invoice);
      setTallyEnabled(Boolean(data.tally_enabled));
      const statusKey =
        kind === 'purchase'
          ? data.invoice?.tally_sync_status
          : data.invoice?.tally_payment_sync_status;
      const errKey =
        kind === 'purchase'
          ? data.invoice?.tally_sync_error
          : data.invoice?.tally_payment_sync_error;
      if (statusKey === 'synced') {
        setActionMessage(
          kind === 'purchase'
            ? `${bookingVoucher} voucher synced to Tally`
            : 'Payment voucher synced to Tally'
        );
      } else if (statusKey === 'skipped') {
        await appAlert(errKey || 'Tally sync skipped');
      } else {
        await appAlert(errKey || 'Tally sync failed');
      }
    } catch (err) {
      await appAlert(err.response?.data?.error || 'Unable to sync to Tally');
    } finally {
      setSyncingTally(false);
    }
  };

  const handleDeleteSaved = async () => {
    const ok = await appConfirm({
      title: 'Delete this invoice?',
      message: `Are you sure you want to permanently delete invoice ${
        invoice.invoice_number || 'this invoice'
      }? This cannot be undone.`,
      tone: 'danger',
      confirmLabel: 'Yes, delete',
      cancelLabel: 'Cancel',
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api.delete(`/invoices/${id}`);
      navigate('/invoices');
    } catch (err) {
      await appAlert(err.response?.data?.error || 'Unable to delete this invoice');
    } finally {
      setDeleting(false);
    }
  };

  const handleRecordPayment = async () => {
    const currentSupplier = invoice?.suppliers ?? {};
    if (tallyEnabled) {
      const ledgerName = String(currentSupplier.ledger_name || '').trim();
      if (!ledgerName) {
        await appAlert(
          'Set ledger name on the supplier before recording payment (Tally sync is enabled).'
        );
        return;
      }
    }

    const advance = Number(invoice?.po_advance_amount) || 0;
    const total = reconcileGrandTotal(invoice);
    const remaining = Math.max(Math.round((total - advance) * 100) / 100, 0);

    let bankOptions = [];
    if (tallyEnabled) {
      try {
        const { data } = await api.get('/invoices/tally/bank-ledgers');
        bankOptions = data.bank_ledgers || [];
        if (!bankOptions.length) {
          await appAlert(
            data.error ||
              'No bank ledgers found in Tally. Ensure Bank Accounts exist and Tally is running.'
          );
          return;
        }
      } catch (err) {
        await appAlert(err.response?.data?.error || 'Unable to load bank ledgers from Tally');
        return;
      }
    }

    const fields = [
      {
        name: 'paid_at',
        label: 'Payment date',
        type: 'date',
        required: true,
        defaultValue: toISODateString(new Date()),
      },
      {
        name: 'reference',
        label: 'Reference (UTR / cheque)',
        type: 'text',
        required: true,
        placeholder: 'Transaction reference',
      },
    ];
    if (tallyEnabled) {
      fields.push({
        name: 'bank_ledger',
        label: 'Bank ledger',
        type: 'select',
        required: true,
        options: bankOptions,
        placeholder: 'Select bank…',
      });
    }

    const values = await appForm({
      title: 'Record payment',
      message: `Amount due after advance: ₹${remaining.toLocaleString('en-IN', {
        minimumFractionDigits: 2,
      })}${advance > 0 ? ` (advance ₹${advance.toLocaleString('en-IN', { minimumFractionDigits: 2 })})` : ''}`,
      confirmLabel: 'Record payment',
      fields,
    });
    if (values == null) return;

    setPaying(true);
    try {
      const { data } = await api.post(`/invoices/${id}/payments`, {
        paid_at: String(values.paid_at).trim(),
        transaction_id: String(values.reference).trim(),
        bank_ledger: values.bank_ledger ? String(values.bank_ledger).trim() : undefined,
      });
      setInvoice(data.invoice);
      setLineItems(data.invoice?.line_items ?? []);
      setTallyEnabled(Boolean(data.tally_enabled));
      const syncStatus = data.invoice?.tally_payment_sync_status;
      if (syncStatus === 'synced') {
        setActionMessage('Payment recorded · Payment voucher synced to Tally');
      } else if (syncStatus === 'failed') {
        setActionMessage(
          `Payment recorded · Tally payment sync failed: ${data.invoice?.tally_payment_sync_error || 'unknown error'}`
        );
      } else if (syncStatus === 'skipped' && remaining <= 0) {
        setActionMessage('Payment recorded · fully covered by advance');
      } else {
        setActionMessage('Payment recorded');
      }
    } catch (err) {
      await appAlert(err.response?.data?.error || 'Unable to record payment');
    } finally {
      setPaying(false);
    }
  };

  return (
    <div style={styles.pageWrapper}>
      {/* Header */}
      <header style={styles.header}>
        <div style={styles.headerLeft}>
          <div style={styles.headerTitleRow}>
            <h1 style={styles.invoiceTitle}>{invoice.invoice_number}</h1>
            <span style={{ ...styles.statusBadge, background: status.bg, color: status.color }}>
              {status.label}
            </span>
          </div>
          <p style={styles.issueDate}>
            <Calendar size={14} />
            Issue Date: {formatDisplayDate(invoice.invoice_date)}
          </p>
        </div>

        <div style={styles.headerActions}>
          {canRegisterStandardGirn(invoice) ? (
            <button
              type="button"
              style={styles.approveBtn}
              title={
                supplierExpenseType(invoice)
                  ? 'Register Goods Inwards Receipt Note for this invoice'
                  : 'Supplier expense type is not set yet — set it on the Supplier page to track GIRN due automatically'
              }
              onClick={() =>
                navigate(`/girn/create?invoice_id=${encodeURIComponent(invoice.id)}&reviewed=1`)
              }
            >
              Register GIRN{!supplierExpenseType(invoice) ? ' (set supplier type)' : ''}
            </button>
          ) : null}
          {isOutsourcingInvoice(invoice) && !invoice.girn_id ? (
            <span
              className="invoice-soft-tag is-muted"
              title="Labour Service invoices are linked to Outsource GIRNs from the Outsourcing tab"
              style={{ alignSelf: 'center', padding: '6px 10px' }}
            >
              Outsourcing
            </span>
          ) : null}
          {invoice.girn_id ? (
            <button
              type="button"
              style={styles.downloadBtn}
              onClick={() => navigate(`/girn/${invoice.girn_id}`)}
            >
              {invoice.girn_source === 'outsource_return' ? 'Open Outsource GIRN' : 'Open GIRN'}
              {invoice.girn_number ? ` ${invoice.girn_number}` : ''}
            </button>
          ) : null}
          {canPay ? (
            <button
              type="button"
              style={styles.approveBtn}
              disabled={paying}
              onClick={handleRecordPayment}
            >
              <Banknote size={15} />
              {paying ? 'Recording…' : 'Record payment'}
            </button>
          ) : null}
          {canSyncPurchaseTally ? (
            <button
              type="button"
              style={styles.approveBtn}
              disabled={syncingTally || !tallyEnabled}
              title={
                tallyEnabled
                  ? `Post ${bookingVoucher.toLowerCase()} voucher to Tally`
                  : 'Tally sync is disabled on the server (TALLY_ENABLED)'
              }
              onClick={() => handleRetryTallySync('purchase')}
            >
              <RefreshCw size={15} />
              {syncingTally
                ? 'Syncing…'
                : invoice.tally_sync_status
                  ? 'Retry Tally sync'
                  : 'Sync to Tally'}
            </button>
          ) : null}
          {canSyncPaymentTally ? (
            <button
              type="button"
              style={styles.downloadBtn}
              disabled={syncingTally || !tallyEnabled}
              title={
                tallyEnabled
                  ? 'Post payment voucher to Tally'
                  : 'Tally sync is disabled on the server (TALLY_ENABLED)'
              }
              onClick={() => handleRetryTallySync('payment')}
            >
              <RefreshCw size={15} />
              {syncingTally ? 'Syncing…' : 'Sync payment to Tally'}
            </button>
          ) : null}
          {isAdmin() &&
          invoice.status !== 'needs_review' &&
          invoice.review_status !== 'needs_review' &&
          invoice.status !== 'cancelled' ? (
            <>
              <button
                type="button"
                style={styles.downloadBtn}
                onClick={() =>
                  navigate(`/invoices/${id}/review?mode=edit`, { replace: true })
                }
              >
                <Pencil size={15} />
                Edit
              </button>
              <button
                type="button"
                style={{
                  ...styles.dangerBtn,
                  opacity: deleting ? 0.7 : 1,
                  cursor: deleting ? 'not-allowed' : 'pointer',
                }}
                disabled={deleting}
                onClick={handleDeleteSaved}
              >
                <Trash2 size={15} />
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </>
          ) : null}
          <a href={mediaUrl(invoice.file_url)} download style={styles.downloadBtn}>
            <Download size={15} />
            Download file
          </a>
        </div>
      </header>

      {/* Main content */}
      <div style={styles.content}>
        {/* Left column */}
        <div style={styles.leftColumn}>
          {/* Vendor card */}
          <section style={styles.card}>
            <div style={styles.cardHeaderRow}>
              <span style={styles.cardEyebrow}>Vendor Details</span>
              <div style={styles.gstinRow}>
                <span style={styles.gstinLabel}>GSTIN</span>
                <span style={styles.gstinValue}>{supplier.GSTIN || '—'}</span>
              </div>
            </div>
            <h2 style={styles.vendorName}>{supplier.name || invoice.supplier_name || '—'}</h2>
            {supplier.id && (
              <button
                type="button"
                style={styles.viewDetailsLink}
                onClick={() => navigate(`/suppliers/${supplier.id}`)}
              >
                View Details &gt;
              </button>
            )}
          </section>

          <section style={styles.card}>
            <span style={styles.sectionTitle}>Audit</span>
            <div style={styles.taxRows}>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Uploaded</span>
                <span style={styles.summaryValue}>
                  {formatDisplayDateTime(invoice.uploaded_at || invoice.created_at)}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Uploaded by</span>
                <span style={styles.summaryValue}>
                  {invoice.uploaded_by_name || '—'}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Reviewed</span>
                <span style={styles.summaryValue}>
                  {invoice.reviewed_at
                    ? formatDisplayDateTime(invoice.reviewed_at)
                    : '—'}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Reviewed by</span>
                <span style={styles.summaryValue}>
                  {invoice.reviewed_by_name || '—'}
                </span>
              </div>
            </div>
          </section>

          <section style={styles.card}>
            <span style={styles.sectionTitle}>Payment</span>
            <div style={styles.taxRows}>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Supplier type</span>
                <span style={styles.summaryValue}>
                  {isJournalBill
                    ? `Journal · ${supplier.tally_journal_ledger || 'expense ledger not set'}`
                    : supplier.tally_expense_ledger_type === 'labour'
                    ? 'Labour'
                    : supplier.tally_expense_ledger_type === 'labour_service'
                      ? 'Labour Service'
                      : supplier.tally_expense_ledger_type === 'consumable'
                        ? 'Consumable'
                        : supplier.tally_expense_ledger_type === 'raw_material'
                          ? 'Raw Material'
                          : supplier.tally_expense_ledger_type === 'spares_and_tools'
                            ? 'Spares and Tools'
                            : supplier.tally_expense_ledger_type || '—'}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Due date</span>
                <span style={styles.summaryValue}>{formatDisplayDate(invoice.due_date)}</span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Credit period</span>
                <span style={styles.summaryValue}>
                  {invoice.credit_period_days != null ? `${invoice.credit_period_days} days` : '—'}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Pay date</span>
                <span style={styles.summaryValue}>{formatDisplayDate(invoice.paid_at)}</span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>REF</span>
                <span style={styles.summaryValue}>{invoice.payment_reference || '—'}</span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>PO advance</span>
                <span style={styles.summaryValue}>
                  {Number(invoice.po_advance_amount) > 0
                    ? `₹${fmtMoney(invoice.po_advance_amount)}`
                    : '—'}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Amount due</span>
                <span style={styles.summaryValue}>
                  ₹
                  {fmtMoney(
                    invoice.amount_due_after_advance != null
                      ? invoice.amount_due_after_advance
                      : Math.max(
                          grandTotal - (Number(invoice.po_advance_amount) || 0),
                          0
                        )
                  )}
                </span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Bank ledger</span>
                <span style={styles.summaryValue}>{invoice.payment_bank_ledger || '—'}</span>
              </div>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>{bookingVoucher} Tally</span>
                <span style={styles.summaryValue}>
                  {invoice.tally_sync_status
                    ? String(invoice.tally_sync_status).toUpperCase()
                    : tallyEnabled
                      ? 'Not synced'
                      : 'Disabled'}
                  {invoice.tally_voucher_number ? ` · ${invoice.tally_voucher_number}` : ''}
                </span>
              </div>
              {canSyncPurchaseTally ? (
                <div style={{ ...styles.summaryLine, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    style={{
                      ...styles.downloadBtn,
                      opacity: syncingTally || !tallyEnabled ? 0.7 : 1,
                      cursor: syncingTally || !tallyEnabled ? 'not-allowed' : 'pointer',
                    }}
                    disabled={syncingTally || !tallyEnabled}
                    title={
                      tallyEnabled
                        ? `Post ${bookingVoucher.toLowerCase()} voucher to Tally`
                        : 'Tally sync is disabled on the server (TALLY_ENABLED)'
                    }
                    onClick={() => handleRetryTallySync('purchase')}
                  >
                    <RefreshCw size={15} />
                    {syncingTally
                      ? 'Syncing…'
                      : invoice.tally_sync_status
                        ? 'Retry Tally sync'
                        : 'Sync to Tally'}
                  </button>
                </div>
              ) : null}
              {invoice.tally_sync_error ? (
                <div style={styles.summaryLine}>
                  <span style={styles.summaryLabel}>{bookingVoucher} error</span>
                  <span style={{ ...styles.summaryValue, color: '#b91c1c' }}>
                    {invoice.tally_sync_error}
                  </span>
                </div>
              ) : null}
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Payment Tally</span>
                <span style={styles.summaryValue}>
                  {invoice.tally_payment_sync_status
                    ? String(invoice.tally_payment_sync_status).toUpperCase()
                    : invoice.status === 'paid'
                      ? tallyEnabled
                        ? 'Not synced'
                        : 'Disabled'
                      : '—'}
                  {invoice.tally_payment_voucher_number
                    ? ` · ${invoice.tally_payment_voucher_number}`
                    : ''}
                </span>
              </div>
              {canSyncPaymentTally ? (
                <div style={{ ...styles.summaryLine, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    style={{
                      ...styles.downloadBtn,
                      opacity: syncingTally || !tallyEnabled ? 0.7 : 1,
                      cursor: syncingTally || !tallyEnabled ? 'not-allowed' : 'pointer',
                    }}
                    disabled={syncingTally || !tallyEnabled}
                    title={
                      tallyEnabled
                        ? 'Post payment voucher to Tally'
                        : 'Tally sync is disabled on the server (TALLY_ENABLED)'
                    }
                    onClick={() => handleRetryTallySync('payment')}
                  >
                    <RefreshCw size={15} />
                    {syncingTally ? 'Syncing…' : 'Sync payment to Tally'}
                  </button>
                </div>
              ) : null}
              {invoice.tally_payment_sync_error ? (
                <div style={styles.summaryLine}>
                  <span style={styles.summaryLabel}>Payment error</span>
                  <span style={{ ...styles.summaryValue, color: '#b91c1c' }}>
                    {invoice.tally_payment_sync_error}
                  </span>
                </div>
              ) : null}
            </div>
          </section>

          {/* Line items card */}
          {lineItems.length > 0 && (
            <section style={styles.card}>
              <span style={styles.sectionTitle}>Line Items</span>
              <table style={styles.table}>
                <thead style={styles.thead}>
                  <tr>
                    {['#', 'Description', 'Qty', 'Rate (₹)', 'Total (₹)'].map((h) => (
                      <th key={h} style={h === '#' ? styles.thSno : styles.th}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {lineItems.map((item, i) => (
                    <tr key={i}>
                      <td style={styles.tdSno}>{i + 1}</td>
                      <td style={styles.td}>{item.description ?? '—'}</td>
                      <td style={{ ...styles.td, ...styles.tdNum }}>{fmt(item.quantity)}</td>
                      <td style={{ ...styles.td, ...styles.tdNum }}>{fmtMoney(item.unit_price)}</td>
                      <td style={{ ...styles.td, ...styles.tdNum, fontWeight: 600 }}>
                        {fmtMoney(item.total)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {/* Tax + Grand total */}
          <div style={styles.summaryRow}>
            {taxLines.length > 0 && (
              <section style={styles.card}>
                <span style={styles.sectionTitle}>Tax Breakdown</span>
                <table style={styles.table}>
                  <thead style={styles.thead}>
                    <tr>
                      {(namedTaxKinds
                        ? ['#', 'Kind', 'Amount (₹)']
                        : ['#', 'Kind', 'Rate', 'Amount (₹)']
                      ).map((h) => (
                        <th key={h} style={h === '#' ? styles.thSno : styles.th}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {taxLines.map((tax, i) => {
                      const kind = namedTaxKinds
                        ? String(tax?.kind || '').trim() || 'Tax'
                        : resolveTaxKind(tax, i, taxLines.length);
                      const badge = namedTaxKinds
                        ? { ...taxKindBadge(''), label: kind }
                        : taxKindBadge(kind);
                      return (
                        <tr key={i}>
                          <td style={styles.tdSno}>{i + 1}</td>
                          <td style={styles.td}>
                            <span
                              style={{
                                ...styles.taxKindBadge,
                                background: badge.bg,
                                color: badge.color,
                              }}
                              title={namedTaxKinds ? kind : taxLabel(tax, i, taxLines.length)}
                            >
                              {badge.label}
                            </span>
                          </td>
                          {namedTaxKinds ? null : (
                            <td style={{ ...styles.td, ...styles.tdNum }}>{taxRateDisplay(tax)}</td>
                          )}
                          <td style={{ ...styles.td, ...styles.tdNum, fontWeight: 600 }}>
                            {fmtMoney(taxLineAmount(tax, invoice.base_amount))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div style={styles.dottedDivider} />
                <div style={styles.summaryLine}>
                  <span style={styles.totalGstLabel}>
                    {namedTaxKinds ? 'Total tax' : `Total GST (${combinedGstRate}%)`}
                  </span>
                  <span style={styles.totalGstValue}>₹{fmtMoney(totalGst || invoice.tax_amount)}</span>
                </div>
              </section>
            )}

            <section style={styles.grandTotalCard}>
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Subtotal</span>
                <span style={styles.summaryValue}>₹{fmtMoney(invoice.base_amount)}</span>
              </div>
              {untaxedDisplay > 0.05 ? (
                <div style={styles.summaryLine}>
                  <span style={styles.summaryLabel}>No tax</span>
                  <span style={styles.summaryValue}>₹{fmtMoney(untaxedDisplay)}</span>
                </div>
              ) : null}
              <div style={styles.summaryLine}>
                <span style={styles.summaryLabel}>Total Taxes</span>
                <span style={styles.summaryValue}>₹{fmtMoney(taxAmountDisplay)}</span>
              </div>
              {roundOffDisplay !== 0 && (
                <div style={styles.summaryLine}>
                  <span style={styles.summaryLabel}>Round Off</span>
                  <span style={styles.summaryValue}>
                    {roundOffDisplay < 0 ? '−' : '+'}₹
                    {fmtMoney(Math.abs(roundOffDisplay))}
                  </span>
                </div>
              )}
              <div style={styles.solidDivider} />
              <span style={styles.grandTotalEyebrow}>Grand Total</span>
              <p style={styles.grandTotalAmount}>₹{fmtMoney(grandTotal)}</p>
            </section>
          </div>
        </div>

        {/* Right column — source file viewer (PDF + images) */}
        <div style={styles.pdfPanel}>
          <InvoicePdfViewer
            file={invoice.file_url}
            fileName={invoice.file_url || ''}
            title={invoice.invoice_number || 'Invoice'}
            emptyTitle="File unavailable"
            emptyDescription="No invoice file is attached to this record."
          />
          {actionMessage ? (
            <div style={styles.actionToast} role="status">
              {actionMessage}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const styles = {
  pageWrapper: {
    display: 'flex',
    flexDirection: 'column',
    height: 'calc(100vh - 49px)',
    overflow: 'hidden',
    background: '#f3f4f6',
    padding: '16px 24px',
    gap: 16,
  },

  backBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '4px 0',
    fontSize: 13,
    color: '#6b7280',
    background: 'transparent',
    border: 'none',
    cursor: 'pointer',
    width: 'fit-content',
  },

  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 16,
    flexShrink: 0,
    flexWrap: 'wrap',
  },

  headerLeft: {
    display: 'grid',
    gap: 6,
  },

  headerTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    flexWrap: 'wrap',
  },

  invoiceTitle: {
    margin: 0,
    fontSize: 26,
    fontWeight: 700,
    color: '#0f172a',
    letterSpacing: '-0.02em',
  },

  statusBadge: {
    fontSize: 11,
    fontWeight: 700,
    padding: '4px 10px',
    borderRadius: 6,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },

  issueDate: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    margin: 0,
    fontSize: 13,
    color: '#6b7280',
  },

  headerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexShrink: 0,
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    maxWidth: '100%',
  },

  downloadBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    padding: '9px 16px',
    fontSize: 13,
    fontWeight: 500,
    color: '#374151',
    background: '#fff',
    border: '1px solid #d1d5db',
    borderRadius: 8,
    cursor: 'pointer',
    textDecoration: 'none',
  },

  dangerBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    padding: '9px 16px',
    fontSize: 13,
    fontWeight: 600,
    color: '#fff',
    background: '#dc2626',
    border: '1px solid #b91c1c',
    borderRadius: 8,
    cursor: 'pointer',
  },

  approveBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    padding: '9px 18px',
    fontSize: 13,
    fontWeight: 600,
    color: '#fff',
    background: '#1d4ed8',
    border: 'none',
    borderRadius: 8,
    cursor: 'pointer',
  },

  content: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1.1fr) minmax(0, 0.9fr)',
    gap: 20,
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },

  leftColumn: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    overflowY: 'auto',
    minHeight: 0,
    paddingRight: 4,
  },

  card: {
    background: '#fff',
    border: '1px solid #e5e7eb',
    borderRadius: 10,
    padding: '16px 18px',
    display: 'grid',
    gap: 10,
  },

  cardHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flexWrap: 'wrap',
  },

  cardEyebrow: {
    fontSize: 11,
    fontWeight: 600,
    color: '#9ca3af',
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
  },

  sectionTitle: {
    fontSize: 11,
    fontWeight: 700,
    color: '#374151',
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
  },

  gstinRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },

  gstinLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: '#9ca3af',
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
  },

  gstinValue: {
    fontSize: 13,
    fontWeight: 600,
    color: '#1d4ed8',
    fontFamily: 'monospace',
  },

  vendorName: {
    margin: 0,
    fontSize: 17,
    fontWeight: 700,
    color: '#0f172a',
  },

  viewDetailsLink: {
    padding: 0,
    fontSize: 13,
    fontWeight: 600,
    color: '#1d4ed8',
    background: 'transparent',
    border: 'none',
    cursor: 'pointer',
    textAlign: 'left',
    width: 'fit-content',
  },

  vendorAddress: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    margin: 0,
    fontSize: 13,
    color: '#6b7280',
    lineHeight: 1.5,
  },

  table: {
    width: '100%',
    borderCollapse: 'collapse',
    marginTop: 4,
  },

  thead: {
    background: '#eef2f7',
  },

  th: {
    padding: '10px 8px',
    textAlign: 'left',
    color: '#374151',
    fontWeight: 600,
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
    borderBottom: '1px solid #d1d5db',
  },

  thSno: {
    padding: '10px 6px 10px 0',
    textAlign: 'left',
    color: '#6b7280',
    fontWeight: 600,
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 0,
    borderBottom: '1px solid #d1d5db',
    width: 1,
    whiteSpace: 'nowrap',
  },

  tdSno: {
    padding: '10px 8px 10px 0',
    color: '#6b7280',
    fontSize: 13,
    borderBottom: '1px solid #f9fafb',
    verticalAlign: 'top',
    width: 1,
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },

  td: {
    padding: '10px 0',
    color: '#374151',
    fontSize: 13,
    borderBottom: '1px solid #f9fafb',
    verticalAlign: 'top',
  },

  tdNum: {
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
  },

  taxKindBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: 6,
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '0.04em',
  },

  summaryRow: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 14,
  },

  taxRows: {
    display: 'grid',
    gap: 8,
  },

  summaryLine: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    fontSize: 13,
  },

  summaryLabel: {
    color: '#6b7280',
  },

  summaryValue: {
    color: '#111827',
    fontVariantNumeric: 'tabular-nums',
  },

  expenseSelect: {
    minWidth: 160,
    maxWidth: '60%',
    border: '1px solid #d1d5db',
    borderRadius: 6,
    padding: '4px 8px',
    fontSize: 13,
    color: '#111827',
    background: '#fff',
  },

  dottedDivider: {
    borderTop: '1px dashed #e5e7eb',
    margin: '4px 0',
  },

  solidDivider: {
    borderTop: '1px solid #bfdbfe',
    margin: '8px 0',
  },

  totalGstLabel: {
    fontWeight: 600,
    color: '#111827',
    fontSize: 13,
  },

  totalGstValue: {
    fontWeight: 700,
    color: '#1d4ed8',
    fontSize: 13,
    fontVariantNumeric: 'tabular-nums',
  },

  grandTotalCard: {
    background: '#eff6ff',
    border: '1px solid #bfdbfe',
    borderRadius: 10,
    padding: '16px 18px',
    display: 'grid',
    gap: 8,
    alignContent: 'start',
  },

  grandTotalEyebrow: {
    fontSize: 11,
    fontWeight: 700,
    color: '#1d4ed8',
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
  },

  grandTotalAmount: {
    margin: 0,
    fontSize: 28,
    fontWeight: 800,
    color: '#1d4ed8',
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
  },

  pdfPanel: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    background: '#e8edf5',
    border: '1px solid #e5e7eb',
    borderRadius: 10,
    minHeight: 0,
  },

  toolbar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    borderBottom: '1px solid #e5e7eb',
    background: '#fff',
    flexShrink: 0,
    borderRadius: '10px 10px 0 0',
  },

  zoomControls: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },

  pageControls: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },

  zoomLabel: {
    fontSize: 12,
    color: '#6b7280',
    minWidth: 44,
    textAlign: 'center',
    fontWeight: 500,
  },

  pageLabel: {
    fontSize: 12,
    color: '#6b7280',
    minWidth: 90,
    textAlign: 'center',
  },

  iconBtn: {
    width: 30,
    height: 30,
    border: '1px solid #e5e7eb',
    borderRadius: 6,
    background: '#fff',
    cursor: 'pointer',
    color: '#374151',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
  },

  pdfArea: {
    flex: 1,
    overflow: 'hidden',
    minHeight: 0,
    position: 'relative',
    userSelect: 'none',
  },

  pdfCanvas: {
    display: 'flex',
    justifyContent: 'center',
    width: '100%',
    padding: 24,
    boxSizing: 'border-box',
    willChange: 'transform',
  },

  pdfPlaceholder: {
    padding: 40,
    color: '#6b7280',
    fontSize: 14,
  },

  floatingToolbar: {
    position: 'absolute',
    bottom: 20,
    left: '50%',
    transform: 'translateX(-50%)',
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    padding: '6px 8px',
    background: '#374151',
    borderRadius: 999,
    boxShadow: '0 4px 16px rgba(0,0,0,0.2)',
  },

  floatingBtn: {
    width: 36,
    height: 36,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'transparent',
    border: 'none',
    borderRadius: 999,
    color: '#fff',
    cursor: 'pointer',
    padding: 0,
  },

  actionToast: {
    position: 'absolute',
    top: 16,
    left: '50%',
    transform: 'translateX(-50%)',
    padding: '8px 14px',
    background: '#1f2937',
    color: '#fff',
    fontSize: 12,
    fontWeight: 500,
    borderRadius: 8,
    boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
    whiteSpace: 'nowrap',
    zIndex: 2,
  },

  stateScreen: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '80vh',
    fontSize: 14,
    color: '#6b7280',
  },
};
