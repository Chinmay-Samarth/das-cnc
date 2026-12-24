import { formatDisplayDateTime } from '../utils/dateFormat';

function lateHours(dueAt) {
  const t = new Date(dueAt).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, (Date.now() - t) / 3600000);
}

function lateLabel(hours) {
  const h = Math.floor(hours);
  if (h < 1) return '<1h';
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  const rest = h % 24;
  return rest ? `${d}d ${rest}h` : `${d}d`;
}

function formatQty(qty) {
  const n = Number(qty);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

export function toDelayRows(notifications) {
  return notifications
    .map((n) => {
      const p = n.payload || {};
      return { n, p, hours: lateHours(p.due_at) };
    })
    .sort((a, b) => b.hours - a.hours);
}

export default function DelayedProductionTable({ rows, onOpen, busyId, embedded = false }) {
  return (
    <div className={embedded ? 'notif-delay is-embedded' : 'mes-card notif-delay'}>
      <div className="notif-delay-scroll">
        <table className="notif-delay-table">
          <thead>
            <tr>
              <th>Lot</th>
              <th>Component</th>
              <th>Step</th>
              <th>Work center / Supplier</th>
              <th className="notif-delay-num">Qty</th>
              <th>Due</th>
              <th className="notif-delay-num">Late by</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ n, p, hours }) => (
              <tr
                key={n.id}
                tabIndex={0}
                className={`${n.status === 'unread' ? 'is-unread' : ''}${busyId === n.id ? ' is-busy' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpen(n);
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.stopPropagation();
                  onOpen(n);
                }}
                title={n.body || ''}
              >
                <td className="notif-delay-lot">
                  {p.lot_number || (p.lot_id ? String(p.lot_id).slice(0, 8) : '—')}
                </td>
                <td>{p.component || '—'}</td>
                <td>
                  <span className="notif-delay-step-cell">
                    {p.step_no ? <span className="notif-delay-step">{p.step_no}</span> : null}
                    <span>{p.step_label || '—'}</span>
                  </span>
                </td>
                <td>{p.resource_label || '—'}</td>
                <td className="notif-delay-num">{formatQty(p.qty)}</td>
                <td className="notif-delay-due">
                  {p.due_at ? formatDisplayDateTime(p.due_at) : '—'}
                </td>
                <td className="notif-delay-num notif-delay-late">{lateLabel(hours)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
