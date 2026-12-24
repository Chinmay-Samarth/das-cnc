import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, LayoutGrid, Pencil, Printer, RefreshCw } from 'lucide-react';
import { AlertBanner, PageHeader, SkeletonDashboard } from '../../components/mes';
import { formatDisplayDate } from '../../utils/dateFormat';
import useFactoryDashboard from './useFactoryDashboard';
import { allowedSizesFor, readLayout, saveLayout, resetLayout } from './widgetOrder';
import DashboardWidget from './DashboardWidget';
import DeliveryTimelinePanel from './DeliveryTimelinePanel';
import DelayedOperationsPanel from './DelayedOperationsPanel';
import LiveActivityPanel from './LiveActivityPanel';
import QuickAccessRow from './QuickAccessRow';
import { useAuth } from '../../auth/authContext';

export default function FactoryDashboardPage() {
  const navigate = useNavigate();
  const { isAdmin } = useAuth();
  const { data, loading, error, reload } = useFactoryDashboard();
  const [layout, setLayout] = useState(readLayout);
  const [editing, setEditing] = useState(false);

  function persist(next) {
    setLayout(next);
    saveLayout(next);
  }

  function handleDrop(fromId, toId) {
    const next = [...layout];
    const fromIdx = next.findIndex((w) => w.id === fromId);
    const toIdx = next.findIndex((w) => w.id === toId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    persist(next);
  }

  function handleSizeChange(id, size) {
    if (!allowedSizesFor(id).includes(size)) return;
    persist(layout.map((w) => (w.id === id ? { ...w, size } : w)));
  }

  const widgets = {
    activity: {
      title: 'Live updates',
      body: <LiveActivityPanel />,
    },
    delivery: {
      title: 'Weekly deliveries',
      to: '/delivery-schedules',
      body: <DeliveryTimelinePanel schedules={data?.delivery_schedules} />,
    },
    delayed_ops: {
      title: data?.late_operations?.count
        ? `Delayed operations · ${data.late_operations.count}`
        : 'Delayed operations',
      to: '/notifications?view=delayed',
      body: <DelayedOperationsPanel lateOperations={data?.late_operations} />,
    },
  };

  return (
    <main className="mes-shell mes-shell-wide">
      <PageHeader
        title="Home"
        subtitle={data?.date ? formatDisplayDate(data.date) : ''}
        actions={
          <>
            {editing ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => persist(resetLayout())}
              >
                <LayoutGrid size={16} />
                Reset layout
              </button>
            ) : null}
            {isAdmin() && !editing ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => navigate('/home/sample-cards')}
              >
                <Printer size={16} />
                Sample cards
              </button>
            ) : null}
            {!editing ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => reload()}
                disabled={loading}
              >
                <RefreshCw size={16} />
                Refresh
              </button>
            ) : null}
            <button
              type="button"
              className={`mes-btn ${editing ? 'mes-btn-primary' : 'mes-btn-secondary'}`}
              onClick={() => setEditing((v) => !v)}
            >
              {editing ? <Check size={16} /> : <Pencil size={16} />}
              {editing ? 'Done' : 'Customize'}
            </button>
          </>
        }
      />

      {editing ? (
        <p className="mes-dash-edit-hint">
          Drag widgets to reorder. Right-click a widget to change its size. Hide or add quick links
          with − and +.
        </p>
      ) : null}

      <QuickAccessRow editing={editing} />

      {error ? <AlertBanner title="Unable to load dashboard">{error}</AlertBanner> : null}

      {loading && !data ? (
        <SkeletonDashboard showHeader={false} />
      ) : (
        <div className="mes-dashboard-grid">
          {layout.map((item) => {
            const widget = widgets[item.id];
            if (!widget) return null;
            return (
              <DashboardWidget
                key={item.id}
                id={item.id}
                size={item.size}
                title={widget.title}
                href={widget.to}
                onDrop={handleDrop}
                onSizeChange={handleSizeChange}
              >
                {widget.body}
              </DashboardWidget>
            );
          })}
        </div>
      )}
    </main>
  );
}
