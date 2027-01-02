import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { CheckCircle2, MapPin, Package, RefreshCw, XCircle } from 'lucide-react';
import api from '../api/client';
import { useSocket } from '../socket/socketContext';
import { PageHeader, MetricCard, EmptyState, TruncatedText, SkeletonDetail } from '../components/mes';
import { formatDisplayDateTime } from '../utils/dateFormat';
import ProductionCardFlowChart from './ProductionCardFlowChart';
import ProductionLotCardPreview from './ProductionLotCardPreview';

function hoursText(seconds) {
  if (seconds == null) return null;
  const h = seconds / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}

function statusLabel(status) {
  return String(status || '').replace(/_/g, ' ');
}

/** One lot's journey: activity flow with step status, its lot card, and every signed entry. */
export default function ProductionLotTrackingPage() {
  const { id } = useParams();
  const { subscribe } = useSocket();
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(
    async ({ silent = false } = {}) => {
      if (!id) return;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const { data } = await api.get(`/production/lots/${id}/tracking`);
        setDetail(data);
      } catch (err) {
        setError(err.response?.data?.error || 'Unable to load lot tracking.');
        setDetail(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [id]
  );

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => subscribe('production:updated', () => load({ silent: true })), [subscribe, load]);

  const lot = detail?.lot;
  const steps = useMemo(() => {
    const ops = (detail?.tracking || []).filter((t) => t.schedulable || t.outsource);
    return { done: ops.filter((t) => t.status === 'done').length, total: ops.length };
  }, [detail?.tracking]);

  const previewLots = useMemo(
    () => (lot ? [{ id: lot.id, lot_number: lot.lot_number, status: lot.status, created_at: lot.created_at }] : []),
    [lot]
  );

  if (loading && !detail) {
    return (
      <main className="mes-shell">
        <SkeletonDetail />
      </main>
    );
  }

  if (error && !lot) {
    return (
      <main className="mes-shell">
        <EmptyState title="Lot not found" description={error} />
      </main>
    );
  }

  const entries = detail?.entries || [];

  return (
    <main className="mes-shell mes-shell-wide">
      <PageHeader
        eyebrow="Production tracking"
        title={lot?.lot_number || 'Lot'}
        subtitle={
          [
            lot?.component_name,
            lot?.component_number,
            lot?.split_from_lot_number ? `Split from ${lot.split_from_lot_number}` : null,
          ]
            .filter(Boolean)
            .join(' · ') || null
        }
        actions={
          <>
            <span className="prod-lot-status">{statusLabel(lot?.status)}</span>
            <button
              type="button"
              className="mes-btn mes-btn-secondary"
              onClick={() => load()}
              disabled={loading}
            >
              <RefreshCw size={16} />
              Refresh
            </button>
          </>
        }
      />

      {error ? <p className="error-message">{error}</p> : null}

      <div className="mes-metric-grid">
        <MetricCard label="Lot quantity" value={lot?.quantity ?? 0} icon={Package} />
        <MetricCard label="Rejected" value={lot?.scrap_qty ?? 0} icon={XCircle} />
        <MetricCard
          label="Steps done"
          value={steps.total ? `${steps.done} / ${steps.total}` : '—'}
          icon={CheckCircle2}
        />
        <MetricCard
          label="Now at"
          value={lot?.merged_into_lot_number ? `Merged into ${lot.merged_into_lot_number}` : lot?.current_node_label || statusLabel(lot?.status) || '—'}
          hint={lot?.work_center_code || null}
          icon={MapPin}
        />
      </div>

      <section className="pc-track-panel">
        <div className="pc-track-panel-head">
          <h2>Activity work flow</h2>
          <p className="muted">Select a step to see who ran it.</p>
        </div>
        <div className="pc-track-panel-body">
          <ProductionCardFlowChart flow={detail?.flow} tracking={detail?.tracking}>
            <ProductionLotCardPreview
              card={{ component_label: lot?.component_name || lot?.component_number }}
              lots={previewLots}
              refreshKey={detail}
            />
          </ProductionCardFlowChart>
        </div>
      </section>

      <section className="pc-track-panel" style={{ marginTop: 20 }}>
        <div className="pc-track-panel-head">
          <h2>Lot card entries</h2>
          <p className="muted">Every signed entry on this lot, in order.</p>
        </div>
        {entries.length ? (
          <div className="employees-table-wrap" style={{ margin: 0 }}>
            <table className="app-table prod-lots-table">
              <thead>
                <tr>
                  <th>Operation</th>
                  <th>Operator</th>
                  <th>Machine</th>
                  <th className="num">Good</th>
                  <th className="num">Rejected</th>
                  <th className="num">Goal</th>
                  <th className="num">Efficiency</th>
                  <th>Signed</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <strong>{e.operation_label || '—'}</strong>
                      {e.work_center_code || (e.lot_number && e.lot_number !== lot?.lot_number) ? (
                        <span className="prod-lots-sub">
                          {[
                            e.work_center_code,
                            e.lot_number && e.lot_number !== lot?.lot_number ? `from ${e.lot_number}` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <TruncatedText>{e.employee_name || '—'}</TruncatedText>
                      {e.employee_code ? <span className="prod-lots-sub">{e.employee_code}</span> : null}
                    </td>
                    <td>
                      {e.machine_label || '—'}
                      {e.worked_seconds != null ? (
                        <span className="prod-lots-sub">{hoursText(e.worked_seconds)}</span>
                      ) : null}
                    </td>
                    <td className="num">{e.good_qty}</td>
                    <td className="num">{e.scrap_qty || '—'}</td>
                    <td className="num">{e.goal_qty ?? '—'}</td>
                    <td className="num">{e.efficiency_pct != null ? `${e.efficiency_pct}%` : '—'}</td>
                    <td className="muted" style={{ whiteSpace: 'nowrap' }}>
                      {formatDisplayDateTime(e.signed_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No signed entries on this lot yet.</p>
        )}
      </section>
    </main>
  );
}
