import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronRight, Monitor, Wrench } from 'lucide-react';
import api from '../api/client';
import { useAuth } from '../auth/authContext';
import { EmptyState, PageHeader, SkeletonList } from '../components/mes';
import { canUseKiosk } from '../components/Layout/navTabs';
import './kiosk/kiosk.css';

const LAST_WC_KEY = 'kiosk:last-wc';

/** Sidebar entry for the kiosk: pick a work center, then open the full-screen kiosk. */
export default function LotCardKioskLauncherPage() {
  const navigate = useNavigate();
  const exitedKiosk = Boolean(useLocation().state?.exitedKiosk);
  const { user } = useAuth();
  const allowed = canUseKiosk(user?.accessLevel);
  const [centers, setCenters] = useState(null);

  useEffect(() => {
    if (!allowed) return undefined;
    let cancelled = false;
    async function load() {
      try {
        const { data } = await api.get('/campaigns/managed-work-centers');
        const list = data.work_centers || [];
        if (cancelled) return;
        if (list.length === 1 && !exitedKiosk) {
          navigate(`/production/kiosk/${list[0].id}`, { replace: true });
          return;
        }
        setCenters(list);
      } catch {
        if (!cancelled) setCenters([]);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [allowed, navigate, exitedKiosk]);

  function open(wcId) {
    try {
      localStorage.setItem(LAST_WC_KEY, wcId);
    } catch {
      /* storage unavailable */
    }
    navigate(`/production/kiosk/${wcId}`);
  }

  let lastWc = null;
  try {
    lastWc = localStorage.getItem(LAST_WC_KEY);
  } catch {
    lastWc = null;
  }

  return (
    <main className="mes-shell">
      <PageHeader
        eyebrow="Shop floor"
        title="Lot Card Kiosk"
        subtitle="Choose the work center this screen is placed at. Workers then sign lot cards with their punching code."
      />
      {!allowed ? (
        <EmptyState
          icon={Monitor}
          title="Kiosk not available"
          description="The lot card kiosk is only for shop-floor staff (workers, work center managers and managers)."
        />
      ) : centers == null ? (
        <SkeletonList rows={4} />
      ) : centers.length === 0 ? (
        <EmptyState
          icon={Monitor}
          title="No work center to open"
          description="The kiosk opens on the work center manager's login. Ask your work center manager to open it, or ask an admin to set you as WC Manager."
        />
      ) : (
        <div className="kiosk-launch-grid">
          {centers.map((wc) => (
            <button
              key={wc.id}
              type="button"
              className={`kiosk-launch-tile${wc.id === lastWc ? ' is-last' : ''}`}
              onClick={() => open(wc.id)}
            >
              <span className="kiosk-launch-icon">
                <Wrench size={20} />
              </span>
              <span className="kiosk-launch-text">
                <strong>{wc.code || 'Work center'}</strong>
                <span>
                  {wc.name}
                  {wc.is_acting ? ' · acting manager' : ''}
                </span>
              </span>
              {wc.id === lastWc ? <span className="kiosk-tag">Last used</span> : null}
              <ChevronRight size={18} className="kiosk-launch-chevron" />
            </button>
          ))}
        </div>
      )}
    </main>
  );
}
