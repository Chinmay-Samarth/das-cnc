import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  CalendarRange,
  ChevronDown,
  Factory,
  OctagonAlert,
  RefreshCw,
  SlidersHorizontal,
  TriangleAlert,
} from 'lucide-react';
import api from '../api/client';
import {
  PageHeader,
  EmptyState,
  AlertBanner,
  StatusBadge,
  TruncatedText,
  SkeletonList,
  SlidingPillBar,
} from '../components/mes';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import { appAlert, appConfirm } from '../components/dialog';
import { formatDisplayDate } from '../utils/dateFormat';
import HorizonGantt from './HorizonGantt';
import HorizonGoalList, { scheduleWithGoals } from './HorizonGoalList';
import DateInput from '../components/mes/DateInput';

function addMonths(dateStr, months) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function clampHorizonMonths(n) {
  const m = Number(n);
  if (!Number.isFinite(m)) return 5;
  return Math.min(6, Math.max(4, Math.round(m)));
}

function latestWaveForWc(waves, wcId) {
  const list = (waves || []).filter((w) => w.work_center_id === wcId);
  if (!list.length) return null;
  return list.slice().sort((a, b) => (b.horizon_index || 0) - (a.horizon_index || 0))[0];
}

function waveStatusLabel(status) {
  if (status === 'planning') return 'Ready to release';
  return status || '—';
}

function partCover(campaign, horizonDays, riskIds) {
  if (riskIds.has(campaign.master_record_id)) return 'risk';
  const runOut = Number(campaign.run_out_days);
  if (!Number.isFinite(runOut)) return 'covered';
  if (horizonDays > 0 && runOut >= horizonDays) return 'covered';
  return 'tight';
}

function CoverBadge({ state }) {
  if (state === 'covered') return <StatusBadge status="met">Covered</StatusBadge>;
  if (state === 'tight') return <StatusBadge status="ready">Tight</StatusBadge>;
  return <StatusBadge status="blocked">At risk</StatusBadge>;
}

function warningTitle(warning) {
  if (warning.code === 'run_out_buffer') return 'Run-out buffer';
  if (warning.code === 'starvation') return 'Starvation risk';
  return 'Warning';
}

const NONE = [];

