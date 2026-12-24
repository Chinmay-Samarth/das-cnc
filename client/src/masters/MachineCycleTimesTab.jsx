import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Boxes, MinusCircle, Search } from 'lucide-react';
import api from '../api/client';
import { AutoSaveStatus, EmptyState, Skeleton, TruncatedText, useAutoSave } from '../components/mes';

function initials(name) {
  if (!name) return '?';
  return name
    .split(/\s+/)
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function isValidRate(value) {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) && n > 0 && n <= 86400;
}

function rowsKey(rows) {
  return rows.map((r) => `${r.component_record_id}:${Number(r.cycle_time_seconds)}`).join('|');
}

export default function MachineCycleTimesTab({ recordId }) {
  const [rows, setRows] = useState([]);
  const [saved, setSaved] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [directory, setDirectory] = useState([]);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    api
      .get(`/machines/${recordId}/cycle-times`)
      .then(({ data }) => {
        if (!mounted) return;
        const list = (data.cycle_times || []).map((r) => ({
          component_record_id: r.component_record_id,
          component_label: r.component_label,
          cycle_time_seconds: String(r.cycle_time_seconds),
        }));
        setRows(list);
        setSaved(list);
      })
      .catch((err) => mounted && setError(err?.response?.data?.error || 'Unable to load cycle times.'))
      .finally(() => mounted && setLoading(false));
    return () => {
      mounted = false;
    };
  }, [recordId]);

  useEffect(() => {
    let mounted = true;
    const timer = setTimeout(() => {
      api
        .get('/masters/component/lookup', { params: { search: search.trim() } })
        .then(({ data }) => mounted && setDirectory(Array.isArray(data) ? data : []))
        .catch(() => mounted && setDirectory([]));
    }, 250);
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [search]);

  const allValid = rows.every((r) => isValidRate(r.cycle_time_seconds));
  const dirty = allValid && rowsKey(rows) !== rowsKey(saved);

  const save = useCallback(async () => {
    setError('');
    try {
      const { data } = await api.put(`/machines/${recordId}/cycle-times`, {
        rows: rows.map((r) => ({
          component_record_id: r.component_record_id,
          cycle_time_seconds: Number(r.cycle_time_seconds),
        })),
      });
      setSaved(
        (data.cycle_times || []).map((r) => ({
          component_record_id: r.component_record_id,
          component_label: r.component_label,
          cycle_time_seconds: String(r.cycle_time_seconds),
        }))
      );
    } catch (err) {
      setError(err?.response?.data?.error || 'Unable to save cycle times.');
      throw err;
    }
  }, [recordId, rows]);

  const autoSave = useAutoSave({ dirty, saveKey: rowsKey(rows), save });

  const selectedIds = useMemo(() => new Set(rows.map((r) => r.component_record_id)), [rows]);

  function toggleComponent(item) {
    setRows((list) =>
      list.some((r) => r.component_record_id === item.record_id)
        ? list.filter((r) => r.component_record_id !== item.record_id)
        : [...list, { component_record_id: item.record_id, component_label: item.label, cycle_time_seconds: '' }]
    );
  }

  function setRate(componentId, value) {
    const clean = value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 8);
    setRows((list) =>
      list.map((r) => (r.component_record_id === componentId ? { ...r, cycle_time_seconds: clean } : r))
    );
  }

  function removeRow(componentId) {
    setRows((list) => list.filter((r) => r.component_record_id !== componentId));
  }

  if (loading) {
    return (
      <div className="wc-ops-layout">
        <Skeleton height={320} />
        <Skeleton height={320} />
      </div>
    );
  }

  return (
    <>
      <div className="mct-head">
        <p>
          Seconds this machine takes to make one piece of each component. The lot card kiosk uses it to set
          each worker&apos;s goal.
        </p>
        <AutoSaveStatus status={autoSave.status} onRetry={autoSave.retry} savedText="Saved" />
      </div>

      {error ? (
        <p className="mct-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="wc-ops-layout">
        <div className="wc-ops-panel">
          <div className="wc-ops-panel-head">
            <h3>Components on this machine</h3>
          </div>
          {!rows.length ? (
            <EmptyState
              icon={Boxes}
              title="No components yet"
              description="Pick components from the list, then type their cycle time."
            />
          ) : (
            <div className="wc-ops-roster">
              {rows.map((r) => {
                const invalid = !isValidRate(r.cycle_time_seconds);
                return (
                  <div key={r.component_record_id} className="wc-ops-member">
                    <span className="mes-avatar">{initials(r.component_label)}</span>
                    <div className="wc-ops-member-info">
                      <strong>
                        <TruncatedText>{r.component_label || 'Component'}</TruncatedText>
                      </strong>
                    </div>
                    <label className="mct-rate">
                      <input
                        className={invalid ? 'is-invalid' : ''}
                        value={r.cycle_time_seconds}
                        onChange={(e) => setRate(r.component_record_id, e.target.value)}
                        inputMode="decimal"
                        placeholder="0"
                        aria-label={`Cycle time for ${r.component_label || 'component'} in seconds`}
                        aria-invalid={invalid}
                      />
                      <span className="mct-rate-unit">sec / pc</span>
                    </label>
                    <button
                      type="button"
                      className="mes-btn mes-btn-secondary mes-btn-sm"
                      onClick={() => removeRow(r.component_record_id)}
                      aria-label={`Remove ${r.component_label || 'component'}`}
                    >
                      <MinusCircle size={16} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {!allValid ? <p className="mct-hint">Enter a cycle time above 0 for every component to save.</p> : null}
        </div>

        <div className="wc-ops-panel">
          <div className="wc-ops-panel-head">
            <h3>Add components</h3>
          </div>
          <label className="mct-search">
            <Search size={16} />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Component name or number…"
              aria-label="Search components"
            />
          </label>
          <div className="wc-ops-directory">
            {directory.map((item) => {
              const selected = selectedIds.has(item.record_id);
              return (
                <button
                  key={item.record_id}
                  type="button"
                  className={`wc-ops-dir-row${selected ? ' is-selected' : ''}`}
                  onClick={() => toggleComponent(item)}
                  aria-pressed={selected}
                >
                  <span className="wc-ops-check" aria-hidden>
                    <Check size={12} strokeWidth={3} />
                  </span>
                  <span className="mes-avatar">{initials(item.label)}</span>
                  <div className="wc-ops-member-info">
                    <strong>
                      <TruncatedText>{item.label}</TruncatedText>
                    </strong>
                    <span>{selected ? 'On this machine' : 'Not linked'}</span>
                  </div>
                </button>
              );
            })}
            {!directory.length ? (
              <p className="mct-hint">{search.trim() ? `No components match “${search}”.` : 'No components found.'}</p>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}
