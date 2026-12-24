import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Bell,
  CheckCheck,
  CalendarX2,
  ClipboardCheck,
  Factory,
  FileText,
  PackageX,
  Percent,
  RefreshCw,
  Timer,
  Truck,
  UserX,
  Waves,
  CalendarOff,
  PackageCheck,
  ShoppingCart,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import api from '../api/client';
import { useAuth } from '../auth/authContext';
import {
  AlertBanner,
  PageHeader,
  EmptyState,
  Skeleton,
  SlidingPillBar,
} from '../components/mes';
import { appAlert, appConfirm } from '../components/dialog';
import { formatDisplayDate, formatDisplayDateTime } from '../utils/dateFormat';
import { useSocket } from '../socket/socketContext';
import DelayedProductionTable, { toDelayRows } from './DelayedProductionTable';

const DELAY_TYPE = 'operation_overdue';

const TYPE_META = {
  low_attendance: { icon: Percent, label: 'Attendance %', category: 'attendance' },
  consecutive_absent: { icon: CalendarX2, label: 'Absence streak', category: 'attendance' },
  leave_request_pending: { icon: CalendarOff, label: 'Leave request', category: 'attendance' },
  dispatch_shortfall_pending: { icon: PackageCheck, label: 'Dispatch shortfall', category: 'production' },
  insufficient_stock: { icon: PackageX, label: 'Stock short', category: 'inventory' },
  reorder_purchase_required: { icon: ShoppingCart, label: 'Reorder purchase', category: 'inventory' },
  predictive_reorder: { icon: ShoppingCart, label: 'Predictive reorder', category: 'inventory' },
  tool_life_low: { icon: Wrench, label: 'Tool life low', category: 'inventory' },
  girn_pending_inspection: { icon: ClipboardCheck, label: 'GIRN inspection', category: 'inventory' },
  girn_ready_for_approval: { icon: ClipboardCheck, label: 'GIRN approval', category: 'inventory' },
  girn_approved: { icon: ClipboardCheck, label: 'GIRN approved', category: 'inventory' },
  invoice_overdue: { icon: FileText, label: 'Invoice overdue', category: 'finance' },
  purchase_invoice_overdue: { icon: FileText, label: 'Purchase due', category: 'finance' },
  purchase_invoice_tally_unsynced: { icon: FileText, label: 'Purchase Tally sync', category: 'finance' },
  sales_invoice_tally_unsynced: { icon: FileText, label: 'Sales Tally sync', category: 'finance' },
  rm_rate_increase: { icon: FileText, label: 'RM rate increase', category: 'finance' },
  op1_schedule_delay: { icon: Timer, label: 'Op1 delay', category: 'production' },
  operation_stock_range: { icon: Factory, label: 'Stock range', category: 'production' },
  outsource_lead_delay: { icon: Truck, label: 'Outsource delay', category: 'production' },
  horizon_wave_renewed: { icon: Waves, label: 'Wave renew', category: 'production' },
  horizon_wave_stuck: { icon: Factory, label: 'Wave stuck', category: 'production' },
};

const FOCUS_TYPES = new Set(['purchase_invoice_overdue', 'invoice_overdue']);
const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 };

const STATUS_TABS = [
  ['unread', 'Unread'],
  ['opened', 'Opened'],
  ['all', 'All'],
];

const CATEGORY_TABS = [
  ['all', 'All types'],
  ['attendance', 'Attendance'],
  ['inventory', 'Inventory'],
  ['production', 'Production'],
  ['finance', 'Accounting'],
];

function relativeTime(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = Date.now() - t;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return formatDisplayDateTime(iso);
}

function notificationPriority(n) {
  return Number(n.priority) || (n.category === 'inventory' ? 1 : 2);
}

