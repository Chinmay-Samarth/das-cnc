import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import api from '../api/client';
import ImageLightbox from '../components/shared/ImageLightBox';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import { mediaUrl } from '../utils/mediaUrl';
import { Banknote, Pencil, Trash2 } from 'lucide-react';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  AlertBanner,
  FilePicker,
  FormActions,
  SkeletonDetail,
  SkeletonList,
  SlidingPillBar,
} from '../components/mes';
import { appAlert, appConfirm } from '../components/dialog';
import { useAuth } from '../auth/authContext';
import {
  openPurchasePaymentDialog,
  formatInr,
} from '../invoices/purchasePaymentDialog';

const EXPENSE_TYPE_OPTIONS = [
  { value: 'labour', label: 'Labour' },
  { value: 'labour_service', label: 'Labour Service' },
  { value: 'consumable', label: 'Consumable' },
  { value: 'raw_material', label: 'Raw Material' },
  { value: 'spares_and_tools', label: 'Spares and Tools' },
];

const emptyFormData = {
  name: '',
  ledger_name: '',
  tally_voucher_type: '',
  tally_journal_ledger: '',
  official_address: '',
  billing_address: '',
  GSTIN: '',
  PAN_no: '',
  contact_person: '',
  contact_number: '',
  email: '',
  customer_recommended: 'false',
  tds: false,
  tds_percent: '1',
  bank_name: '',
  account_number: '',
  account_type: '',
  IFSC: '',
  payment_details: '',
  credit_period_days: '',
  lead_time_days: '',
};

const leadDaysText = (value) => (value == null || value === '' ? '' : String(value));

const fmt = (value) => {
  if (value == null || value === '' || Number.isNaN(Number(value))) return '--';
  return Number(value).toLocaleString('en-IN');
};

function DetailItem({ label, value }) {
  return (
    <div>
      <p className="employee-detail-label ">{label}</p>
      <p className="employee-detail-value" style={{whiteSpace: 'wrap'}}>{value || '--'}</p>
    </div>
  );
}

