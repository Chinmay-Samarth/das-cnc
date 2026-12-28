import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { PackagePlus } from 'lucide-react'
import api from '../api/client'
import { useAuth } from '../auth/authContext'
import { useSocket } from '../socket/socketContext'
import { formatDisplayDate } from '../utils/dateFormat'

const CATEGORY_BY_SLUG = {
  'raw-material': 'raw_material',
  component: 'component',
}

const fmt = (val) =>
  val == null || isNaN(Number(val)) ? '—' : Number(val).toLocaleString('en-IN')

function niceCeil(n) {
  if (!(n > 0)) return 100
  const pow = 10 ** Math.floor(Math.log10(n))
  const steps = [1, 2, 2.5, 5, 10]
  const step = steps.find((s) => s * pow >= n)
  return step * pow
}

export function initialSetupCategory(slug) {
  return CATEGORY_BY_SLUG[slug] || null
}

function InitialStockDialog({ itemLabel, info, onClose, onSaved }) {
  const titleId = useId()
  const inputRef = useRef(null)
  const [value, setValue] = useState(info.is_set ? String(info.opening_qty) : '')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const step = info.integer_only ? 1 : 0.01
  const qtyLabel = info.item_category === 'component' ? 'Finished quantity' : 'Opening quantity'
  const num = Number(value)
  const valid = value !== '' && Number.isFinite(num) && num >= 0 && (!info.integer_only || Number.isInteger(num))
  const sliderMax = niceCeil(Math.max(100, info.opening_qty * 2, info.total_on_hand * 2, valid ? num : 0))
  const delta = valid ? Math.round((num - info.opening_qty) * 10000) / 10000 : 0
  const projected = Math.round((info.total_on_hand + delta) * 10000) / 10000

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(t)
  }, [])

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  async function save(e) {
    e.preventDefault()
    if (!valid) {
      setError(info.integer_only ? 'Enter a whole number of 0 or more.' : 'Enter a quantity of 0 or more.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const { data } = await api.put(`/inventory/opening-stock/${info.master_record_id}`, {
        item_category: info.item_category,
        quantity: num,
        note,
      })
      onSaved(data)
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to save initial setup.')
      setSaving(false)
    }
  }

  return (
    <div
      className="app-dialog-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose() }}
    >
      <form
        className="app-dialog is-info initial-stock-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={save}
      >
        <div className="app-dialog-icon" aria-hidden>
          <PackagePlus size={22} strokeWidth={2} />
        </div>
        <h2 id={titleId} className="app-dialog-title">Initial setup</h2>
        <p className="app-dialog-message">{itemLabel}</p>

        <dl className="initial-stock-facts">
          <div>
            <dt>Current opening</dt>
            <dd>{info.is_set ? `${fmt(info.opening_qty)} ${info.unit}` : 'Not set'}</dd>
          </div>
          <div>
            <dt>On hand</dt>
            <dd>{fmt(info.total_on_hand)} {info.unit}</dd>
          </div>
        </dl>

        <label className="app-dialog-field initial-stock-field">
          <span className="app-dialog-field-label">{qtyLabel}</span>
          <div className="initial-stock-qty">
            <input
              ref={inputRef}
              className="app-dialog-input"
              type="number"
              inputMode={info.integer_only ? 'numeric' : 'decimal'}
              min={0}
              step={step}
              value={value}
              disabled={saving}
              onChange={(e) => { setValue(e.target.value); setError('') }}
            />
            <span className="initial-stock-unit">{info.unit}</span>
          </div>
        </label>

        <input
          type="range"
          className="initial-stock-range"
          min={0}
          max={sliderMax}
          step={step}
          value={valid ? Math.min(num, sliderMax) : 0}
          disabled={saving}
          aria-label={qtyLabel}
          style={{ '--fill': `${((valid ? Math.min(num, sliderMax) : 0) / sliderMax) * 100}%` }}
          onChange={(e) => { setValue(e.target.value); setError('') }}
        />
        <div className="initial-stock-range-scale" aria-hidden>
          <span>0</span>
          <span>{fmt(sliderMax)}</span>
        </div>

        <label className="app-dialog-field initial-stock-field">
          <span className="app-dialog-field-label">Note</span>
          <input
            className="app-dialog-input"
            type="text"
            maxLength={200}
            placeholder="Optional"
            value={note}
            disabled={saving}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>

        {valid && delta !== 0 ? (
          <p className="initial-stock-preview">
            On hand becomes <strong>{fmt(projected)} {info.unit}</strong>
            {' '}({delta > 0 ? '+' : ''}{fmt(delta)})
          </p>
        ) : null}
        {error ? <p className="initial-stock-error" role="alert">{error}</p> : null}

        <div className="app-dialog-actions">
          <button type="button" className="mes-btn mes-btn-secondary" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="mes-btn mes-btn-primary" disabled={saving || !valid || delta === 0}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  )
}