function sortNotifications(list) {
  return [...list].sort((a, b) => {
    const focusA = FOCUS_TYPES.has(a.type) ? 0 : 1;
    const focusB = FOCUS_TYPES.has(b.type) ? 0 : 1;
    if (focusA !== focusB) return focusA - focusB;
    const pa = notificationPriority(a);
    const pb = notificationPriority(b);
    if (pa !== pb) return pa - pb;
    const sa = SEVERITY_RANK[a.severity] ?? 9;
    const sb = SEVERITY_RANK[b.severity] ?? 9;
    if (sa !== sb) return sa - sb;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
}

function limitWords(text, max = 12) {
  const words = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words.length <= max) return words.join(' ');
  return `${words.slice(0, max).join(' ')}…`;
}

function formatStockRemaining(qty) {
  if (qty == null || qty === '') return '';
  const n = Number(qty);
  if (!Number.isFinite(n)) return String(qty);
  return Number.isInteger(n) ? String(n) : n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/** Primary line (who/what) and a secondary line (what happened · when it's due). */
function rowCopy(n) {
  const p = n.payload || {};
  const label = TYPE_META[n.type]?.label || 'Alert';
  const bodySupplier = String(n.body || '').match(/^(.+?)\s+[—-]/)?.[1]?.trim() || '';
  const party = p.supplier_name || p.vendor_name || p.customer_name || bodySupplier || '';
  const due = p.due_date ? formatDisplayDate(p.due_date) : '';
  const component = p.component_label || p.item_label || p.label || '';
  const onHand = formatStockRemaining(p.on_hand_qty);
  const unit = p.unit ? ` ${p.unit}` : '';

  if (n.type === 'purchase_invoice_overdue' || n.type === 'invoice_overdue') {
    return { title: party || label, sub: due ? `${label} · due ${due}` : label };
  }
  if (n.type === 'purchase_invoice_tally_unsynced' || n.type === 'sales_invoice_tally_unsynced') {
    return { title: party || label, sub: party ? label : '' };
  }
  if (n.type === 'rm_rate_increase') {
    const prev = p.previous_rate != null ? Number(p.previous_rate) : null;
    const next = p.new_rate != null ? Number(p.new_rate) : null;
    const rate =
      Number.isFinite(prev) && Number.isFinite(next) ? `₹${prev} → ₹${next}` : '';
    return { title: party || 'RM rate increased', sub: rate ? `RM rate up · ${rate}` : 'RM rate up' };
  }
  if (
    n.type === 'insufficient_stock' ||
    n.type === 'reorder_purchase_required' ||
    n.type === 'predictive_reorder'
  ) {
    if (component) {
      return { title: component, sub: onHand !== '' ? `${label} · ${onHand}${unit} left` : label };
    }
    return { title: limitWords(n.title || n.body || label), sub: '' };
  }
  if (
    n.type === 'girn_pending_inspection' ||
    n.type === 'girn_ready_for_approval' ||
    n.type === 'girn_approved'
  ) {
    const girn = p.girn_number || p.girn_id || '';
    return { title: girn ? `GIRN ${girn}` : label, sub: girn ? label : '' };
  }
  return { title: limitWords(n.title || label), sub: n.body ? limitWords(n.body, 16) : '' };
}

function navigateForNotification(navigate, n) {
  const p = n.payload || {};

  if (n.type === DELAY_TYPE || n.type === 'operation_stock_range') {
    navigate(
      p.master_record_id
        ? `/masters/component/records/${p.master_record_id}?view=stock`
        : '/production'
    );
    return;
  }
  if (
    n.type === 'insufficient_stock' ||
    n.type === 'reorder_purchase_required' ||
    n.type === 'predictive_reorder'
  ) {
    const masterId = p.master_record_id;
    navigate(
      masterId
        ? `/purchase-orders?highlightMaster=${encodeURIComponent(masterId)}`
        : '/purchase-orders'
    );
    return;
  }
  if (n.type === 'op1_schedule_delay') {
    const qs = new URLSearchParams();
    if (p.parent_card_id) qs.set('highlightCard', p.parent_card_id);
    if (p.card_number) qs.set('card', p.card_number);
    navigate(qs.toString() ? `/production?${qs}` : '/production');
    return;
  }
  if (n.type === 'purchase_invoice_overdue') {
    const qs = new URLSearchParams();
    if (p.invoice_id) qs.set('highlightInvoice', p.invoice_id);
    if (p.supplier_id) qs.set('supplierId', p.supplier_id);
    navigate(qs.toString() ? `/purchase-payments?${qs}` : '/purchase-payments');
    return;
  }
  if (n.type === 'leave_request_pending') {
    navigate('/leave-requests?status=pending');
    return;
  }
  if (n.type === 'dispatch_shortfall_pending') {
    navigate('/approvals?tab=dispatch&status=pending');
    return;
  }
  if (n.type === 'girn_ready_for_approval') {
    navigate('/approvals?tab=girn&status=ready');
    return;
  }
  if (n.type === 'girn_approved') {
    navigate(p.girn_id ? `/girn/${p.girn_id}` : '/girn');
    return;
  }
  if (n.type === 'girn_pending_inspection') {
    navigate('/approvals?tab=girn&status=awaiting_inspection');
    return;
  }
  if (n.employee_id) {
    navigate(`/employees/${n.employee_id}`);
    return;
  }
  if (n.type === 'outsource_lead_delay') {
    navigate('/production/outsource');
    return;
  }
  if (n.type === 'horizon_wave_renewed' || n.type === 'horizon_wave_stuck') {
    navigate('/production/horizon-planner');
    return;
  }
  if (n.category === 'inventory') {
    navigate('/delivery-schedules');
    return;
  }
  if (n.category === 'finance' || n.type === 'invoice_overdue') {
    if (n.type === 'rm_rate_increase') {
      if (p.href) {
        navigate(p.href);
        return;
      }
      navigate(
        p.master_record_id
          ? `/raw-material-rates?record=${encodeURIComponent(p.master_record_id)}`
          : '/raw-material-rates'
      );
      return;
    }
    if (n.type === 'purchase_invoice_tally_unsynced') {
      navigate(p.invoice_id ? `/invoices/${p.invoice_id}` : '/invoices');
      return;
    }
    if (p.path) {
      navigate(p.path);
      return;
    }
    const invId = p.sales_invoice_id || p.invoice_id;
    navigate(invId ? `/sales-invoices/${invId}` : '/sales-invoices?tab=due');
    return;
  }
  if (n.category === 'production') {
    navigate('/production/horizon-planner');
  }
}

function ListSkeleton() {
  return (
    <div className="notif-list-clean" role="status" aria-label="Loading notifications">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="notif-row notif-skeleton-row">
          <div className="notif-row-main">
            <Skeleton width={32} height={32} radius={6} />
            <div className="notif-row-copy notif-skeleton-copy">
              <Skeleton height={12} width={i % 2 === 0 ? '52%' : '40%'} radius={6} />
              <Skeleton height={10} width={72} radius={6} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export default function NotificationsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hasAccess, isAdmin: authIsAdmin, defaultHomePath } = useAuth();
  const { subscribe } = useSocket();
  const isAdmin = authIsAdmin() || hasAccess('ADMIN');

  const view = searchParams.get('view') === 'delayed' ? 'delayed' : 'inbox';
  const [items, setItems] = useState([]);
  const [delays, setDelays] = useState([]);
  const [loading, setLoading] = useState(true);
  const [delaysLoading, setDelaysLoading] = useState(true);
  const [error, setError] = useState(null);
  const [viewTab, setViewTab] = useState(() => {
    const tab = searchParams.get('tab');
    if (tab === 'opened') return 'opened';
    if (tab === 'all') return 'all';
    return 'unread';
  });
  const [categoryFilter, setCategoryFilter] = useState(
    () => searchParams.get('category') || 'all'
  );
  const [busyId, setBusyId] = useState(null);

  function setView(next) {
    const qs = new URLSearchParams(searchParams);
    if (next === 'delayed') qs.set('view', 'delayed');
    else qs.delete('view');
    setSearchParams(qs, { replace: true });
  }

  const loadInbox = useCallback(
    async ({ silent = false } = {}) => {
      if (!isAdmin) return;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const params = { limit: 200 };
        if (viewTab === 'opened') params.status = 'read';
        else if (viewTab === 'unread') params.status = 'unread';
        if (categoryFilter !== 'all') params.category = categoryFilter;
        const { data } = await api.get('/notifications', { params });
        const list = (data.notifications || []).filter((n) => n.type !== DELAY_TYPE);
        setItems(sortNotifications(list));
      } catch (err) {
        if (!silent) {
          setError(err.response?.data?.error || 'Unable to load notifications');
          setItems([]);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [isAdmin, viewTab, categoryFilter]
  );

  const loadDelays = useCallback(
    async ({ silent = false } = {}) => {
      if (!isAdmin) return;
      if (!silent) setDelaysLoading(true);
      try {
        const { data } = await api.get('/notifications', {
          params: { category: 'production', priority: 1, limit: 200 },
        });
        setDelays((data.notifications || []).filter((n) => n.type === DELAY_TYPE));
      } catch (err) {
        if (!silent) {
          setError(err.response?.data?.error || 'Unable to load production delays');
          setDelays([]);
        }
      } finally {
        if (!silent) setDelaysLoading(false);
      }
    },
    [isAdmin]
  );

  useEffect(() => {
    loadInbox();
  }, [loadInbox]);

  useEffect(() => {
    loadDelays();
  }, [loadDelays]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    return subscribe('leave-requests:updated', () => {
      loadInbox({ silent: true });
    });
  }, [isAdmin, subscribe, loadInbox]);

  const delayRows = useMemo(() => toDelayRows(delays), [delays]);
  const unreadDelays = delays.filter((n) => n.status === 'unread').length;
  const totalCount = items.length;

  function refresh() {
    loadInbox();
    loadDelays();
  }

  async function handleMarkAllRead() {
    if (viewTab !== 'unread') return;
    const ok = await appConfirm({
      title: 'Mark all as read?',
      message: 'Unread alerts move to the Opened tab.',
      confirmLabel: 'Mark all read',
    });
    if (!ok) return;
    try {
      await api.post('/notifications/read-all');
      refresh();
    } catch (err) {
      await appAlert({
        title: 'Could not update',
        message: err.response?.data?.error || 'Mark all read failed',
        tone: 'danger',
      });
    }
  }

  async function handleDeleteAllOpened() {
    if (viewTab !== 'opened') return;
    const ok = await appConfirm({
      title: 'Delete all opened?',
      message: 'This permanently deletes every opened notification. This cannot be undone.',
      tone: 'danger',
      confirmLabel: 'Delete all',
    });
    if (!ok) return;
    try {
      await api.post('/notifications/delete-opened');
      setItems([]);
      refresh();
    } catch (err) {
      await appAlert({
        title: 'Could not delete',
        message: err.response?.data?.error || 'Delete all opened failed',
        tone: 'danger',
      });
    }
  }

  async function handleOpen(n) {
    if (busyId) return;
    setBusyId(n.id);
    try {
      if (n.status === 'unread') {
        await api.post(`/notifications/${n.id}/read`);
        if (n.type === DELAY_TYPE) {
          setDelays((prev) => prev.map((x) => (x.id === n.id ? { ...x, status: 'read' } : x)));
        } else {
          setItems((prev) => prev.filter((x) => x.id !== n.id));
        }
      }
      navigateForNotification(navigate, n);
    } catch {
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismiss(e, n) {
    e.stopPropagation();
    setBusyId(n.id);
    try {
      await api.post(`/notifications/${n.id}/dismiss`);
      setItems((prev) => prev.filter((x) => x.id !== n.id));
    } catch (err) {
      await appAlert({
        title: 'Could not dismiss',
        message: err.response?.data?.error || 'Dismiss failed',
        tone: 'danger',
      });
    } finally {
      setBusyId(null);
    }
  }

  if (!isAdmin) {
    return <Navigate to={defaultHomePath()} replace />;
  }

  function renderRow(n) {
    const meta = TYPE_META[n.type] || { icon: UserX, label: n.type };
    const Icon = meta.icon;
    const { title, sub } = rowCopy(n);
    const priority = notificationPriority(n);

    return (
      <button
        key={n.id}
        type="button"
        className={`notif-row${n.status === 'unread' ? ' is-unread' : ''}${
          priority === 1 ? ' is-critical' : ''
        }`}
        onClick={() => handleOpen(n)}
        disabled={busyId === n.id}
        title={n.body || n.title || title}
      >
        <div className="notif-row-main">
          <span className={`notif-type-icon notif-sev-${n.severity || 'warning'}`} aria-hidden>
            <Icon size={16} />
          </span>
          <div className="notif-row-copy">
            <span className="notif-row-title">{title}</span>
            <span className="notif-row-meta">
              {sub ? <span className="notif-row-sub">{sub} · </span> : null}
              {relativeTime(n.created_at)}
            </span>
          </div>
        </div>
        <span
          role="button"
          tabIndex={0}
          aria-label="Dismiss"
          className="notif-dismiss"
          onClick={(e) => handleDismiss(e, n)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleDismiss(e, n);
            }
          }}
        >
          <X size={16} />
        </span>
      </button>
    );
  }

  return (
    <div className="mes-shell notif-page">
      <PageHeader
        title="Notifications"
        actions={
          <>
            {view === 'inbox' && viewTab === 'unread' ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={handleMarkAllRead}
                disabled={totalCount === 0}
              >
                <CheckCheck size={16} />
                Mark all read
              </button>
            ) : null}
            {view === 'inbox' && viewTab === 'opened' ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={handleDeleteAllOpened}
                disabled={totalCount === 0}
              >
                <Trash2 size={16} />
                Delete all
              </button>
            ) : null}
            <button
              type="button"
              className="mes-btn mes-btn-secondary"
              onClick={refresh}
              disabled={loading || delaysLoading}
            >
              <RefreshCw size={16} />
              Refresh
            </button>
          </>
        }
      />

      <SlidingPillBar className="mes-view-toggle notif-views" role="tablist" aria-label="View">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'inbox'}
          className={`mes-view-toggle-btn${view === 'inbox' ? ' is-active' : ''}`}
          onClick={() => setView('inbox')}
        >
          Inbox
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'delayed'}
          className={`mes-view-toggle-btn${view === 'delayed' ? ' is-active' : ''}`}
          onClick={() => setView('delayed')}
        >
          Delayed production
          {!delaysLoading && delays.length ? (
            <span className={`notif-view-count${unreadDelays ? ' is-alert' : ''}`}>
              {delays.length}
            </span>
          ) : null}
        </button>
      </SlidingPillBar>

      {error ? <AlertBanner title="Something went wrong">{error}</AlertBanner> : null}

      {view === 'delayed' ? (
        <>
          <p className="notif-section-hint">
            Lots not logged at their current step within the step's lead days. Most late first.
          </p>
          {delaysLoading ? (
            <ListSkeleton />
          ) : delayRows.length ? (
            <DelayedProductionTable rows={delayRows} onOpen={handleOpen} busyId={busyId} />
          ) : (
            <EmptyState
              icon={Factory}
              title="No production delays"
              description="Every lot is within its step's lead days."
            />
          )}
        </>
      ) : (
        <>
          <div className="notif-toolbar">
            <SlidingPillBar className="mes-view-toggle" role="group" aria-label="Read status">
              {STATUS_TABS.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`mes-view-toggle-btn${viewTab === value ? ' is-active' : ''}`}
                  onClick={() => setViewTab(value)}
                >
                  {label}
                </button>
              ))}
            </SlidingPillBar>
            <SlidingPillBar className="mes-view-toggle" role="group" aria-label="Category">
              {CATEGORY_TABS.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`mes-view-toggle-btn${categoryFilter === value ? ' is-active' : ''}`}
                  onClick={() => setCategoryFilter(value)}
                >
                  {label}
                </button>
              ))}
            </SlidingPillBar>
          </div>

          {loading ? <ListSkeleton /> : null}

          {!loading && totalCount === 0 ? (
            <EmptyState
              icon={Bell}
              title={
                viewTab === 'unread'
                  ? 'No unread alerts'
                  : viewTab === 'opened'
                    ? 'No opened alerts'
                    : 'No alerts'
              }
            />
          ) : null}

          {!loading && totalCount > 0 ? (
            <div className="notif-list-clean">{items.map(renderRow)}</div>
          ) : null}
        </>
      )}
    </div>
  );
}
