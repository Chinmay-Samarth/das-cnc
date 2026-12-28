import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, Package, Layers, Gauge, Users } from 'lucide-react';
import api from '../api/client';
import { useSocket } from '../socket/socketContext';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import { PageHeader, MetricCard, EmptyState, TruncatedText, SkeletonList } from '../components/mes';
import { getGoalMood, MOOD_META } from '../components/mes/EfficiencyHero';
import { formatDisplayDate } from '../utils/dateFormat';
import DateInput from '../components/mes/DateInput';

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function hoursText(seconds) {
  if (seconds == null) return null;
  const h = seconds / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}

export default function ProductionBoardPage() {
  const navigate = useNavigate();
  const { subscribe } = useSocket();
  const [filters, setFilters] = useState(() => ({
    from: addDays(todayStr(), -30),
    to: todayStr(),
    work_center_id: '',
    search: '',
  }));
  const [items, setItems] = useState([]);
  const [totals, setTotals] = useState(null);
  const [truncated, setTruncated] = useState(false);
  const [workCenters, setWorkCenters] = useState([]);
  const [thresholds, setThresholds] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(
    async ({ silent = false } = {}) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const params = {};
        if (filters.from) params.from = filters.from;
        if (filters.to) params.to = filters.to;
        if (filters.work_center_id) params.work_center_id = filters.work_center_id;
        if (filters.search.trim()) params.search = filters.search.trim();
        const { data } = await api.get('/kiosk/produced-lots', { params });
        setItems(data.items || []);
        setTotals(data.totals || null);
        setTruncated(Boolean(data.truncated));
      } catch (err) {
        setError(err.response?.data?.error || 'Unable to load produced lots');
        setItems([]);
        setTotals(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [filters]
  );

  useEffect(() => {
    api
      .get('/work-centers')
      .then(({ data }) => setWorkCenters(data.work_centers || data || []))
      .catch(() => setWorkCenters([]));
    api
      .get('/kiosk/settings')
      .then(({ data }) => setThresholds(data.settings || {}))
      .catch(() => setThresholds({}));
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  useEffect(() => subscribe('production:updated', () => load({ silent: true })), [subscribe, load]);

  function setFilter(key, value) {
    setFilters((f) => ({ ...f, [key]: value }));
  }

  const workCenterOptions = useMemo(
    () =>
      workCenters.map((wc) => ({
        value: wc.id,
        label: wc.code ? `${wc.code} — ${wc.name}` : wc.name,
      })),
    [workCenters]
  );

  const efficiency = totals?.efficiency_pct;

  return (
    <main className="mes-shell">
      <PageHeader
        title="Production"
        subtitle="Lot cards produced from the kiosk and manual entries"
        actions={
          <button
            type="button"
            className="mes-btn mes-btn-secondary"
            onClick={() => load()}
            disabled={loading}
          >
            <RefreshCw size={16} />
            Refresh
          </button>
        }
      />

      <div className="mes-metric-grid" style={{ marginBottom: 16 }}>
        <MetricCard label="Lots produced" value={totals?.lots ?? 0} icon={Layers} />
        <MetricCard label="Pieces produced" value={totals?.pieces ?? 0} icon={Package} />
        <MetricCard
          label="Efficiency"
          value={efficiency == null ? '—' : `${efficiency}%`}
          icon={Gauge}
          tone={efficiency == null ? 'neutral' : { good: 'success', ok: 'amber', low: 'danger' }[getGoalMood(efficiency, thresholds)]}
        />
        <MetricCard label="Operators" value={totals?.operators ?? 0} icon={Users} />
      </div>

      <div className="mes-filters" style={{ marginBottom: 16 }}>
        <label>
          From
          <DateInput value={filters.from} onChange={(e) => setFilter('from', e.target.value)} />
        </label>
        <label>
          To
          <DateInput value={filters.to} onChange={(e) => setFilter('to', e.target.value)} />
        </label>
        <label className="prod-filter-wc">
          Work center
          <FormSearchSelect
            value={filters.work_center_id}
            onChange={(value) => setFilter('work_center_id', value || '')}
            options={workCenterOptions}
            placeholder="All work centers"
            searchable={workCenterOptions.length > 6}
            emptyMessage="No work centers"
          />
        </label>
        <label>
          Search
          <input
            type="search"
            placeholder="Lot no., component, operator, machine…"
            value={filters.search}
            onChange={(e) => setFilter('search', e.target.value)}
          />
        </label>
      </div>

      {error ? <p className="error-message">{error}</p> : null}

      {loading && !items.length ? (
        <SkeletonList embedded showHeader={false} showFilters={false} />
      ) : !items.length ? (
        <EmptyState
          icon={Layers}
          title="No lots produced in this range"
          description="Lots appear here once they are signed at the Lot Card Kiosk or recorded through manual entry."
          actionLabel="Open Lot Card Kiosk"
          onAction={() => navigate('/production/kiosk')}
        />
      ) : (
        <div className="mes-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="data-table-wrap">
            <table className="app-table prod-lots-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Lot no.</th>
                  <th>Component</th>
                  <th>Operator</th>
                  <th>Machine</th>
                  <th className="num">Produced / goal</th>
                  <th className="num">Efficiency</th>
                  <th>Now at</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => {
                  const mood = row.efficiency_pct == null ? null : MOOD_META[getGoalMood(row.efficiency_pct, thresholds)];
                  return (
                    <tr
                      key={row.id}
                      className="is-clickable"
                      tabIndex={0}
                      onClick={() => navigate(`/production/lots/${row.production_lot_id}`)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') navigate(`/production/lots/${row.production_lot_id}`);
                      }}
                    >
                      <td>
                        {formatDisplayDate(row.signed_at)}
                        {row.worked_seconds != null ? (
                          <span className="prod-lots-sub">{hoursText(row.worked_seconds)}</span>
                        ) : null}
                      </td>
                      <td className="prod-lots-lot">{row.lot_number}</td>
                      <td>
                        <TruncatedText>{row.component_name || row.component_number || '—'}</TruncatedText>
                        {row.component_name && row.component_number ? (
                          <span className="prod-lots-sub">{row.component_number}</span>
                        ) : null}
                      </td>
                      <td>
                        <TruncatedText>{row.employee_name || '—'}</TruncatedText>
                        {row.employee_code ? <span className="prod-lots-sub">{row.employee_code}</span> : null}
                      </td>
                      <td>
                        <TruncatedText>{row.machine_label || '—'}</TruncatedText>
                        {row.work_center_code ? <span className="prod-lots-sub">{row.work_center_code}</span> : null}
                      </td>
                      <td className="num">
                        <strong>{row.good_qty}</strong>
                        {row.goal_qty != null ? <span className="prod-lots-goal"> / {row.goal_qty}</span> : null}
                      </td>
                      <td className="num">
                        {mood ? (
                          <span className={`prod-lots-eff ${mood.className}`} title={mood.label}>
                            {row.efficiency_pct}%
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <TruncatedText>{row.now_at || '—'}</TruncatedText>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {truncated ? (
            <p className="prod-lots-note">Showing the latest 500 lots. Narrow the dates to see older ones.</p>
          ) : null}
        </div>
      )}
    </main>
  );
}
