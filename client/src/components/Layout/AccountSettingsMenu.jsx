import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound } from 'lucide-react';

/**
 * Account menu opened from the user card at the bottom of the sidebar.
 * `children({ open, toggle })` renders the trigger.
 */
export default function AccountSettingsMenu({ children, placement = 'top', onNavigate, className = '' }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    function onDocClick(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) {
        setOpen(false);
      }
    }
    function onKey(e) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function go(path) {
    setOpen(false);
    onNavigate?.();
    navigate(path);
  }

  return (
    <div className={`account-settings-menu ${className}`.trim()} ref={rootRef}>
      {children({ open, toggle: () => setOpen((v) => !v) })}
      {open ? (
        <div className={`account-settings-popover is-${placement}`} role="menu">
          <button
            type="button"
            className="account-settings-item"
            role="menuitem"
            onClick={() => go('/account/settings')}
          >
            <KeyRound size={15} />
            Change password
          </button>
        </div>
      ) : null}
    </div>
  );
}
