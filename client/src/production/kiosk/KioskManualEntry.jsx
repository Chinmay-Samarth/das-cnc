import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Plus, Trash2 } from 'lucide-react';
import api from '../../api/client';

const LOT_NUMBER_RE = /^[A-Z0-9]{2}\d{3}$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

let rowSeq = 0;
function blankRow(prev) {
  rowSeq += 1;
  return {
    key: `row-${rowSeq}`,
    date: prev?.date ? nextDay(prev.date) : '',
    lot_number: '',
    hours: prev?.hours || '',
    good_qty: '',
    result: null,
  };
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function nextDay(iso) {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  d.setDate(d.getDate() + 1);
  const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return next > todayIso() ? '' : next;
}

/** Dates pasted from Excel: 2026-12-01, 01-12-2026, 01/12/2026, 01.12.2026, 1-Dec-2026 (day first). */
function parsePastedDate(value) {
  const s = String(value || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{1,2})[-\s/]([a-z]{3})[a-z]*[-\s/](\d{2,4})$/i);
  if (m) {
    const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
    if (month) {
      const year = m[3].length === 2 ? `20${m[3]}` : m[3];
      return `${year}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
  }
  return s;
}

function cleanLot(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
}

function rowProblem(row) {
  if (!row.date) return 'Enter the date';
  if (row.date > todayIso()) return 'Date is in the future';
  if (!LOT_NUMBER_RE.test(row.lot_number)) return 'Lot no. like AB123';
  const h = Number(row.hours);
  if (!(h > 0) || h > 24) return 'Hours 0–24';
  const q = Number(row.good_qty);
  if (!Number.isInteger(q) || q < 1) return 'Produced qty';
  return null;
}

function isBlank(row) {
  return !row.date && !row.lot_number && !row.hours && !row.good_qty;
}

export default function KioskManualEntry({ base, catalog, onClose, onRecorded }) {
  const components = catalog?.components || [];
  const machineById = useMemo(
    () => Object.fromEntries((catalog?.machines || []).map((m) => [m.id, m])),
    [catalog]
  );

  const [code, setCode] = useState('');
  const [employee, setEmployee] = useState(null);
  const [employeeError, setEmployeeError] = useState('');
  const [componentId, setComponentId] = useState(components.length === 1 ? components[0].id : '');
  const [machineId, setMachineId] = useState('');
  const [rows, setRows] = useState(() => [blankRow()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState(null);
  const lookupSeq = useRef(0);

  const component = components.find((c) => c.id === componentId) || null;
  const machines = useMemo(
    () =>
      (component?.machines || [])
        .filter((m) => machineById[m.machine_id])
        .map((m) => ({ ...m, label: machineById[m.machine_id].label })),
    [component, machineById]
  );
  const cycle = machines.find((m) => m.machine_id === machineId)?.cycle_time_seconds || null;

  useEffect(() => {
    setMachineId((current) => {
      if (machines.some((m) => m.machine_id === current)) return current;
      return machines.length === 1 ? machines[0].machine_id : '';
    });
  }, [machines]);

  useEffect(() => {
    const trimmed = code.trim();
    setEmployee(null);
    setEmployeeError('');
    if (!trimmed) return undefined;
    const seq = ++lookupSeq.current;
    const timer = setTimeout(async () => {
      try {
        const { data } = await api.get(`${base}/employee`, { params: { code: trimmed } });
        if (seq === lookupSeq.current) setEmployee(data.employee);
      } catch (err) {
        if (seq === lookupSeq.current) setEmployeeError(err?.response?.data?.error || 'Employee not found');
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [base, code]);

  const pending = rows.filter((r) => !r.result?.ok && !isBlank(r));
  const invalid = pending.filter((r) => rowProblem(r));
  const canSubmit = !busy && !!employee && !!componentId && !!machineId && pending.length > 0 && !invalid.length;

  function updateRow(key, patch) {
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch, result: r.result?.ok ? r.result : null } : r)));
  }

  function addRow() {
    setRows((list) => [...list, blankRow(list[list.length - 1])]);
  }

  function removeRow(key) {
    setRows((list) => (list.length > 1 ? list.filter((r) => r.key !== key) : [blankRow()]));
  }

  function handlePaste(e, startKey) {
    const text = e.clipboardData?.getData('text') || '';
    if (!/[\t\n]/.test(text.trim())) return;
    e.preventDefault();
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.split(/\t|,/).map((c) => c.trim()));
    setRows((list) => {
      const next = [...list];
      let i = Math.max(0, next.findIndex((r) => r.key === startKey));
      for (const cells of lines) {
        const [date, lot, hours, qty] = cells;
        if (!/\d/.test(date || '')) continue;
        while (next[i]?.result?.ok) i += 1;
        const row = next[i] || blankRow();
        next[i] = {
          ...row,
          date: parsePastedDate(date),
          lot_number: cleanLot(lot),
          hours: String(hours || '').replace(/[^\d.]/g, ''),
          good_qty: String(qty || '').replace(/\D/g, ''),
          result: null,
        };
        i += 1;
      }
      return next;
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`${base}/manual-entries`, {
        employee_code: code.trim(),
        component_id: componentId,
        machine_id: machineId,
        rows: pending.map((r) => ({
          date: r.date,
          lot_number: r.lot_number,
          hours: Number(r.hours),
          good_qty: Number(r.good_qty),
        })),
      });
      const byIndex = data.results || [];
      setRows((list) => {
        let j = 0;
        return list.map((r) => {
          if (r.result?.ok || isBlank(r)) return r;
          const result = byIndex[j];
          j += 1;
          return { ...r, result: result || null };
        });
      });
      setSummary({ recorded: data.recorded, failed: data.failed });
      if (data.recorded) onRecorded?.();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not record these entries');
    } finally {
      setBusy(false);
    }
  }

  const goalOf = (row) => {
    const h = Number(row.hours);
    if (!cycle || !(h > 0)) return null;
    return Math.floor((h * 3600) / cycle);
  };

  return (
    <form className="kiosk-screen kiosk-manual" onSubmit={handleSubmit}>
      <div className="kiosk-manual-head">
        <div>
          <h2 className="kiosk-title">Manual entry</h2>
          <p className="kiosk-sub">
            Past production from paper. Each row creates its lot card with your lot number, signed on that date.
          </p>
        </div>
        <button type="button" className="mes-btn mes-btn-secondary" onClick={onClose}>
          Back to kiosk
        </button>
      </div>

      {error ? (
        <p className="kiosk-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="kiosk-manual-setup">
        <label className="kiosk-manual-field">
          <span>Employee code</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\s/g, '').slice(0, 12))}
            placeholder="e.g. 0273"
            autoComplete="off"
            autoFocus
          />
          <small className={employeeError ? 'is-error' : undefined}>
            {employee ? employee.full_name : employeeError || ' '}
          </small>
        </label>
        <label className="kiosk-manual-field">
          <span>Component</span>
          <select value={componentId} onChange={(e) => setComponentId(e.target.value)}>
            <option value="">Pick component</option>
            {components.map((c) => (
              <option key={c.id} value={c.id}>
                {c.number && c.number !== c.label ? `${c.label} · ${c.number}` : c.label}
              </option>
            ))}
          </select>
          <small>{component?.operation_label || ' '}</small>
        </label>
        <label className="kiosk-manual-field">
          <span>Machine</span>
          <select value={machineId} onChange={(e) => setMachineId(e.target.value)} disabled={!component}>
            <option value="">{component && !machines.length ? 'No machine has a cycle time' : 'Pick machine'}</option>
            {machines.map((m) => (
              <option key={m.machine_id} value={m.machine_id}>
                {m.label}
              </option>
            ))}
          </select>
          <small> </small>
        </label>
      </div>

      <div className="kiosk-manual-table-wrap">
        <table className="kiosk-manual-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Lot no.</th>
              <th className="is-num">Hours</th>
              <th className="is-num">Produced</th>
              <th className="is-num">Goal</th>
              <th className="is-num">Efficiency</th>
              <th aria-label="Status" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const done = !!row.result?.ok;
              const problem = !done && !isBlank(row) ? rowProblem(row) : null;
              const goal = done ? row.result.goal_qty : goalOf(row);
              const eff = done
                ? row.result.efficiency_pct
                : goal > 0 && Number(row.good_qty) > 0
                  ? Math.round((Number(row.good_qty) / goal) * 1000) / 10
                  : null;
              return (
                <tr key={row.key} className={done ? 'is-done' : undefined}>
                  <td>
                    <input
                      type="date"
                      value={row.date}
                      max={todayIso()}
                      onChange={(e) => updateRow(row.key, { date: e.target.value })}
                      onPaste={(e) => handlePaste(e, row.key)}
                      disabled={done || busy}
                      aria-label="Date"
                    />
                  </td>
                  <td>
                    <input
                      className="kiosk-mono"
                      value={row.lot_number}
                      onChange={(e) => updateRow(row.key, { lot_number: cleanLot(e.target.value) })}
                      onPaste={(e) => handlePaste(e, row.key)}
                      placeholder="AB123"
                      disabled={done || busy}
                      aria-label="Lot number"
                    />
                  </td>
                  <td className="is-num">
                    <input
                      inputMode="decimal"
                      value={row.hours}
                      onChange={(e) => updateRow(row.key, { hours: e.target.value.replace(/[^\d.]/g, '').slice(0, 5) })}
                      onPaste={(e) => handlePaste(e, row.key)}
                      placeholder="8"
                      disabled={done || busy}
                      aria-label="Hours worked"
                    />
                  </td>
                  <td className="is-num">
                    <input
                      inputMode="numeric"
                      value={row.good_qty}
                      onChange={(e) => updateRow(row.key, { good_qty: e.target.value.replace(/\D/g, '').slice(0, 7) })}
                      onPaste={(e) => handlePaste(e, row.key)}
                      placeholder="0"
                      disabled={done || busy}
                      aria-label="Produced quantity"
                    />
                  </td>
                  <td className="is-num kiosk-manual-calc">{goal ?? '—'}</td>
                  <td className="is-num kiosk-manual-calc">{eff != null ? `${eff}%` : '—'}</td>
                  <td>
                    <div className="kiosk-manual-status">
                    {done ? (
                      <span className="is-ok">
                        <CheckCircle2 size={16} /> Recorded
                      </span>
                    ) : row.result?.error || problem ? (
                      <span className="is-error">{row.result?.error || problem}</span>
                    ) : null}
                    {!done ? (
                      <button
                        type="button"
                        className="kiosk-manual-remove"
                        onClick={() => removeRow(row.key)}
                        aria-label="Remove row"
                        disabled={busy}
                      >
                        <Trash2 size={16} />
                      </button>
                    ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="kiosk-manual-actions">
        <button type="button" className="mes-btn mes-btn-secondary" onClick={addRow} disabled={busy}>
          <Plus size={16} /> Add row
        </button>
        <p className="kiosk-hint">Tip: copy rows from Excel (Date, Lot no., Hours, Produced) and paste into any cell.</p>
        <button type="submit" className="mes-btn mes-btn-primary" disabled={!canSubmit}>
          {busy
            ? 'Recording…'
            : pending.length
              ? `Record ${pending.length} ${pending.length === 1 ? 'entry' : 'entries'}`
              : 'Record entries'}
        </button>
      </div>

      {summary ? (
        <p className={summary.failed ? 'kiosk-blocker' : 'kiosk-manual-done'} role="status">
          {summary.recorded} lot card{summary.recorded === 1 ? '' : 's'} recorded
          {summary.failed ? ` · ${summary.failed} row${summary.failed === 1 ? '' : 's'} need fixing` : ''}.
        </p>
      ) : null}
    </form>
  );
}
