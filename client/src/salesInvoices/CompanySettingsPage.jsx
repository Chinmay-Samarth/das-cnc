import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { FormActions, FormPage, SkeletonForm } from '../components/mes';
import { appAlert } from '../components/dialog';

const FIELDS = [
  ['legal_name', 'Legal name', true],
  ['trade_name', 'Trade name', false],
  ['gstin', 'GSTIN', true],
  ['state_code', 'State code', true],
  ['state', 'State', false],
  ['city', 'City', false],
  ['address_line1', 'Address line 1', false],
  ['address_line2', 'Address line 2', false],
  ['pan', 'PAN', false],
  ['phone', 'Phone', false],
  ['email', 'Email', false],
  ['bank_name', 'Bank name', false],
  ['bank_account', 'Bank account', false],
  ['ifsc', 'IFSC', false],
  ['invoice_prefix', 'Invoice prefix', true],
];

function lotNumberPreview({ prefix, next_value: nextValue }) {
  const n = Number(nextValue);
  const digits = Number.isInteger(n) && n >= 1 && n <= 999 ? String(n).padStart(3, '0') : '001';
  return `${prefix || 'AB'}${digits}`;
}

export default function CompanySettingsPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [lotSeries, setLotSeries] = useState({ prefix: '', next_value: '' });
  const [lotSaving, setLotSaving] = useState(false);
  const [lotError, setLotError] = useState(null);

  useEffect(() => {
    let mounted = true;
    api
      .get('/kiosk/lot-number-series')
      .then(({ data }) => {
        if (!mounted) return;
        const s = data.series || {};
        setLotSeries({ prefix: s.prefix || '', next_value: String(s.next_value ?? '') });
      })
      .catch((err) => {
        if (mounted) setLotError(err.response?.data?.error || 'Unable to load lot card numbering');
      });
    return () => {
      mounted = false;
    };
  }, []);

  async function handleSaveLotSeries(e) {
    e.preventDefault();
    setLotSaving(true);
    setLotError(null);
    try {
      const { data } = await api.patch('/kiosk/lot-number-series', {
        prefix: lotSeries.prefix,
        next_value: Number(lotSeries.next_value),
      });
      const s = data.series || {};
      setLotSeries({ prefix: s.prefix, next_value: String(s.next_value) });
      await appAlert(`Next lot card number: ${lotNumberPreview(s)}`);
    } catch (err) {
      setLotError(err.response?.data?.error || 'Save failed');
    } finally {
      setLotSaving(false);
    }
  }

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const { data } = await api.get('/sales-invoices/company-settings');
        if (!mounted) return;
        setForm(data.company_settings || {});
      } catch (err) {
        if (!mounted) return;
        setError(err.response?.data?.error || 'Unable to load company settings');
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  async function handleSave(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload = Object.fromEntries(FIELDS.map(([k]) => [k, form[k] ?? '']));
      const { data } = await api.patch('/sales-invoices/company-settings', payload);
      setForm(data.company_settings);
      await appAlert('Company settings saved');
    } catch (err) {
      setError(err.response?.data?.error || 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <FormPage
      eyebrow="Sales invoices"
      title="Company settings"
      subtitle="Seller details and invoice prefix used for new invoices."
      error={error}
    >
      {loading ? (
        <SkeletonForm embedded showHeader={false} />
      ) : (
        <form onSubmit={handleSave}>
          <div className="form-page-grid">
            {FIELDS.map(([key, label, required]) => (
              <label key={key} className={key.startsWith('address') ? 'form-span-2' : undefined}>
                {label}
                {required ? <span className="required-mark"> *</span> : null}
                <input
                  value={form[key] ?? ''}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      [key]:
                        key === 'state_code'
                          ? e.target.value.replace(/\D/g, '').slice(0, 2)
                          : e.target.value,
                    }))
                  }
                  required={required}
                  disabled={saving}
                />
              </label>
            ))}
          </div>
          <FormActions
            saving={saving}
            onCancel={() => navigate('/sales-invoices')}
            saveLabel={saving ? 'Saving…' : 'Save settings'}
          />
        </form>
      )}

      <form onSubmit={handleSaveLotSeries} style={{ marginTop: 28 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>Lot card numbers</h2>
        <p className="muted" style={{ margin: '0 0 12px' }}>
          Lot card numbers are 2 letters or digits followed by 3 digits. The next new lot gets{' '}
          <strong>{lotNumberPreview(lotSeries)}</strong>. After 999 the prefix moves on by one (e.g.
          AB999 → AC001). Set it just above the last number used on the old lot card app.
        </p>
        {lotError ? <p className="error-message">{lotError}</p> : null}
        <div className="form-page-grid">
          <label>
            Prefix<span className="required-mark"> *</span>
            <input
              value={lotSeries.prefix}
              onChange={(e) =>
                setLotSeries((s) => ({
                  ...s,
                  prefix: e.target.value.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 2),
                }))
              }
              placeholder="AB"
              minLength={2}
              maxLength={2}
              required
              disabled={lotSaving}
            />
          </label>
          <label>
            Next number<span className="required-mark"> *</span>
            <input
              type="number"
              min="1"
              max="999"
              step="1"
              value={lotSeries.next_value}
              onChange={(e) => setLotSeries((s) => ({ ...s, next_value: e.target.value }))}
              required
              disabled={lotSaving}
            />
          </label>
        </div>
        <FormActions
          saving={lotSaving}
          onCancel={() => navigate('/sales-invoices')}
          saveLabel={lotSaving ? 'Saving…' : 'Save lot numbering'}
        />
      </form>
    </FormPage>
  );
}