function MonthlyOpeningDialog({ itemLabel, info, onClose, onSaved }) {
  const titleId = useId()
  const inputRef = useRef(null)
  const [value, setValue] = useState(info.is_set ? String(info.opening_qty) : '')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const monthStart = formatDisplayDate(info.period_start)
  const num = Number(value)
  const valid = value !== '' && Number.isFinite(num) && num >= 0
  const delta = valid ? Math.round((num - info.opening_qty) * 10000) / 10000 : 0
  const variance = valid ? Math.round((num - info.book_opening_qty) * 10000) / 10000 : 0
  const projected = Math.round((info.total_on_hand + delta) * 10000) / 10000
  const unchanged = info.is_set && delta === 0

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(t)
  }, [])

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  async function save(e) {
    e.preventDefault()
    if (!valid) {
      setError('Enter a quantity of 0 or more.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const { data } = await api.put(`/inventory/opening-stock/${info.master_record_id}`, {
        item_category: info.item_category,
        quantity: num,
        note,
      })
      onSaved(data)
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to save opening stock.')
      setSaving(false)
    }
  }

  return (
    <div
      className="app-dialog-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose() }}
    >
      <form
        className="app-dialog is-info initial-stock-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={save}
      >
        <div className="app-dialog-icon" aria-hidden>
          <PackagePlus size={22} strokeWidth={2} />
        </div>
        <h2 id={titleId} className="app-dialog-title">Opening stock · {info.period_label}</h2>
        <p className="app-dialog-message">{itemLabel}</p>

        <dl className="initial-stock-facts">
          <div>
            <dt>Book stock on {monthStart}</dt>
            <dd>{fmt(info.book_opening_qty)} {info.unit}</dd>
          </div>
          <div>
            <dt>On hand now</dt>
            <dd>{fmt(info.total_on_hand)} {info.unit}</dd>
          </div>
        </dl>

        <label className="app-dialog-field initial-stock-field">
          <span className="app-dialog-field-label">Counted quantity on {monthStart}</span>
          <div className="initial-stock-qty">
            <input
              ref={inputRef}
              className="app-dialog-input"
              type="number"
              inputMode="decimal"
              min={0}
              step={0.01}
              value={value}
              disabled={saving}
              onChange={(e) => { setValue(e.target.value); setError('') }}
            />
            <span className="initial-stock-unit">{info.unit}</span>
          </div>
        </label>

        <label className="app-dialog-field initial-stock-field">
          <span className="app-dialog-field-label">Note</span>
          <input
            className="app-dialog-input"
            type="text"
            maxLength={200}
            placeholder="Optional"
            value={note}
            disabled={saving}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>

        {valid ? (
          <p className="initial-stock-preview">
            Variance vs book <strong>{variance > 0 ? '+' : ''}{fmt(variance)} {info.unit}</strong>
            {delta !== 0 ? (
              <> · on hand becomes <strong>{fmt(projected)} {info.unit}</strong></>
            ) : null}
          </p>
        ) : null}
        {error ? <p className="initial-stock-error" role="alert">{error}</p> : null}

        <div className="app-dialog-actions">
          <button type="button" className="mes-btn mes-btn-secondary" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="mes-btn mes-btn-primary" disabled={saving || !valid || unchanged}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  )
}

export default function InitialStockSetup({ slug, recordId, itemLabel, onSaved }) {
  const { isAdmin } = useAuth()
  const { subscribe } = useSocket()
  const itemCategory = initialSetupCategory(slug)
  const admin = isAdmin()
  const [info, setInfo] = useState(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    if (!itemCategory) return
    try {
      const { data } = await api.get(`/inventory/opening-stock/${recordId}`, {
        params: { item_category: itemCategory },
      })
      setInfo(data)
      setError('')
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load initial setup.')
    }
  }, [itemCategory, recordId])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    return subscribe('inventory:updated', (payload) => {
      if (!payload?.masterRecordId || payload.masterRecordId === recordId) load()
    })
  }, [subscribe, load, recordId])

  if (!itemCategory) return null

  const handleSaved = (data) => {
    setInfo(data)
    setOpen(false)
    onSaved?.(data)
  }

  if (itemCategory === 'raw_material') {
    return (
      <div className="initial-stock-bar">
        <div className="initial-stock-summary">
          {error ? (
            <span className="initial-stock-error">{error}</span>
          ) : info?.is_set ? (
            <>
              Opening stock {info.period_label} <strong>{fmt(info.opening_qty)} {info.unit}</strong>
              <span> · as of {formatDisplayDate(info.period_start)}</span>
            </>
          ) : info ? (
            <span>Opening stock for {info.period_label} not recorded</span>
          ) : null}
        </div>

        {admin ? (
          <button
            type="button"
            className="mes-btn mes-btn-secondary mes-btn-sm"
            disabled={!info}
            onClick={() => setOpen(true)}
          >
            {info?.is_set ? 'Update opening stock' : 'Record opening stock'}
          </button>
        ) : null}

        {open && info ? (
          <MonthlyOpeningDialog
            itemLabel={itemLabel}
            info={info}
            onClose={() => setOpen(false)}
            onSaved={handleSaved}
          />
        ) : null}
      </div>
    )
  }

  if (!admin && !info?.is_set) return null

  return (
    <div className="initial-stock-bar">
      <div className="initial-stock-summary">
        {error ? (
          <span className="initial-stock-error">{error}</span>
        ) : info?.is_set ? (
          <>
            Opening <strong>{fmt(info.opening_qty)} {info.unit}</strong>
            {info.last_set_at ? <span> · set {formatDisplayDate(info.last_set_at)}</span> : null}
          </>
        ) : info ? (
          <span>Opening stock not set</span>
        ) : null}
      </div>

      {admin ? (
        <label className="initial-stock-switch">
          <input
            type="checkbox"
            role="switch"
            checked={open}
            disabled={!info}
            onChange={(e) => setOpen(e.target.checked)}
          />
          <span className="initial-stock-switch-track" aria-hidden />
          <span>Initial setup</span>
        </label>
      ) : null}

      {open && info ? (
        <InitialStockDialog
          itemLabel={itemLabel}
          info={info}
          onClose={() => setOpen(false)}
          onSaved={handleSaved}
        />
      ) : null}
    </div>
  )
}
