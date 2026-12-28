import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import { AutoSaveStatus, FormActions, FormPage, SkeletonForm, useAutoSave } from '../components/mes';
import { appAlert } from '../components/dialog';

const KIOSK_FIELDS = [
  ['good_min_pct', '🙂 On track from (%)', 1, 200],
  ['ok_min_pct', '😐 Steady pace from (%)', 0, 199],
  ['punch_out_grace_minutes', 'Signing grace after punch-out (min)', 0, 720],
  ['open_break_cap_minutes', 'Lunch cap when no return punch (min)', 0, 480],
];

function kioskSettingsError(values) {
  for (const [key, label, min, max] of KIOSK_FIELDS) {
    const raw = values[key];
    const n = Number(raw);
    if (raw === '' || raw == null || !Number.isInteger(n) || n < min || n > max) {
      return `${label.replace(/^\S+\s/, '')} must be a whole number from ${min} to ${max}`;
    }
  }
  if (Number(values.ok_min_pct) >= Number(values.good_min_pct)) {
    return '"Steady pace" must start below "On track"';
  }
  return null;
}

function KioskSettingsSection() {
  const [values, setValues] = useState(null);
  const [saved, setSaved] = useState(null);
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    let mounted = true;
    api
      .get('/kiosk/settings')
      .then(({ data }) => {
        if (!mounted) return;
        const s = Object.fromEntries(KIOSK_FIELDS.map(([k]) => [k, String(data.settings?.[k] ?? '')]));
        setValues(s);
        setSaved(JSON.stringify(s));
      })
      .catch((err) => {
        if (mounted) setLoadError(err.response?.data?.error || 'Unable to load kiosk settings');
      });
    return () => {
      mounted = false;
    };
  }, []);

  const validationError = values ? kioskSettingsError(values) : null;
  const saveKey = values ? JSON.stringify(values) : null;
  const dirty = !!values && !validationError && saveKey !== saved;

  const save = useCallback(async () => {
    const payload = Object.fromEntries(KIOSK_FIELDS.map(([k]) => [k, Number(values[k])]));
    await api.patch('/kiosk/settings', payload);
    setSaved(JSON.stringify(values));
  }, [values]);

  const { status, retry } = useAutoSave({ dirty, saveKey, save });

  return (
    <section style={{ marginTop: 28 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'space-between' }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>Kiosk efficiency</h2>
        {values ? <AutoSaveStatus status={status} onRetry={retry} /> : null}
      </div>
      <p className="muted" style={{ margin: '0 0 12px' }}>
        Efficiency = good pieces ÷ goal. Goal = worked seconds ÷ cycle time. These set the mood bar on
        the lot card kiosk and how long after punch-out a worker can still sign. Only admins can change
        them.
      </p>
      {loadError ? <p className="error-message">{loadError}</p> : null}
      {validationError ? <p className="error-message">{validationError}</p> : null}
      {values ? (
        <div className="form-page-grid">
          {KIOSK_FIELDS.map(([key, label, min, max]) => (
            <label key={key}>
              {label}
              <input
                type="number"
                min={min}
                max={max}
                step="1"
                value={values[key]}
                onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
              />
            </label>
          ))}
        </div>
      ) : null}
    </section>
  );
}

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
                <span className="field-label">
                  {label}
                  {required ? <span className="required-mark">*</span> : null}
                </span>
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
            <span className="field-label">Prefix<span className="required-mark">*</span></span>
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
            <span className="field-label">Next number<span className="required-mark">*</span></span>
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

      <KioskSettingsSection />
    </FormPage>
  );
}
