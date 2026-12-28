import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { useAuth } from '../../auth/authContext';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREATE_SEGMENTS = new Set(['add', 'create', 'new']);
const STORAGE_KEY = 'das-back-zones';

/**
 * Everything about one record (its tabs, edit view, sub-pages, query params) is one
 * "zone", so Back leaves the record instead of stepping through its tabs.
 */
function zoneFor(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'masters' && parts[2] === 'records' && parts[3]) {
    return `/masters/${parts[1]}/records/${parts[3]}`;
  }
  if (parts[0] === 'production' && parts[1] === 'cards' && parts[2]) {
    return `/production/cards/${parts[2]}`;
  }
  if (parts.length >= 2 && UUID_RE.test(parts[1])) {
    return `/${parts[0]}/${parts[1]}`;
  }
  return `/${parts.join('/')}`;
}

/** Where Back goes when the page was opened directly (no earlier page in this tab). */
function parentFor(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'masters' && parts[2] === 'records') return `/masters/${parts[1]}`;
  if (parts[0] === 'production' && (parts[1] === 'cards' || parts[1] === 'lots')) return '/production';
  if (parts.length >= 2 && (UUID_RE.test(parts[1]) || CREATE_SEGMENTS.has(parts[1]))) {
    return `/${parts[0]}`;
  }
  return null;
}

function readZones() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeZones(zones) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(zones));
  } catch {
    /* ignore */
  }
}

function historyIdx() {
  const idx = window.history.state?.idx;
  return typeof idx === 'number' ? idx : null;
}

export default function GlobalBackButton() {
  const navigate = useNavigate();
  const { pathname, key: locationKey } = useLocation();
  const { defaultHomePath } = useAuth();

  const homePath = defaultHomePath();

  // Remember which zone each history entry belongs to.
  useEffect(() => {
    const idx = historyIdx();
    if (idx == null) return;
    const zones = readZones();
    zones[idx] = zoneFor(pathname);
    zones.length = idx + 1; // entries past this one were replaced by this navigation
    writeZones(zones);
  }, [pathname, locationKey]);

  // Hide back on the user's effective home
  if (pathname === homePath || pathname === '/' || pathname === '/home') return null;

  function goBack() {
    const idx = historyIdx();
    const current = zoneFor(pathname);
    if (idx != null && idx > 0) {
      const zones = readZones();
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (zones[i] !== current) {
          navigate(i - idx);
          return;
        }
      }
    }
    navigate(parentFor(pathname) || homePath || '/home');
  }

  return (
    <button type="button" className="global-back-btn" onClick={goBack} aria-label="Go back">
      <ArrowLeft size={18} />
    </button>
  );
}