export default function SupplierDetailsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { id } = useParams();
  const { isAdmin } = useAuth();
  const [supplier, setSupplier] = useState(null);
  const [invoices, setInvoices] = useState([]);
  const [tab, setTab] = useState('details');
  const [formData, setFormData] = useState(emptyFormData);
  const [certificate, setCertificate] = useState(null);
  const [loading, setLoading] = useState(true);
  const [invoicesLoading, setInvoicesLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);
  const [invoicesError, setInvoicesError] = useState(null);
  const [lightBox, setLightBox] = useState('')
  const [isPdf, setIsPdf] = useState(false)
  const [formUpdate, setFormUpdate] = useState(false)
  const [outstanding, setOutstanding] = useState(null)
  const [tallyEnabled, setTallyEnabled] = useState(false)
  const [paying, setPaying] = useState(false)
  const [tdsSaving, setTdsSaving] = useState(false)
  const [expenseTypeSaving, setExpenseTypeSaving] = useState(false)

  useEffect(() => {
    if (location.pathname.endsWith('/invoices')) {
      setTab('invoices');
    } else if (location.pathname.endsWith('/edit')) {
      setTab('edit');
    } else {
      setTab('details');
    }
  }, [location.pathname]);

  useEffect(() => {
    let mounted = true;

    async function loadSupplier() {
      try {
        setLoading(true);
        setError(null);
        setFormUpdate(false)
        const { data } = await api.get('/suppliers');
        if (!mounted) return;
        const match = (data.suppliers || []).find((item) => String(item.id) === String(id));
        setSupplier(match || null);
        if (match) {
          setFormData({
            name: match.name || '',
            ledger_name: match.ledger_name || '',
            tally_voucher_type: match.tally_voucher_type || '',
            tally_journal_ledger: match.tally_journal_ledger || '',
            official_address: match.official_address || '',
            billing_address: match.billing_address || '',
            GSTIN: match.GSTIN || '',
            PAN_no: match.PAN_no || '',
            contact_person: match.contact_person || '',
            contact_number: match.contact_number || '',
            email: match.email || '',
            customer_recommended: match.customer_recommended ? 'true' : 'false',
            tds: Boolean(match.tds),
            tds_percent:
              match.tds_percent == null || match.tds_percent === ''
                ? '1'
                : String(match.tds_percent),
            bank_name: match.bank_name || '',
            account_number: match.account_number || '',
            account_type: match.account_type || '',
            IFSC: match.IFSC || '',
            payment_details: match.payment_details || '',
            credit_period_days:
              match.credit_period_days == null || match.credit_period_days === ''
                ? ''
                : String(match.credit_period_days),
            lead_time_days: leadDaysText(match.lead_time_days),
          });

          setIsPdf(match.iso_certificate_url?.toLowerCase().includes('.pdf'))
        }
      } catch (err) {
        console.error('Failed to load supplier details:', err);
        if (!mounted) return;
        setError(err.response?.data?.error || 'Unable to load supplier details.');
      } finally {
        if (!mounted) return;
        setLoading(false);
      }
    }

    loadSupplier();
    return () => {
      mounted = false;
    };
  }, [id, formUpdate]);

  useEffect(() => {
    let mounted = true;

    async function loadInvoices() {
      try {
        setInvoicesLoading(true);
        setInvoicesError(null);
        const { data } = await api.get('/invoices/list');
        if (!mounted) return;
        setInvoices((data || []).filter((invoice) => String(invoice.supplier_id) === String(id)));
      } catch (err) {
        console.error('Failed to load supplier invoices:', err);
        if (!mounted) return;
        setInvoicesError(err.response?.data?.error || 'Unable to load supplier invoices.');
      } finally {
        if (!mounted) return;
        setInvoicesLoading(false);
      }
    }

    if (id) {
      loadInvoices();
    }

    return () => {
      mounted = false;
    };
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    async function loadOutstanding() {
      if (!id) return;
      try {
        const [outRes, tallyRes] = await Promise.all([
          api.get(`/invoices/tally/supplier-outstanding/${id}`),
          api.get('/invoices/tally/status'),
        ]);
        if (!cancelled) {
          setOutstanding(outRes.data);
          setTallyEnabled(Boolean(tallyRes.data?.tally_enabled));
        }
      } catch {
        if (!cancelled) setOutstanding(null);
      }
    }
    loadOutstanding();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const invoiceTotal = useMemo(
    () => invoices.reduce((sum, invoice) => sum + (Number(invoice.total_amount) || 0), 0),
    [invoices]
  );

  const handlePayInvoices = async () => {
    setPaying(true);
    setError(null);
    try {
      const { data } = await api.get('/invoices/payable', {
        params: { supplier_id: id },
      });
      const due = data.invoices || [];
      if (!due.length) {
        await appAlert('No due purchase invoices for this supplier');
        return;
      }
      const result = await openPurchasePaymentDialog({
        supplierId: id,
        supplierName: supplier?.name,
        ledgerName: supplier?.ledger_name,
        invoices: due,
        tallyEnabled,
        mode: due.length > 1 ? 'bulk' : 'single',
        selectInvoices: true,
      });
      if (!result) return;
      await appAlert({
        title: 'Payment recorded',
        message:
          result.payment_sync?.status === 'synced'
            ? 'Payment voucher synced to Tally'
            : result.payment_sync?.error || 'Payment saved',
        tone: 'success',
      });
      try {
        const { data: out } = await api.get(
          `/invoices/tally/supplier-outstanding/${id}`
        );
        setOutstanding(out);
      } catch {
        /* ignore */
      }
      // Refresh invoices tab list
      try {
        const { data: listData } = await api.get('/invoices/list');
        setInvoices(
          (listData || []).filter((invoice) => String(invoice.supplier_id) === String(id))
        );
      } catch {
        /* ignore */
      }
    } catch (err) {
      await appAlert(err.response?.data?.error || 'Payment failed');
    } finally {
      setPaying(false);
    }
  };

  const handleChange = (event) => {
    const { name, value, type, checked } = event.target;
    setFormData((current) => ({
      ...current,
      [name]: type === 'checkbox' ? checked : value,
    }));
  };

  const handleToggleTds = async () => {
    if (!supplier || tdsSaving) return;
    const nextTds = !supplier.tds;
    setTdsSaving(true);
    try {
      const { data } = await api.patch(`/suppliers/${id}/tds`, {
        tds: nextTds,
        tds_percent: nextTds
          ? Number(formData.tds_percent) > 0
            ? Number(formData.tds_percent)
            : 1
          : undefined,
      });
      const updated = data?.supplier;
      if (updated) {
        setSupplier(updated);
        setFormData((prev) => ({
          ...prev,
          tds: Boolean(updated.tds),
          tds_percent:
            updated.tds_percent == null || updated.tds_percent === ''
              ? '1'
              : String(updated.tds_percent),
        }));
      } else {
        setSupplier((prev) =>
          prev
            ? {
                ...prev,
                tds: nextTds,
                tds_percent: nextTds ? prev.tds_percent || 1 : prev.tds_percent,
              }
            : prev
        );
        setFormData((prev) => ({ ...prev, tds: nextTds }));
      }
    } catch (err) {
      console.error('Failed to update TDS:', err);
      await appAlert({
        title: 'Unable to update TDS',
        message: err.response?.data?.error || 'Please try again.',
        tone: 'danger',
      });
    } finally {
      setTdsSaving(false);
    }
  };

  const handleChangeExpenseType = async (next) => {
    if (!supplier || expenseTypeSaving) return;
    if ((next || null) === (supplier.tally_expense_ledger_type || null)) return;
    setExpenseTypeSaving(true);
    try {
      const { data } = await api.patch(`/suppliers/${id}/expense-type`, {
        tally_expense_ledger_type: next || null,
      });
      setSupplier(data?.supplier || { ...supplier, tally_expense_ledger_type: next || null });
    } catch (err) {
      console.error('Failed to update product / service type:', err);
      await appAlert({
        title: 'Unable to update product / service type',
        message: err.response?.data?.error || 'Please try again.',
        tone: 'danger',
      });
    } finally {
      setExpenseTypeSaving(false);
    }
  };

  const handleSaveTdsPercent = async () => {
    if (!supplier?.tds || tdsSaving) return;
    const pct = Number(formData.tds_percent);
    if (!Number.isFinite(pct) || pct < 0) {
      await appAlert({
        title: 'Invalid TDS %',
        message: 'Enter a valid percentage (default 1).',
        tone: 'danger',
      });
      return;
    }
    setTdsSaving(true);
    try {
      const { data } = await api.patch(`/suppliers/${id}/tds`, { tds_percent: pct });
      const updated = data?.supplier;
      if (updated) {
        setSupplier(updated);
        setFormData((prev) => ({
          ...prev,
          tds_percent:
            updated.tds_percent == null || updated.tds_percent === ''
              ? '1'
              : String(updated.tds_percent),
        }));
      }
    } catch (err) {
      console.error('Failed to update TDS %:', err);
      await appAlert({
        title: 'Unable to update TDS %',
        message: err.response?.data?.error || 'Please try again.',
        tone: 'danger',
      });
    } finally {
      setTdsSaving(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const payload = new FormData();
      Object.entries(formData).forEach(([key, value]) => {
        if (typeof value === 'boolean') {
          payload.append(key, value ? 'true' : 'false');
        } else {
          payload.append(key, typeof value === 'string' ? value.trim() : value);
        }
      });
      if (certificate) {
        payload.append('photo', certificate);
      }

      const { data } = await api.put(`/suppliers/${id}`, payload);
      const updated = data?.supplier || null;
      if (updated) {
        setSupplier(updated);
        setFormData({
          name: updated.name || '',
          ledger_name: updated.ledger_name || '',
          tally_voucher_type: updated.tally_voucher_type || '',
          tally_journal_ledger: updated.tally_journal_ledger || '',
          official_address: updated.official_address || '',
          billing_address: updated.billing_address || '',
          GSTIN: updated.GSTIN || '',
          PAN_no: updated.PAN_no || updated.pan_no || '',
          contact_person: updated.contact_person || '',
          contact_number: updated.contact_number || updated.contact_phone || '',
          email: updated.email || '',
          customer_recommended: updated.customer_recommended ? 'true' : 'false',
          tds: Boolean(updated.tds),
          tds_percent:
            updated.tds_percent == null || updated.tds_percent === ''
              ? '1'
              : String(updated.tds_percent),
          bank_name: updated.bank_name || '',
          account_number: updated.account_number || '',
          account_type: updated.account_type || '',
          IFSC: updated.IFSC || updated.ifsc || '',
          payment_details: updated.payment_details || '',
          credit_period_days:
            updated.credit_period_days == null || updated.credit_period_days === ''
              ? ''
              : String(updated.credit_period_days),
          lead_time_days: leadDaysText(updated.lead_time_days),
        });
        setIsPdf(Boolean(updated.iso_certificate_url?.toLowerCase().includes('.pdf')));
      }
      setCertificate(null);
      setTab('details');
      navigate(`/suppliers/${id}`, { replace: true });
      setFormUpdate(true);
    } catch (err) {
      console.error('Failed to update supplier:', err);
      setError(err.response?.data?.error || 'Unable to update supplier. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    const label = supplier?.name || 'this supplier';
    if (
      !(await appConfirm({
        title: 'Delete supplier',
        message: `Permanently delete ${label}? This cannot be undone.`,
        confirmLabel: 'Delete',
        tone: 'danger',
      }))
    ) {
      return;
    }

    setDeleting(true);
    try {
      await api.delete(`/suppliers/${id}`);
      navigate('/suppliers', { replace: true });
    } catch (err) {
      setDeleting(false);
      await appAlert({
        title: 'Cannot delete supplier',
        message: err.response?.data?.error || 'Unable to delete supplier.',
        tone: 'danger',
      });
    }
  };

  return (
    <main className="mes-shell employee-shell">
      <header className="app-header employee-card">
        <div className="employee-title-block">
          <div className="">
            <h1>{supplier?.name}</h1>
            <p className='muted'>{supplier?.GSTIN}</p>
          </div>
          <div className="employee-top-bar" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="neutral-button"
              onClick={handlePayInvoices}
              disabled={paying || loading || !supplier}
            >
              <Banknote size={16} style={{ marginRight: 4, display: 'inline' }} />
              {paying ? 'Paying…' : 'Pay invoices'}
            </button>
            <button
              type="button"
              className="neutral-button"
              onClick={() => {
                setTab('edit');
                navigate(`/suppliers/${id}/edit`);
              }}
            >
              <Pencil size={16} style={{ marginRight: 4, display: 'inline' }} />
              Edit
            </button>
            {isAdmin() ? (
              <button
                type="button"
                className="neutral-button neutral-button--danger"
                onClick={handleDelete}
                disabled={deleting || loading || !supplier}
              >
                <Trash2 size={16} style={{ marginRight: 4, display: 'inline' }} />
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            ) : null}
          </div>
        </div>

        <SlidingPillBar variant="brand" className='pill-tabs'>
          <button
            type="button"
            className={`pill-tab ${tab === 'details' ? 'pill-tab-active' : ''}`}
            onClick={() => {
              setTab('details');
              navigate(`/suppliers/${id}`);
            }}
            aria-selected = {tab === 'details'}
            role = 'tab'
          >
            Details
          </button>
          <button
            type="button"
            className={`pill-tab ${tab === 'invoices' ? 'pill-tab-active' : ''}`}
            onClick={() => {
              setTab('invoices');
              navigate(`/suppliers/${id}/invoices`);
            }}
            aria-selected = {tab === 'invoices'}
            role = 'tab'
          >
            Invoices
          </button>
        </SlidingPillBar>
      </header>

      <section className="card employee-main">

        {loading ? (
          <SkeletonDetail showHeader={false} showTabs={false} showMetrics={false} />
        ) : error ? (
          <p className="error-message">{error}</p>
        ) : !supplier ? (
          <p className="muted">Supplier not found.</p>
        ) : tab === 'details' ? (
          <>
            <div className="attendance-content-grid">
              <div className="attendance-main-column">
                <div className="employee-details-grid">
                  <div className=" ">
                    <div className="employee-detail-grid" style={{borderBottom: '1px solid #dfe3e8'}}>
                      <DetailItem label="Supplier Name" value={supplier.name} />
                      <DetailItem label="Ledger name" value={supplier.ledger_name} />
                      <div>
                        <p className="employee-detail-label">Product / service type</p>
                        <FormSearchSelect
                          className="supplier-type-select"
                          value={supplier.tally_expense_ledger_type || ''}
                          onChange={handleChangeExpenseType}
                          options={EXPENSE_TYPE_OPTIONS}
                          placeholder="Select type"
                          disabled={expenseTypeSaving}
                          clearable={false}
                        />
                      </div>
                      <DetailItem
                        label="Tally voucher"
                        value={
                          supplier.tally_voucher_type === 'journal'
                            ? 'Journal (expense)'
                            : supplier.tally_voucher_type === 'purchase'
                              ? 'Purchase (vendor)'
                              : 'Auto'
                        }
                      />
                      {supplier.tally_voucher_type === 'journal' ? (
                        <DetailItem
                          label="Journal expense ledger"
                          value={supplier.tally_journal_ledger || 'Not set'}
                        />
                      ) : null}
                      <DetailItem label="GSTIN" value={supplier.GSTIN} />
                      <DetailItem label="PAN" value={supplier.PAN_no} />
                      <DetailItem
                        label="Supplier Type"
                        value={supplier.customer_recommended ? 'Customer recommended' : 'Standard'}
                      />
                      <div>
                        <p className="employee-detail-label">TDS</p>
                        <label
                          className="emp-active-toggle"
                          title={supplier.tds ? 'TDS on — click to turn off' : 'TDS off — click to turn on'}
                        >
                          <span className="emp-active-toggle-label">
                            {supplier.tds ? 'Yes' : 'No'}
                          </span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={!!supplier.tds}
                            className={`emp-switch${supplier.tds ? ' is-on' : ''}`}
                            onClick={handleToggleTds}
                            disabled={tdsSaving}
                          >
                            <span className="emp-switch-thumb" />
                          </button>
                        </label>
                      </div>
                      {supplier.tds ? (
                        <div>
                          <p className="employee-detail-label">TDS %</p>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              name="tds_percent"
                              value={formData.tds_percent}
                              onChange={handleChange}
                              disabled={tdsSaving}
                              style={{ width: 88 }}
                              aria-label="TDS percentage"
                            />
                            <button
                              type="button"
                              className="mes-btn mes-btn-secondary"
                              onClick={handleSaveTdsPercent}
                              disabled={tdsSaving}
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                    <div className="employee-detail-grid"  style={{borderBottom: '1px solid #dfe3e8'}}>
                      <DetailItem label="Contact Person" value={supplier.contact_person} />
                      <DetailItem label="Contact Number" value={supplier.contact_number} />
                      <DetailItem label="Email" value={supplier.email} />
                      <DetailItem label="Bank Name" value={supplier.bank_name} />
                    </div>
                    <div className="employee-detail-grid"  style={{borderBottom: '1px solid #dfe3e8'}}>
                      <DetailItem label="Account Number" value={supplier.account_number} />
                      <DetailItem label="Account Type" value={supplier.account_type} />
                      <DetailItem label="IFSC" value={supplier.IFSC} />
                      <DetailItem
                        label="Due date credit days"
                        value={
                          supplier.credit_period_days != null && supplier.credit_period_days !== ''
                            ? `${supplier.credit_period_days} days`
                            : null
                        }
                      />
                      <DetailItem
                        label="Purchase lead days"
                        value={
                          supplier.lead_time_days != null && supplier.lead_time_days !== ''
                            ? `${supplier.lead_time_days} days`
                            : 'Not set'
                        }
                      />
                      <DetailItem label="Payment Details" value={supplier.payment_details} />
                    </div>
                  </div>
                </div>
              </div>

              <aside className="attendance-side-column">
                {outstanding?.outstanding != null || outstanding?.error ? (
                  <section className="tally-balance-card" style={{ marginBottom: 12 }}>
                    <div className="section-header">
                      <h2>Payable (Tally)</h2>
                    </div>
                    {outstanding.outstanding != null ? (
                      <p className="tally-balance-amount">
                        ₹{formatInr(outstanding.outstanding)}
                      </p>
                    ) : (
                      <p className="tally-balance-error">{outstanding.error}</p>
                    )}
                  </section>
                ) : null}
                <section className="card employee-details-attendance">
                  <div
                    className="section-header"
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}
                  >
                    <div>
                      <h2>ADDRESS &amp; DOCUMENTS</h2>
                    </div>
                  </div>

                  <div className="address-card">
                    <DetailItem label="Official Address" value={supplier.official_address} />
                    <DetailItem label="Billing Address" value={supplier.billing_address} />
                    <div>
                      <p className="text-xl font-medium ">ISO Certificate</p>
                      {supplier.iso_certificate_url ? (
                        <div style={{ gridColumn: 'span 2' }}>
                        {isPdf ? (
                          <div className="">
                            <a
                            href={mediaUrl(supplier.iso_certificate_url)}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ textDecoration: 'none' }}
                            >
                              <div style={{
                                width: '160px', height: '160px', borderRadius: '12px',
                                border: '1px solid #d1d5db', backgroundColor: '#f3f4f6',
                                display: 'flex', flexDirection: 'column',
                                alignItems: 'center', justifyContent: 'center',
                                gap: '8px', cursor: 'pointer',
                              }}>
                                {/* PDF icon */}
                                <svg width="40" height="40" viewBox="0 0 24 24" fill="none"
                                  stroke="#ef4444" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                                  <polyline points="14,2 14,8 20,8"/>
                                  <text x="6" y="18" fontSize="5" fill="#ef4444" stroke="none"
                                    fontWeight="bold" fontFamily="sans-serif">PDF</text>
                                </svg>
                                <span style={{ fontSize: '11px', color: '#6b7280', textAlign: 'center', padding: '0 8px' }}>
                                  ISO Certificate<br/>Click to open
                                </span>
                              </div>
                            </a>
                          </div>
                        ) : (
                          <>
                          <img
                          src={mediaUrl(supplier.iso_certificate_url) || ''}
                          alt={supplier.iso_certificate_url ? `${supplier.name} iso certificate` : 'No photo available'}
                          style={{ width: '160px', height: '160px', objectFit: 'cover', borderRadius: '12px', border: '1px solid #d1d5db', backgroundColor: '#e5e7eb',cursor: "pointer" }}
                          onClick={()=>{setLightBox({ src: supplier.iso_certificate_url, alt: supplier.name })}}
                          />
                          
                          {lightBox && (
                            <ImageLightbox
                            src={lightBox.src}
                            alt={lightBox.alt}
                            onClose={() => setLightBox(null)}
                            />
                          )}
                          </>
                      )}
                      </div>
                    ) : (
                        <p className="font-bold ">--</p>
                      )}
                    </div>
                  </div>
                </section>
              </aside>
            </div>
          </>
        ) : tab === 'invoices' ? (
          <section className="employee-details-attendance">
            <div
              className="section-header"
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px', paddingBottom: "20px" }}
            >
              <div>
                <h2>Invoices</h2>
                <p className="muted">Invoices linked to {supplier.name}.</p>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <span className="count-chip">{invoices.length}</span>
                <span className="count-chip">Rs {fmt(invoiceTotal)}</span>
              </div>
            </div>

            {invoicesLoading ? (
              <SkeletonList embedded showHeader={false} showFilters={false} rows={5} cols={4} />
            ) : invoicesError ? (
              <p className="error-message">{invoicesError}</p>
            ) : invoices.length === 0 ? (
              <p className="muted">No invoices found for this supplier.</p>
            ) : (
              <div className="attendance-table-wrap">
                <table className="app-table">
                  <thead>
                    <tr>
                      <th className="col-sno">#</th>
                      <th>Invoice #</th>
                      <th>Date</th>
                      <th>Due Date</th>
                      <th>Status</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.map((invoice, index) => (
                      <tr
                        key={invoice.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => navigate(`/invoices/${invoice.id}`)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            navigate(`/invoices/${invoice.id}`);
                          }
                        }}
                        style={{ cursor: 'pointer' }}
                      >
                        <td className="col-sno">{index + 1}</td>
                        <td>{invoice.invoice_number || '--'}</td>
                        <td>{formatDisplayDate(invoice.invoice_date || invoice.created_at, '--')}</td>
                        <td>{formatDisplayDate(invoice.due_date, '--')}</td>
                        <td>
                          <span className="status-chip">{invoice.status || '--'}</span>
                        </td>
                        <td>Rs {fmt(invoice.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : (
          <form onSubmit={handleSubmit}>
            {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}

            <div className="form-page-grid">
            <label htmlFor="name">
              <span className="field-label">
                Supplier name<span className="required-mark">*</span>
              </span>
              <input
                id="name"
                type="text"
                name="name"
                value={formData.name}
                onChange={handleChange}
                required
                disabled={submitting}
              />
            </label>

            <label htmlFor="ledger_name">
              Ledger name
              <input
                id="ledger_name"
                type="text"
                name="ledger_name"
                value={formData.ledger_name}
                onChange={handleChange}
                placeholder="Exact Tally ledger name"
                disabled={submitting}
              />
            </label>

            <label htmlFor="tally_voucher_type">
              Tally voucher
              <select
                id="tally_voucher_type"
                name="tally_voucher_type"
                value={formData.tally_voucher_type}
                onChange={handleChange}
                disabled={submitting}
              >
                <option value="">Auto (electricity &amp; thermal bills → Journal)</option>
                <option value="purchase">Purchase (vendor)</option>
                <option value="journal">Journal (expense)</option>
              </select>
            </label>

            {formData.tally_voucher_type === 'journal' ? (
              <label htmlFor="tally_journal_ledger">
                Journal expense ledger
                <input
                  id="tally_journal_ledger"
                  type="text"
                  name="tally_journal_ledger"
                  value={formData.tally_journal_ledger}
                  onChange={handleChange}
                  placeholder="Exact Tally ledger, e.g. Electricity Charges"
                  disabled={submitting}
                />
              </label>
            ) : null}

            <label htmlFor="GSTIN">
              <span className="field-label">
                GSTIN<span className="required-mark">*</span>
              </span>
              <input
                id="GSTIN"
                type="text"
                name="GSTIN"
                value={formData.GSTIN}
                onChange={handleChange}
                required
                disabled={submitting}
              />
            </label>

            <label htmlFor="PAN_no">
              PAN
              <input
                id="PAN_no"
                type="text"
                name="PAN_no"
                value={formData.PAN_no}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="official_address">
              Official Address
              <input
                id="official_address"
                type="text"
                name="official_address"
                value={formData.official_address}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="billing_address">
              Billing Address
              <input
                id="billing_address"
                type="text"
                name="billing_address"
                value={formData.billing_address}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="contact_person">
              Contact Person
              <input
                id="contact_person"
                type="text"
                name="contact_person"
                value={formData.contact_person}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="contact_number">
              Contact Number
              <input
                id="contact_number"
                type="tel"
                name="contact_number"
                value={formData.contact_number}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="email">
              Email
              <input
                id="email"
                type="email"
                name="email"
                value={formData.email}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="customer_recommended">
              Supplier Type
              <select
                id="customer_recommended"
                name="customer_recommended"
                value={formData.customer_recommended}
                onChange={handleChange}
                disabled={submitting}
              >
                <option value="false">Standard</option>
                <option value="true">Customer recommended</option>
              </select>
            </label>

            <label htmlFor="tds">
              <span className="field-label">TDS</span>
              <span className="emp-active-toggle">
                <span className="emp-active-toggle-label">{formData.tds ? 'Yes' : 'No'}</span>
                <button
                  id="tds"
                  type="button"
                  role="switch"
                  aria-checked={Boolean(formData.tds)}
                  className={`emp-switch${formData.tds ? ' is-on' : ''}`}
                  onClick={() => setFormData((current) => ({ ...current, tds: !current.tds }))}
                  disabled={submitting}
                >
                  <span className="emp-switch-thumb" />
                </button>
              </span>
            </label>

            {formData.tds ? (
              <label htmlFor="tds_percent">
                TDS %
                <input
                  id="tds_percent"
                  type="number"
                  min="0"
                  step="0.01"
                  name="tds_percent"
                  value={formData.tds_percent}
                  onChange={handleChange}
                  disabled={submitting}
                  placeholder="1"
                />
              </label>
            ) : null}

            <label htmlFor="bank_name">
              Bank Name
              <input
                id="bank_name"
                type="text"
                name="bank_name"
                value={formData.bank_name}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="account_number">
              Account Number
              <input
                id="account_number"
                type="text"
                name="account_number"
                value={formData.account_number}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="account_type">
              Account Type
              <input
                id="account_type"
                type="text"
                name="account_type"
                value={formData.account_type}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="IFSC">
              IFSC
              <input
                id="IFSC"
                type="text"
                name="IFSC"
                value={formData.IFSC}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            <label htmlFor="credit_period_days">
              Due date credit days
              <input
                id="credit_period_days"
                type="number"
                min="0"
                step="1"
                name="credit_period_days"
                value={formData.credit_period_days}
                onChange={handleChange}
                placeholder="e.g., 60"
                disabled={submitting}
              />
            </label>

            <label htmlFor="lead_time_days">
              Purchase lead days
              <input
                id="lead_time_days"
                type="number"
                min="0"
                step="1"
                name="lead_time_days"
                value={formData.lead_time_days}
                onChange={handleChange}
                placeholder="e.g., 7"
                disabled={submitting}
              />
            </label>

            <label htmlFor="payment_details">
              Payment Details
              <input
                id="payment_details"
                type="text"
                name="payment_details"
                value={formData.payment_details}
                onChange={handleChange}
                disabled={submitting}
              />
            </label>

            {supplier.iso_certificate_url ? (
              <div className="form-span-2" style={{ marginBottom: 8 }}>
                <p className="employee-detail-label">Current ISO certificate</p>
                <a href={mediaUrl(supplier.iso_certificate_url)} target="_blank" rel="noreferrer" style={{ color: '#1d4ed8', fontWeight: 700 }}>
                  Open certificate
                </a>
              </div>
            ) : null}

            <label htmlFor="certificate" className="form-span-2">
              ISO certificate
              <FilePicker
                id="certificate"
                accept="image/*,application/pdf"
                disabled={submitting}
                fileName={certificate?.name}
                label={certificate ? 'Replace file' : 'Choose file'}
                onChange={setCertificate}
              />
            </label>
            </div>

            <FormActions
              saving={submitting}
              onCancel={() => {
                setTab('details');
                navigate(`/suppliers/${id}`);
              }}
              saveLabel={submitting ? 'Saving…' : 'Save and continue'}
            />
          </form>
        )}
      </section>
    </main>
  );
}
