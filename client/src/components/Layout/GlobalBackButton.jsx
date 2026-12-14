import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { useAuth } from '../../auth/authContext';

function canGoBackInApp() {
  const idx = window.history.state?.idx;
  if (typeof idx === 'number') return idx > 0;
  return window.history.length > 1;
}

export default function GlobalBackButton() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { defaultHomePath } = useAuth();

  const homePath = defaultHomePath();

  // Hide back on the user's effective home
  if (pathname === homePath || pathname === '/' || pathname === '/home') return null;

  return (
    <button
      type="button"
      className="global-back-btn"
      onClick={() => {
        if (canGoBackInApp()) {
          navigate(-1);
          return;
        }
        navigate(homePath || '/home');
      }}
      aria-label="Go back"
    >
      <ArrowLeft size={18} />
    </button>
  );
}
