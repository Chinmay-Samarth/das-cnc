import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, X } from 'lucide-react';
import api from '../../api/client';
import { useAuth } from '../../auth/authContext';
import { useProductionRealtime } from '../../socket/socketContext';
import { appAlert } from '../../components/dialog';
import { StatusBadge, TruncatedText, SkeletonList } from '../../components/mes';

function initials(name) {
  if (!name) return '?';
  return name
    .split(/\s+/)
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function itemVisibleOnBoard(item, boardDate) {
  const wd = item?.work_date;
  if (!wd) return item?.kind === 'lot';
  if (wd > boardDate) return false;
  const st = String(item.status || '').toUpperCase();
  if (st === 'RUNNING') return true;
  if (st === 'READY') return wd === boardDate;
  if (['IN_PROCESS', 'RECEIVED'].includes(st)) return wd <= boardDate;
  return false;
}

function isRunningItem(item) {
  const st = String(item.data?.status || '').toUpperCase();
  if (st === 'RUNNING') return true;
  return item.kind === 'lot' && ['IN_PROCESS', 'RECEIVED'].includes(st);
}

function buildJobItems(board) {
  const opCards = board?.op_cards || [];
  if (opCards.length) return opCards.map((op) => ({ kind: 'op_card', data: op, id: op.id }));
  return [
    ...(board?.lots || []).map((lot) => ({ kind: 'lot', data: lot, id: lot.id })),
    ...(board?.cards || []).map((card) => ({ kind: 'card', data: card, id: card.id })),
  ];
}

function splitQueue(items, boardDate) {
  const running = [];
  const today = [];
  for (const item of items) {
    if (!itemVisibleOnBoard(item.data, boardDate)) continue;
    if (isRunningItem(item)) running.push(item);
    else if (String(item.data.status || '').toUpperCase() === 'READY') today.push(item);
  }
  return { running, today };
}

function remainingForItem(item) {
  const d = item.data;
  if (item.kind === 'op_card') {
    return Math.max(0, Number(d.target_quantity || 0) - Number(d.good_qty || 0));
  }
  if (item.kind === 'lot') return Number(d.quantity || 0);
  return Number(
    d.remaining_qty ??
      Math.max(
        0,
        Number(d.day_goal ?? Number(d.target_quantity) + Number(d.overdue_quantity)) -
          Number(d.total_good_produced || 0)
      )
  );
}

function trackingIdFor(item) {
  const d = item.data;
  return item.kind === 'card' ? d.id : d.production_card_id || d.parent_production_card_id || null;
}

function JobRow({ item, operators, canReassign, busy, onReassign, onTrack }) {
  const d = item.data;
  const running = isRunningItem(item);
  const label = item.kind === 'op_card' ? d.op_card_number : item.kind === 'lot' ? d.lot_number : d.card_number;
  const subtitle =
    item.kind === 'card'
      ? [d.component_label, d.customer_name].filter(Boolean).join(' · ')
      : [d.current_node_label, item.kind === 'op_card' ? d.lot_number : null].filter(Boolean).join(' · ');
  const trackingId = trackingIdFor(item);

  return (
    <div className={`sf-job${running ? ' is-running' : ''}`}>
      <div className="sf-job-head">
        <strong className="sf-job-number">{label || '—'}</strong>
        <StatusBadge status={d.status || 'READY'} />
      </div>
      {subtitle ? <TruncatedText className="sf-job-sub">{subtitle}</TruncatedText> : null}
      <div className="sf-job-foot">
        <span className="sf-job-remaining">
          Remaining <strong>{remainingForItem(item)}</strong>
        </span>
        <div className="sf-job-actions">
          {canReassign ? (
            <select
              className="sf-job-operator"
              value={d.assigned_employee_id || ''}
              disabled={busy}
              onChange={(e) => onReassign(item, e.target.value)}
              aria-label={`Operator for ${label}`}
            >
              <option value="" disabled>
                Unassigned
              </option>
              {operators.map((op) => (
                <option key={op.employee_id} value={op.employee_id}>
                  {op.full_name}
                </option>
              ))}
            </select>
          ) : (
            <span className="sf-job-operator-name">{d.assigned_employee_name || 'Unassigned'}</span>
          )}
          {trackingId ? (
            <button
              type="button"
              className="mes-btn mes-btn-secondary sf-job-track"
              onClick={() => onTrack(trackingId)}
              title="Open job card tracking"
            >
              <ExternalLink size={13} />
              Track
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Slide-over for one work center: queue, operators, reassign, acting manager, tracking. */
export default function WorkCenterPanel({ workCenter, date, onClose }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [board, setBoard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const wcId = workCenter?.id;
  const canPinActingRole = user?.accessLevel === 'ADMIN' || user?.accessLevel === 'SUPERVISOR';

  const load = useCallback(
    async ({ silent = false } = {}) => {
      if (!wcId) return;
      if (!silent) setLoading(true);
      try {
        const { data } = await api.get(`/production/work-centers/${wcId}/board`, {
          params: { date },
        });
        setBoard(data);
        setError('');
      } catch (err) {
        setError(err.response?.data?.error || 'Unable to load this work center.');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [wcId, date]
  );

  useEffect(() => {
    load();
  }, [load]);

  const onRealtime = useCallback(() => load({ silent: true }), [load]);
  useProductionRealtime(onRealtime, [onRealtime]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const items = useMemo(() => buildJobItems(board), [board]);
  const { running, today } = useMemo(() => splitQueue(items, date), [items, date]);
  const operators = board?.operator_loads || [];
  const canReassign = !!board?.can_reassign;
  const canPinActing = canPinActingRole && !!board?.can_pin_acting && !!board?.manager_unavailable;
  const completedToday = operators.reduce((s, op) => s + Number(op.completed_ops ?? 0), 0);
  const remaining = [...running, ...today].reduce((s, item) => s + remainingForItem(item), 0);

  async function handleReassign(item, employeeId) {
    const d = item.data;
    if (!employeeId || employeeId === d.assigned_employee_id) return;
    const path =
      item.kind === 'op_card'
        ? `/production/op-cards/${d.id}/reassign`
        : item.kind === 'lot'
          ? `/production/lots/${d.id}/reassign`
          : `/production/cards/${d.id}/reassign`;
    setBusy(true);
    try {
      await api.post(path, { employee_id: employeeId, work_date: date });
      await load({ silent: true });
    } catch (err) {
      await appAlert({
        title: 'Could not change operator',
        message: err.response?.data?.error || 'Reassign failed.',
        tone: 'danger',
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleActingManager(employeeId) {
    if (!employeeId) return;
    setBusy(true);
    try {
      await api.post(`/production/work-centers/${wcId}/acting-manager`, {
        employee_id: employeeId,
        work_date: date,
      });
      await load({ silent: true });
    } catch (err) {
      await appAlert({
        title: 'Could not set acting manager',
        message: err.response?.data?.error || 'Request failed.',
        tone: 'danger',
      });
    } finally {
      setBusy(false);
    }
  }

  const renderJobs = (list) =>
    list.map((item) => (
      <JobRow
        key={`${item.kind}-${item.id}`}
        item={item}
        operators={operators}
        canReassign={canReassign}
        busy={busy}
        onReassign={handleReassign}
        onTrack={(id) => navigate(`/production/cards/${id}`)}
      />
    ));

  return createPortal(
    <div className="sf-panel-backdrop" onMouseDown={onClose}>
      <aside
        className="sf-panel"
        role="dialog"
        aria-label={`${workCenter?.name || 'Work center'} details`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="sf-panel-head">
          <div>
            <p className="sf-panel-eyebrow">{workCenter?.code || 'Work center'}</p>
            <h2 className="sf-panel-title">{workCenter?.name}</h2>
            <p className="sf-panel-kpis">
              Remaining <strong>{remaining}</strong> · {running.length + today.length} open
              {completedToday ? ` · ${completedToday} done today` : ''}
            </p>
          </div>
          <button type="button" className="sf-panel-close" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </header>

        <div className="sf-panel-body">
          {error ? <p className="error-message">{error}</p> : null}

          <section className="sf-panel-section">
            <p className="sf-panel-label">Manager</p>
            <p className="sf-panel-text">
              {board?.manager_unavailable
                ? board?.acting_employee?.full_name
                  ? `Acting: ${board.acting_employee.full_name}${board.contingency_pinned ? ' (pinned)' : ''}`
                  : 'Manager absent — no acting manager yet'
                : workCenter?.manager_name || 'Assigned manager'}
            </p>
            {canPinActing ? (
              <select
                className="sf-panel-select"
                value=""
                disabled={busy}
                onChange={(e) => handleActingManager(e.target.value)}
                aria-label="Set acting manager"
              >
                <option value="">Set acting manager…</option>
                {operators.map((op) => (
                  <option key={op.employee_id} value={op.employee_id}>
                    {op.full_name}
                  </option>
                ))}
              </select>
            ) : null}
          </section>

          <section className="sf-panel-section">
            <p className="sf-panel-label">Operators</p>
            {operators.length ? (
              <ul className="sf-operator-list">
                {operators.map((op) => (
                  <li key={op.employee_id}>
                    <span className="mes-avatar sf-operator-avatar">{initials(op.full_name)}</span>
                    <span className="sf-operator-name">{op.full_name}</span>
                    <span className="sf-operator-load">
                      {Number(op.backlog ?? 0)} open
                      {Number(op.completed_ops ?? 0) ? ` · ${op.completed_ops} done` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sf-panel-text muted">No operators linked to this work center.</p>
            )}
          </section>

          {loading && !board ? (
            <SkeletonList embedded showHeader={false} showFilters={false} />
          ) : (
            <>
              {running.length ? (
                <section className="sf-panel-section">
                  <p className="sf-panel-label">Running now</p>
                  {renderJobs(running)}
                </section>
              ) : null}
              {today.length ? (
                <section className="sf-panel-section">
                  <p className="sf-panel-label">Today&apos;s queue</p>
                  {renderJobs(today)}
                </section>
              ) : null}
              {!running.length && !today.length ? (
                <p className="sf-panel-text muted">No work for today.</p>
              ) : null}
            </>
          )}
        </div>
      </aside>
    </div>,
    document.body
  );
}
