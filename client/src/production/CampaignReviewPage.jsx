import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CalendarRange, ChevronDown, Factory, Layers, ListOrdered, RefreshCw, Warehouse } from 'lucide-react';
import api from '../api/client';
import { useAuth } from '../auth/authContext';
import {
  PageHeader,
  EmptyState,
  AlertBanner,
  StatusBadge,
  TruncatedText,
  SkeletonList,
} from '../components/mes';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import { appAlert, appConfirm } from '../components/dialog';
import { formatDisplayDate } from '../utils/dateFormat';

function pctLabel(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `${Number(n)}%`;
}

function qty(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return Number(n).toLocaleString('en-IN');
}

function days(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return `${Number(n).toFixed(1)}d`;
}

function waveStatusLabel(status) {
  if (status === 'planning') return 'Ready to release';
  if (status === 'in_progress') return 'In progress';
  return status || '—';
}

function CollapsibleSection({ id, title, summary, children }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`cr-collapse${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="cr-collapse-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="cr-collapse-title">{title}</span>
        {summary ? <span className="cr-collapse-summary">{summary}</span> : null}
        <ChevronDown size={16} className="cr-collapse-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div id={id} className="cr-collapse-body">
          {children}
        </div>
      ) : null}
    </section>
  );
}

function CampaignDetail({ campaign }) {
  if (!campaign) {
    return (
      <EmptyState
        icon={Layers}
        title="Select a campaign"
        description="Pick a campaign from the queue to review demand, coverage, and the daily rope."
      />
    );
  }

  const demand = campaign.horizon_demand_qty ?? campaign.target_quantity;
  const schedules = campaign.coverage?.schedules || [];
  const cards = campaign.cards || [];
  const pct = Math.min(100, Number(campaign.pct_complete) || 0);
  const coverageSummary = `${pctLabel(campaign.coverage?.pct_covered)} · ${qty(campaign.coverage?.covered_qty)} / ${qty(campaign.coverage?.schedule_qty)}`;
  const ropeSummary = cards.length ? `${cards.length} cards · ${campaign.open_card_count ?? 0} open` : 'No cards';
  const ropeMeta = [
    campaign.rope_end_date ? `Rope ends ${formatDisplayDate(campaign.rope_end_date)}` : null,
    campaign.next_card_date ? `Next card ${formatDisplayDate(campaign.next_card_date)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const capacity = [
    ['Est. hours', campaign.estimated_hours ?? '—'],
    ['Prod. days', campaign.production_days ?? '—'],
    ['Run-out', days(campaign.run_out_days)],
    ['FG stock', qty(campaign.fg_stock)],
    ['WIP stock', qty(campaign.wip_stock)],
    ['Setup', campaign.setup_time_minutes != null ? `${campaign.setup_time_minutes} min` : '—'],
    ['Run', campaign.run_time_per_unit_minutes != null ? `${campaign.run_time_per_unit_minutes} min/pc` : '—'],
    ['Scrap', qty(campaign.scrap_quantity)],
  ];

  return (
    <div className="cr-detail">
      <header className="cr-detail-head">
        <div className="cr-detail-title">
          <p className="cr-detail-rank">Rank #{campaign.demand_rank}</p>
          <h2>
            <TruncatedText>{campaign.component_label || 'Component'}</TruncatedText>
          </h2>
          {ropeMeta ? <p className="cr-detail-meta">{ropeMeta}</p> : null}
        </div>
        <StatusBadge status={campaign.status}>{campaign.status}</StatusBadge>
      </header>

      <div className="cr-progress-block">
        <div className="cr-facts">
          <span>
            Demand <strong>{qty(demand)}</strong>
          </span>
          <span>
            Good <strong>{qty(campaign.good_quantity)}</strong>
          </span>
          <span>
            Remaining <strong>{qty(campaign.remaining_qty)}</strong>
          </span>
          <span className="cr-facts-pct">
            <strong>{pctLabel(campaign.pct_complete)}</strong> complete
          </span>
        </div>
        <div className="cr-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="cr-progress-bar" style={{ width: `${pct}%` }} />
        </div>
      </div>

      <section>
        <h3 className="cr-subtitle">Capacity</h3>
        <dl className="cr-capacity-grid">
          {capacity.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <div className="cr-collapse-group">
        <CollapsibleSection id={`cr-coverage-${campaign.id}`} title="Delivery coverage" summary={coverageSummary}>
          {!schedules.length ? (
            <p className="muted cr-empty-note">No schedule coverage rows for this campaign.</p>
          ) : (
            <div className="data-table-wrap">
              <table className="app-table">
                <thead>
                  <tr>
                    <th className="col-sno">#</th>
                    <th>Schedule</th>
                    <th>Due</th>
                    <th>Qty</th>
                    <th>Covered</th>
                    <th>Left</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {schedules.map((s, index) => (
                    <tr key={s.id}>
                      <td className="col-sno">{index + 1}</td>
                      <td>{s.schedule_number || s.delivery_schedule_id?.slice(0, 8) || '—'}</td>
                      <td>{s.due_date ? formatDisplayDate(s.due_date) : '—'}</td>
                      <td>{qty(s.schedule_qty)}</td>
                      <td>{qty(s.covered_qty)}</td>
                      <td>{qty(s.remaining_qty)}</td>
                      <td>
                        {s.at_risk ? <StatusBadge status="overdue">At risk</StatusBadge> : null}
                        {!s.at_risk && s.remaining_qty <= 0 ? <StatusBadge status="completed">Met</StatusBadge> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CollapsibleSection>

        <CollapsibleSection id={`cr-rope-${campaign.id}`} title="Daily rope" summary={ropeSummary}>
          {!cards.length ? (
            <p className="muted cr-empty-note">No daily cards generated for this campaign yet.</p>
          ) : (
            <ul className="cr-rope-list">
              {cards.map((card) => (
                <li key={card.id}>
                  <Link to={`/production/cards/${card.id}`} className="cr-rope-row">
                    <span className="cr-rope-day">Day {card.day_index ?? '—'}</span>
                    <span className="cr-rope-main">
                      <span className="cr-rope-number">{card.card_number || 'Card'}</span>
                      <span className="cr-rope-sub">
                        {card.work_date ? formatDisplayDate(card.work_date) : '—'} · {qty(card.total_good_produced)} /{' '}
                        {qty(card.target_quantity)} good
                        {card.lot_minted_at ? ' · Lot minted' : ''}
                      </span>
                    </span>
                    <StatusBadge status={card.status}>{card.status}</StatusBadge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CollapsibleSection>
      </div>
    </div>
  );
}

export default function CampaignReviewPage() {
  const navigate = useNavigate();
  const { hasAccess } = useAuth();
  const canRerank = hasAccess('SUPERVISOR');
  const [searchParams, setSearchParams] = useSearchParams();
  const [workCenters, setWorkCenters] = useState([]);
  const [accessReady, setAccessReady] = useState(false);
  const [selectedWc, setSelectedWc] = useState('');
  const [review, setReview] = useState(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState('');
  const [loading, setLoading] = useState(false);
  const [stockBusy, setStockBusy] = useState(false);
  const [rerankBusy, setRerankBusy] = useState(false);
  const [error, setError] = useState(null);

  const wcParam = searchParams.get('wc') || '';
  const waveParam = searchParams.get('wave') || '';
  const campaignParam = searchParams.get('campaign') || '';

  const selectWorkCenter = useCallback(
    (wcId) => {
      setSelectedWc(wcId);
      const next = { wc: wcId };
      if (waveParam) next.wave = waveParam;
      setSearchParams(next);
    },
    [setSearchParams, waveParam]
  );

  const clearWorkCenter = useCallback(() => {
    setSelectedWc('');
    setReview(null);
    setSelectedCampaignId('');
    setSearchParams({});
  }, [setSearchParams]);

  useEffect(() => {
    let mounted = true;
    async function loadWcs() {
      try {
        const { data } = await api.get('/work-centers');
        const raw = data.work_centers || data || [];
        const active = raw.filter((wc) => wc.is_active !== false);
        const centers = (active.length ? active : raw)
          .slice()
          .sort((a, b) => String(a.code || a.name || '').localeCompare(String(b.code || b.name || '')));
        if (!mounted) return;
        setWorkCenters(centers);

        if (wcParam && centers.some((wc) => wc.id === wcParam)) {
          setSelectedWc(wcParam);
        } else if (centers.length === 1) {
          setSelectedWc(centers[0].id);
          if (wcParam !== centers[0].id) setSearchParams({ wc: centers[0].id });
        } else if (wcParam && !centers.some((wc) => wc.id === wcParam)) {
          setSelectedWc('');
          setSearchParams({});
        }
      } catch {
        if (mounted) setWorkCenters([]);
      } finally {
        if (mounted) setAccessReady(true);
      }
    }
    loadWcs();
    return () => {
      mounted = false;
    };
  }, [wcParam, setSearchParams]);

  const loadReview = useCallback(async () => {
    if (!selectedWc) {
      setReview(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const params = {};
      if (waveParam) params.wave_id = waveParam;
      const { data } = await api.get(`/campaigns/work-centers/${selectedWc}/wave-review`, { params });
      setReview(data);
      const camps = data.campaigns || [];
      const prefer =
        (campaignParam && camps.find((c) => c.id === campaignParam)?.id) ||
        camps.find((c) => c.status === 'active')?.id ||
        camps[0]?.id ||
        '';
      setSelectedCampaignId((prev) => (prev && camps.some((c) => c.id === prev) ? prev : prefer));
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load campaign review');
      setReview(null);
    } finally {
      setLoading(false);
    }
  }, [selectedWc, waveParam, campaignParam]);

  useEffect(() => {
    if (!accessReady || !selectedWc) return;
    loadReview();
  }, [accessReady, selectedWc, loadReview]);

  const selectedCampaign = useMemo(
    () => (review?.campaigns || []).find((c) => c.id === selectedCampaignId) || null,
    [review, selectedCampaignId]
  );

  const wcOptions = useMemo(
    () =>
      workCenters.map((wc) => ({
        value: wc.id,
        label: wc.code ? `${wc.code} · ${wc.name}` : wc.name,
      })),
    [workCenters]
  );

  const queuedCount = review?.kpis?.queued_count || 0;
  const showLobby = accessReady && !selectedWc;
  const kpis = review?.kpis;
  const wave = review?.wave;
  const campaigns = review?.campaigns || [];
  const selectedWcRow = workCenters.find((wc) => wc.id === selectedWc) || review?.work_center || null;
  const subtitle = selectedWcRow ? [selectedWcRow.code, selectedWcRow.name].filter(Boolean).join(' — ') : '';

  const queueSummary = kpis
    ? [
        kpis.days_remaining != null ? `${kpis.days_remaining} days left` : null,
        `${pctLabel(kpis.pct_complete)} complete`,
        `${kpis.active_count || 0} active`,
        `${kpis.queued_count || 0} queued`,
        kpis.completed_count ? `${kpis.completed_count} done` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  function onSelectCampaign(id) {
    setSelectedCampaignId(id);
    const next = { wc: selectedWc };
    if (wave?.id) next.wave = wave.id;
    if (id) next.campaign = id;
    setSearchParams(next);
  }

  async function handleRefreshStock() {
    if (!selectedWc || stockBusy) return;
    setStockBusy(true);
    setError(null);
    try {
      const { data } = await api.post(`/campaigns/work-centers/${selectedWc}/wave-review/refresh-stock`, {
        wave_id: wave?.id || waveParam || undefined,
      });
      setReview(data);
      await appAlert({
        title: 'Stock refreshed',
        message: 'FG/WIP and run-out days updated for this wave.',
        tone: 'success',
      });
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to refresh stock');
    } finally {
      setStockBusy(false);
    }
  }

  async function handleRerank() {
    if (!selectedWc || !canRerank || rerankBusy || queuedCount < 1) return;
    const ok = await appConfirm({
      title: 'Re-rank queued campaigns?',
      message:
        'Live FG/WIP will be recomputed, then queued campaigns will be re-ordered by TOC priority. The active campaign stays on the floor.',
      confirmLabel: 'Re-rank queue',
    });
    if (!ok) return;

    setRerankBusy(true);
    setError(null);
    try {
      const { data } = await api.post(`/campaigns/work-centers/${selectedWc}/wave-review/rerank`, {
        wave_id: wave?.id || waveParam || undefined,
      });
      setReview(data);
      await appAlert({
        title: data.reranked === false ? 'Nothing to re-rank' : 'Queue re-ranked',
        message:
          data.reranked === false
            ? data.message || 'No queued campaigns.'
            : 'Queued campaigns reordered. Active campaign unchanged.',
        tone: 'success',
      });
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to re-rank queue');
    } finally {
      setRerankBusy(false);
    }
  }

  return (
    <div className="mes-shell mes-shell-wide">
      <PageHeader
        eyebrow="Shop floor"
        title="Campaigns"
        subtitle={subtitle || undefined}
        actions={
          selectedWc ? (
            <>
              <button type="button" className="mes-btn mes-btn-secondary" onClick={loadReview} disabled={loading}>
                <RefreshCw size={15} />
                Refresh
              </button>
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => navigate(`/production/horizon-planner?wc=${selectedWc}`)}
              >
                <CalendarRange size={15} />
                Horizon Planner
              </button>
            </>
          ) : null
        }
      />

      {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}

      {!accessReady ? <SkeletonList embedded showHeader={false} showFilters={false} rows={4} cols={4} /> : null}

      {accessReady && workCenters.length === 0 ? (
        <EmptyState icon={Factory} title="No work centers" description="Create a work center before reviewing campaigns." />
      ) : null}

      {showLobby && workCenters.length > 0 ? (
        <section className="mes-card hp-lobby" aria-label="Work center lobby">
          <h2 className="hp-panel-title">Choose a work center</h2>
          <p className="muted hp-lead">
            Review the current horizon wave — demand, coverage, FG/WIP buffer, and when each campaign rope ends.
          </p>
          <div className="hp-lobby-list">
            {workCenters.map((wc) => (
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
                </div>
                <p className="mes-list-item-meta hp-meta">
                  {wc.code || '—'}
                  {wc.hours_per_day ? ` · ${wc.hours_per_day} h/day` : ''}
                </p>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {selectedWc ? (
        <>
          <section className="mes-card cr-bar" aria-label="Work center and wave">
            {workCenters.length > 1 ? (
              <label className="cr-bar-field">
                Work center
                <FormSearchSelect
                  value={selectedWc}
                  onChange={(value) => (value ? selectWorkCenter(value) : clearWorkCenter())}
                  options={wcOptions}
                  placeholder="Choose a work center"
                  emptyMessage="No work centers"
                />
              </label>
            ) : null}
            {wave ? (
              <div className="cr-bar-wave">
                <span className="cr-bar-label">Wave #{wave.horizon_index}</span>
                <span className="cr-bar-window">
                  {formatDisplayDate(wave.horizon_start)} → {formatDisplayDate(wave.horizon_end)}
                  {wave.hours_per_day ? ` · ${wave.hours_per_day} h/day` : ''}
                </span>
                <StatusBadge status={wave.status}>{waveStatusLabel(wave.status)}</StatusBadge>
              </div>
            ) : null}
          </section>

          {loading && !review ? <SkeletonList embedded showHeader={false} showFilters={false} /> : null}

          {!loading && review && !wave ? (
            <EmptyState
              icon={Layers}
              title="No horizon wave yet"
              description="Release a wave from Horizon Planner to review campaigns for this work center."
              actionLabel="Open Horizon Planner"
              onAction={() => navigate(`/production/horizon-planner?wc=${selectedWc}`)}
            />
          ) : null}

          {wave ? (
            <div className="cr-layout">
              <section className="mes-card cr-queue" aria-label="Campaign queue">
                <header className="cr-card-head">
                  <div className="cr-card-title">
                    <h2 className="hp-panel-title">Campaign queue</h2>
                    {queueSummary ? <p className="cr-card-meta">{queueSummary}</p> : null}
                  </div>
                  <div className="cr-card-actions">
                    <button
                      type="button"
                      className="cr-icon-btn"
                      onClick={handleRefreshStock}
                      disabled={loading || stockBusy}
                      title={stockBusy ? 'Refreshing stock…' : 'Refresh FG/WIP stock'}
                      aria-label="Refresh stock"
                    >
                      <Warehouse size={16} />
                    </button>
                    <button
                      type="button"
                      className="cr-icon-btn"
                      onClick={handleRerank}
                      disabled={loading || rerankBusy || !canRerank || queuedCount < 1}
                      title={
                        !canRerank
                          ? 'Manager access required'
                          : queuedCount < 1
                            ? 'No queued campaigns'
                            : rerankBusy
                              ? 'Re-ranking…'
                              : 'Re-rank queued campaigns'
                      }
                      aria-label="Re-rank queue"
                    >
                      <ListOrdered size={16} />
                    </button>
                  </div>
                </header>

                {!campaigns.length ? (
                  <div className="cr-card-body">
                    <EmptyState icon={Layers} title="No campaigns in this wave" description="This wave has no campaign rows." />
                  </div>
                ) : (
                  <ul className="cr-queue-list">
                    {campaigns.map((c) => (
                      <li key={c.id}>
                        <button
                          type="button"
                          className={`cr-queue-item${selectedCampaignId === c.id ? ' is-selected' : ''}`}
                          onClick={() => onSelectCampaign(c.id)}
                        >
                          <span className="cr-queue-rank">#{c.demand_rank}</span>
                          <span className="cr-queue-main">
                            <span className="cr-queue-name">
                              <TruncatedText>{c.component_label || 'Component'}</TruncatedText>
                            </span>
                            <span className="cr-queue-sub">
                              {qty(c.good_quantity)} / {qty(c.target_quantity)} good
                              {c.run_out_days != null ? ` · run-out ${days(c.run_out_days)}` : ''}
                            </span>
                            <span className="cr-queue-progress" aria-hidden="true">
                              <span style={{ width: `${Math.min(100, Number(c.pct_complete) || 0)}%` }} />
                            </span>
                          </span>
                          <StatusBadge status={c.status}>{c.status}</StatusBadge>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="mes-card cr-detail-card" aria-label="Campaign detail">
                <CampaignDetail key={selectedCampaign?.id || 'none'} campaign={selectedCampaign} />
              </section>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