export default function HorizonPlannerPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [workCenters, setWorkCenters] = useState([]);
  const [accessReady, setAccessReady] = useState(false);
  const [view, setView] = useState('goals');
  const [form, setForm] = useState({
    work_center_id: '',
    horizon_start: todayStr(),
    horizon_end: addMonths(todayStr(), 5),
  });
  const [goals, setGoals] = useState({});
  const [preview, setPreview] = useState(null);
  const [waves, setWaves] = useState([]);
  const [loading, setLoading] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [error, setError] = useState(null);
  const [ackWarnings, setAckWarnings] = useState(false);
  const [checksOpen, setChecksOpen] = useState(false);

  const selectWorkCenter = useCallback(
    (wcId, centers = workCenters) => {
      const wc = (centers || []).find((c) => c.id === wcId);
      if (!wc) return;
      setForm((f) => {
        if (f.work_center_id === wc.id) return f;
        const months = clampHorizonMonths(wc.horizon_months_default);
        const start = todayStr();
        return {
          ...f,
          work_center_id: wc.id,
          horizon_start: start,
          horizon_end: addMonths(start, months),
        };
      });
      setSearchParams({ wc: wc.id });
    },
    [workCenters, setSearchParams]
  );

  const clearWorkCenter = useCallback(() => {
    setForm((f) => ({ ...f, work_center_id: '' }));
    setPreview(null);
    setSearchParams({});
  }, [setSearchParams]);

  useEffect(() => {
    let mounted = true;
    const wcParam = searchParams.get('wc');
    async function loadWorkCenters() {
      try {
        const { data } = await api.get('/work-centers');
        const raw = data.work_centers || data || [];
        const active = raw.filter((wc) => wc.is_active !== false);
        const centers = (active.length ? active : raw).slice().sort((a, b) =>
          String(a.code || a.name || '').localeCompare(String(b.code || b.name || ''))
        );
        if (!mounted) return;
        setWorkCenters(centers);

        if (wcParam && centers.some((wc) => wc.id === wcParam)) {
          const wc = centers.find((c) => c.id === wcParam);
          const months = clampHorizonMonths(wc.horizon_months_default);
          const start = todayStr();
          setForm((f) => ({
            ...f,
            work_center_id: wc.id,
            horizon_start: f.work_center_id === wc.id ? f.horizon_start : start,
            horizon_end: f.work_center_id === wc.id ? f.horizon_end : addMonths(start, months),
          }));
        } else if (centers.length === 1) {
          const wc = centers[0];
          const months = clampHorizonMonths(wc.horizon_months_default);
          const start = todayStr();
          setForm((f) => {
            if (f.work_center_id === wc.id) return f;
            return {
              ...f,
              work_center_id: wc.id,
              horizon_start: start,
              horizon_end: addMonths(start, months),
            };
          });
          if (wcParam !== wc.id) setSearchParams({ wc: wc.id });
        } else if (wcParam && !centers.some((wc) => wc.id === wcParam)) {
          setForm((f) => ({ ...f, work_center_id: '' }));
          setSearchParams({});
        }
      } catch {
        if (!mounted) return;
        setWorkCenters([]);
      } finally {
        if (mounted) setAccessReady(true);
      }
    }
    loadWorkCenters();
    return () => {
      mounted = false;
    };
  }, [searchParams, setSearchParams]);

  const loadWaves = useCallback(() => {
    api.get('/campaigns/waves').then(({ data }) => setWaves(data.waves || []));
  }, []);

  useEffect(() => {
    if (!accessReady) return;
    loadWaves();
  }, [accessReady, loadWaves]);

  const runPreview = useCallback(async () => {
    if (!form.work_center_id) {
      setPreview(null);
      return;
    }
    setLoading(true);
    setError(null);
    setAckWarnings(false);
    try {
      const { data } = await api.post('/campaigns/waves/preview', { ...form, daily_goals: goals });
      setPreview(data);
    } catch (err) {
      setError(err.response?.data?.error || 'Preview failed');
      setPreview(null);
    } finally {
      setLoading(false);
    }
  }, [form, goals]);

  useEffect(() => {
    setGoals({});
  }, [form.work_center_id]);

  useEffect(() => {
    if (!accessReady || !form.work_center_id) return undefined;
    const t = setTimeout(runPreview, 500);
    return () => clearTimeout(t);
  }, [runPreview, accessReady, form.work_center_id]);

  const setGoal = useCallback((masterRecordId, value) => {
    const n = Math.floor(Number(value));
    setGoals((g) => ({ ...g, [masterRecordId]: Number.isFinite(n) && n > 0 ? n : 1 }));
  }, []);

  const selectedWc = workCenters.find((wc) => wc.id === form.work_center_id) || null;
  const campaigns = preview?.campaigns ?? NONE;
  const blockers = preview?.blockers ?? NONE;
  const warnings = preview?.warnings ?? NONE;
  const horizonDays = Number(preview?.horizon_working_days) || 0;
  const goalRows = useMemo(
    () => scheduleWithGoals(campaigns, goals, preview?.start_date || form.horizon_start),
    [campaigns, goals, preview?.start_date, form.horizon_start]
  );

  const riskIds = useMemo(() => {
    const ids = new Set();
    for (const warning of warnings) {
      if (warning.code === 'starvation' || warning.code === 'run_out_buffer') {
        if (warning.master_record_id) ids.add(warning.master_record_id);
      }
    }
    return ids;
  }, [warnings]);

  const metrics = useMemo(() => {
    let demand = 0;
    let coveredQty = 0;
    let risk = 0;

    for (const campaign of campaigns) {
      const demandQty = Number(campaign.demand_qty) || 0;
      const stockQty = (Number(campaign.fg_stock) || 0) + (Number(campaign.wip_stock) || 0);
      demand += demandQty;
      coveredQty += Math.min(demandQty, stockQty);
      if (partCover(campaign, horizonDays, riskIds) === 'risk') risk += 1;
    }

    return {
      campaigns: campaigns.length,
      risk,
      coveragePct: demand > 0 ? Math.round((coveredQty / demand) * 100) : campaigns.length ? 100 : null,
      canRelease: !!(preview?.can_release ?? preview?.can_lock),
    };
  }, [campaigns, horizonDays, preview, riskIds]);

  const blocked = !metrics.canRelease || blockers.length > 0;
  const canClickRelease =
    !!form.work_center_id &&
    !blocked &&
    (!warnings.length || ackWarnings) &&
    !releasing;

  const selectedWcWaves = useMemo(
    () =>
      form.work_center_id
        ? (waves || [])
            .filter((w) => w.work_center_id === form.work_center_id)
            .slice()
            .sort((a, b) => (b.horizon_index || 0) - (a.horizon_index || 0))
        : [],
    [waves, form.work_center_id]
  );

  const wcOptions = useMemo(
    () =>
      workCenters.map((wc) => ({
        value: wc.id,
        label: wc.code ? `${wc.code} · ${wc.name}` : wc.name,
      })),
    [workCenters]
  );

  async function handleRelease() {
    if (!canClickRelease) return;
    if (warnings.length) {
      const ok = await appConfirm({
        title: 'Acknowledge release warnings?',
        message: warnings.map((w) => w.reason).join('\n'),
        confirmLabel: 'Release anyway',
      });
      if (!ok) return;
    } else {
      const ok = await appConfirm({
        title: 'Release to floor?',
        message: `Create ${metrics.campaigns} demand-ranked campaigns with the daily goals you set. Each working day becomes a daily commitment for this work center.`,
        confirmLabel: 'Release to floor',
      });
      if (!ok) return;
    }

    setReleasing(true);
    setError(null);
    try {
      const { data } = await api.post('/campaigns/waves/release', {
        ...form,
        daily_goals: Object.fromEntries(goalRows.map((r) => [r.master_record_id, r.goal])),
        acknowledge_warnings: true,
      });
      await appAlert({
        title: 'Released to floor',
        message: `Created ${data.campaigns?.length || 0} campaigns. First campaign is active.`,
        tone: 'success',
      });
      loadWaves();
      navigate(`/production/today?wc=${form.work_center_id}`);
    } catch (err) {
      setError(err.response?.data?.error || 'Release failed');
    } finally {
      setReleasing(false);
    }
  }

  const showLobby = accessReady && !form.work_center_id;
  const hasIssues = blockers.length > 0 || warnings.length > 0;
  const subtitle = selectedWc
    ? [selectedWc.code, selectedWc.name].filter(Boolean).join(' — ')
    : '';
  const checksSummary = [
    blockers.length ? `${blockers.length} blocker${blockers.length === 1 ? '' : 's'}` : null,
    warnings.length ? `${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const queueSummary = preview
    ? [
        horizonDays ? `${horizonDays} working days` : null,
        `${metrics.campaigns} campaign${metrics.campaigns === 1 ? '' : 's'}`,
        metrics.coveragePct != null ? `${metrics.coveragePct}% covered` : null,
        metrics.risk ? `${metrics.risk} at risk` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : `${formatDisplayDate(form.horizon_start)} → ${formatDisplayDate(form.horizon_end)}`;

  return (
    <div className="mes-shell mes-shell-wide">
      <PageHeader
        eyebrow="Shop floor"
        title="Horizon Planner"
        subtitle={subtitle || undefined}
        actions={
          form.work_center_id ? (
            <>
              <button type="button" className="mes-btn mes-btn-secondary" onClick={runPreview} disabled={loading}>
                <RefreshCw size={15} />
                Refresh
              </button>
              <button
                type="button"
                className="mes-btn mes-btn-primary"
                disabled={!canClickRelease}
                title={
                  blocked
                    ? 'Resolve blockers before release'
                    : warnings.length && !ackWarnings
                      ? 'Acknowledge warnings in the panel before release'
                      : undefined
                }
                onClick={handleRelease}
              >
                {releasing ? 'Releasing…' : 'Release to floor'}
              </button>
            </>
          ) : null
        }
      />

      {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}

      {!accessReady ? (
        <SkeletonList embedded showHeader={false} showFilters={false} rows={4} cols={4} />
      ) : null}

      {accessReady && workCenters.length === 0 ? (
        <EmptyState
          icon={Factory}
          title="No work centers to plan"
          description="Create a work center in Masters before using Horizon Planner."
        />
      ) : null}

      {showLobby && workCenters.length > 0 ? (
        <section className="mes-card hp-lobby" aria-label="Work center lobby">
          <h2 className="hp-panel-title">Choose a work center</h2>
          <p className="muted hp-lead">Pick a floor to set the horizon, then review coverage and stock before release.</p>
          <div className="hp-lobby-list">
            {workCenters.map((wc) => {
              const wave = latestWaveForWc(waves, wc.id);
              return (
                <button
                  key={wc.id}
                  type="button"
                  className="mes-list-item hp-lobby-item"
                  onClick={() => selectWorkCenter(wc.id)}
                >
                  <div className="mes-list-item-top">
                    <p className="mes-list-item-title">
                      <TruncatedText>{wc.name}</TruncatedText>
                    </p>
                    {wave ? (
                      <StatusBadge status={wave.status}>{waveStatusLabel(wave.status)}</StatusBadge>
                    ) : (
                      <StatusBadge status="planned">No wave yet</StatusBadge>
                    )}
                  </div>
                  <p className="mes-list-item-meta hp-meta">
                    {wc.code || '—'}
                    {wave?.horizon_start
                      ? ` · Wave ${wave.horizon_index}: ${formatDisplayDate(wave.horizon_start)} → ${formatDisplayDate(wave.horizon_end)}`
                      : ''}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {form.work_center_id ? (
        <>
          <section className="mes-card hp-plan-bar" aria-label="Horizon settings">
            <div className="mes-filters hp-plan-fields">
              {workCenters.length > 1 ? (
                <label className="hp-wc-field">
                  Work center
                  <FormSearchSelect
                    value={form.work_center_id}
                    onChange={(value) => (value ? selectWorkCenter(value) : clearWorkCenter())}
                    options={wcOptions}
                    placeholder="Choose a work center"
                    emptyMessage="No work centers"
                  />
                </label>
              ) : null}
              <label>
                Horizon start
                <DateInput
                 
                  value={form.horizon_start}
                  onChange={(e) => setForm((f) => ({ ...f, horizon_start: e.target.value }))}
                />
              </label>
              <label>
                Horizon end
                <DateInput
                 
                  value={form.horizon_end}
                  onChange={(e) => setForm((f) => ({ ...f, horizon_end: e.target.value }))}
                />
              </label>
            </div>
          </section>

          {hasIssues ? (
            <section
              className={`mes-card hp-checks${blockers.length ? ' is-blocked' : ''}`}
              aria-label="Release checks"
            >
              <div className="hp-checks-head">
                <button
                  type="button"
                  className="hp-checks-toggle"
                  aria-expanded={checksOpen}
                  onClick={() => setChecksOpen((open) => !open)}
                >
                  <span className="hp-checks-icon" aria-hidden="true">
                    {blockers.length ? <OctagonAlert size={18} /> : <TriangleAlert size={18} />}
                  </span>
                  <span className="hp-checks-text">
                    <strong>{blockers.length ? 'Release blocked' : 'Review before release'}</strong>
                    <span>{checksSummary}</span>
                  </span>
                  <ChevronDown size={16} className={`hp-checks-chevron${checksOpen ? ' is-open' : ''}`} aria-hidden="true" />
                </button>
                {warnings.length && !blocked ? (
                  <label className="hp-ack">
                    <input
                      type="checkbox"
                      checked={ackWarnings}
                      onChange={(e) => setAckWarnings(e.target.checked)}
                    />
                    Acknowledge &amp; allow release
                  </label>
                ) : null}
              </div>
              {checksOpen ? (
                <ul className="hp-checks-list">
                  {blockers.map((blocker, index) => (
                    <li key={`b-${index}`} className="is-blocker">
                      <span className="hp-checks-dot" aria-hidden="true" />
                      <span>
                        <strong>Cannot release</strong>
                        {blocker.reason}
                      </span>
                    </li>
                  ))}
                  {warnings.map((warning, index) => (
                    <li key={`w-${index}`}>
                      <span className="hp-checks-dot" aria-hidden="true" />
                      <span>
                        <strong>{warningTitle(warning)}</strong>
                        {warning.reason}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}

          <section className="mes-card hp-queue" aria-label="Campaign queue">
            <header className="hp-queue-head">
              <div className="hp-queue-title">
                <h2 className="hp-panel-title">Campaign queue</h2>
                <p className="hp-queue-meta">{queueSummary}</p>
              </div>
              <SlidingPillBar className="mes-view-toggle" role="group" aria-label="View mode">
                <button
                  type="button"
                  className={`mes-view-toggle-btn${view === 'goals' ? ' is-active' : ''}`}
                  onClick={() => setView('goals')}
                >
                  <SlidersHorizontal size={16} />
                  Daily goals
                </button>
                <button
                  type="button"
                  className={`mes-view-toggle-btn${view === 'gantt' ? ' is-active' : ''}`}
                  onClick={() => setView('gantt')}
                >
                  <CalendarRange size={16} />
                  Gantt
                </button>
              </SlidingPillBar>
            </header>

            {loading && !preview ? (
              <div className="hp-queue-body">
                <SkeletonList embedded showHeader={false} showFilters={false} />
              </div>
            ) : null}

            {preview && view === 'goals' ? (
              <div className="hp-queue-body">
                {campaigns.length === 0 ? (
                  <EmptyState
                    icon={Factory}
                    title="No demand routable at this work center"
                    description="Nothing in this window has a schedulable activity-flow node on this center. Check AF routing, generate delivery schedules from blanket POs, or widen the horizon dates."
                  />
                ) : (
                  <HorizonGoalList
                    rows={goalRows}
                    horizonDays={horizonDays}
                    horizonEnd={form.horizon_end}
                    renderCover={(row) => <CoverBadge state={partCover(row, horizonDays, riskIds)} />}
                    onGoal={setGoal}
                  />
                )}
              </div>
            ) : null}

            {preview && view === 'gantt' ? (
              <div className="hp-queue-body hp-gantt-body">
                <HorizonGantt
                  campaigns={goalRows}
                  horizonStart={form.horizon_start}
                  starvationIds={[...riskIds]}
                />
              </div>
            ) : null}
          </section>

          {selectedWcWaves.length ? (
            <section className="mes-card hp-waves" aria-label="Earlier horizon waves">
              <h2 className="hp-panel-title">Earlier waves</h2>
              <ul className="hp-wave-list">
                {selectedWcWaves.slice(0, 12).map((wave) => (
                  <li key={wave.id}>
                    <span className="hp-wave-index">Wave {wave.horizon_index}</span>
                    <span className="hp-wave-window">
                      {formatDisplayDate(wave.horizon_start)} → {formatDisplayDate(wave.horizon_end)}
                    </span>
                    <StatusBadge status={wave.status}>{waveStatusLabel(wave.status)}</StatusBadge>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
