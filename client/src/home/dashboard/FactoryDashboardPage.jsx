import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, LayoutGrid, Pencil, Printer, RefreshCw } from 'lucide-react';
import { AlertBanner, PageHeader, SkeletonDashboard } from '../../components/mes';
import { formatDisplayDate } from '../../utils/dateFormat';
import useFactoryDashboard from './useFactoryDashboard';
import { allowedSizesFor, readLayout, saveLayout, resetLayout } from './widgetOrder';
import { readKpiOrder, saveKpiOrder, resetKpiOrder } from './kpiTiles';
import DashboardWidget from './DashboardWidget';
import DashboardKpiStrip from './DashboardKpiStrip';
import AttendanceHealthPanel from './AttendanceHealthPanel';
import CampaignBarsPanel from './CampaignBarsPanel';
import DeliveryTimelinePanel from './DeliveryTimelinePanel';
import DeliveryLoadPanel from './DeliveryLoadPanel';
import OutsourceDuePanel from './OutsourceDuePanel';
import DispatchReadyPanel from './DispatchReadyPanel';
import P1AlertsPanel from './P1AlertsPanel';
import LateOperationsPanel from './LateOperationsPanel';
import ApprovalsShortcutPanel from './ApprovalsShortcutPanel';
import HorizonWavePanel from './HorizonWavePanel';
import WcLoadPanel from './WcLoadPanel';
import YieldTrendPanel from './YieldTrendPanel';
import RevenuePulsePanel from './RevenuePulsePanel';
import ProcurementSpendPanel from './ProcurementSpendPanel';
import LiveActivityPanel from './LiveActivityPanel';
import QuickAccessRow from './QuickAccessRow';
import { useAuth } from '../../auth/authContext';

export default function FactoryDashboardPage() {
  const navigate = useNavigate();
  const { isAdmin } = useAuth();
  const { data, loading, error, reload } = useFactoryDashboard();
  const [layout, setLayout] = useState(readLayout);
  const [kpiOrder, setKpiOrder] = useState(readKpiOrder);
  const [editing, setEditing] = useState(false);

  function persist(next) {
    setLayout(next);
    saveLayout(next);
  }

  function handleDrop(fromId, toId) {
    persist(
      (() => {
        const next = [...layout];
        const fromIdx = next.findIndex((w) => w.id === fromId);
        const toIdx = next.findIndex((w) => w.id === toId);
        if (fromIdx < 0 || toIdx < 0) return layout;
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        return next;
      })()
    );
  }

  function handleSizeChange(id, size) {
    if (!allowedSizesFor(id).includes(size)) return;
    persist(layout.map((w) => (w.id === id ? { ...w, size } : w)));
  }

  function handleResetLayout() {
    persist(resetLayout());
    const nextKpis = resetKpiOrder();
    setKpiOrder(nextKpis);
  }

  function persistKpis(next) {
    setKpiOrder(next);
    saveKpiOrder(next);
  }

  const analytics = data?.analytics;

  const widgets = {
    activity: {
      title: 'Live updates',
      body: <LiveActivityPanel />,
    },
    revenue: {
      title: 'Revenue pulse',
      to: '/sales-invoices',
      body: <RevenuePulsePanel analytics={analytics} />,
    },
    yield: {
      title: 'Good vs scrap',
      to: '/production',
      body: <YieldTrendPanel analytics={analytics} />,
    },
    delivery_load: {
      title: 'Delivery load',
      to: '/delivery-schedules',
      body: <DeliveryLoadPanel analytics={analytics} schedules={data?.delivery_schedules} />,
    },
    procurement: {
      title: 'Procurement spend',
      to: '/purchase-orders',
      body: <ProcurementSpendPanel analytics={analytics} />,
    },
    attendance: {
      title: 'Attendance health',
      to: '/attendance',
      body: <AttendanceHealthPanel attendance={data?.attendance} />,
    },
    campaigns: {
      title: 'Campaign progress',
      to: '/production/campaigns',
      body: <CampaignBarsPanel campaigns={data?.campaigns} />,
    },
    heatmap: {
      title: 'Work-center load',
      to: '/production/shop-floor',
      body: <WcLoadPanel workCenters={data?.work_centers} />,
    },
    delivery: {
      title: 'Weekly deliveries',
      to: '/delivery-schedules',
      body: <DeliveryTimelinePanel schedules={data?.delivery_schedules} />,
    },
    outsource: {
      title: 'Outsource due',
      to: '/production/outsource',
      body: <OutsourceDuePanel outsource={data?.outsource} />,
    },
    waves: {
      title: 'Horizon waves',
      to: '/production/horizon-planner',
      body: <HorizonWavePanel waves={data?.horizon_waves} />,
    },
    dispatch: {
      title: 'Ready for dispatch',
      to: '/production/dispatch',
      body: <DispatchReadyPanel dispatch={data?.dispatch} />,
    },
    alerts: {
      title: 'P1 alerts',
      to: '/notifications?priority=1',
      body: (
        <P1AlertsPanel alerts={data?.notifications_p1} inventory={data?.inventory_p1} />
      ),
    },
    late_ops: {
      title: 'Late operations',
      body: <LateOperationsPanel lateOperations={data?.late_operations} />,
    },
    approvals: {
      title: 'Approvals',
      to: '/approvals',
      body: <ApprovalsShortcutPanel approvals={data?.approvals} />,
    },
  };

  return (
    <main className="mes-shell mes-shell-wide">
      <PageHeader
        eyebrow=""
        title="Home"
        subtitle={
          data?.date?
          `${formatDisplayDate(data.date)}` : ''
        }
        actions={
          <>
            <button
              type="button"
              className={` ${editing ? 'primary-button' : 'neutral-button'}`}
              onClick={() => setEditing((v) => !v)}
            >
              {editing ? <Check size={15} /> : <Pencil size={15} />}
              {editing ? 'Done' : 'Customize'}
            </button>
            <button
              type="button"
              className="neutral-button"
              onClick={handleResetLayout}
            >
              <LayoutGrid size={15} />
              Reset layout
            </button>
            {isAdmin() ? (
              <button
                type="button"
                className="neutral-button"
                onClick={() => navigate('/home/sample-cards')}
              >
                <Printer size={15} />
                Sample cards
              </button>
            ) : null}
            <button
              type="button"
              className="neutral-button"
              onClick={() => reload()}
              disabled={loading}
            >
              <RefreshCw size={15} />
              Refresh
            </button>
          </>
        }
      />

      {editing ? (
        <p className="mes-dash-edit-hint">
          Drag tiles to reorder. Hide with −, add from the plus card (up to 5 shortcuts). Right-click a widget to change its size.
        </p>
      ) : null}

      <QuickAccessRow editing={editing} />

      {error ? <AlertBanner title="Unable to load dashboard">{error}</AlertBanner> : null}

      {loading && !data ? (
        <SkeletonDashboard showHeader={false} />
      ) : (
        <>
          <DashboardKpiStrip
            data={data}
            editing={editing}
            order={kpiOrder}
            onChange={persistKpis}
          />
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
        </>
      )}
    </main>
  );
}
