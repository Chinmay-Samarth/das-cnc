import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../auth/authContext';
import { useEffect, useState } from 'react';
import { LogOut, ChevronDown, Plus } from 'lucide-react';
import { HOME_TAB, useNavTabs } from './navTabs';
import AccountSettingsMenu from './AccountSettingsMenu';

const STORAGE_KEY = 'das-sidebar-open-sections';

function readStoredOpen() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isPathActive(pathname, to, end = false) {
  if (end) return pathname === to;
  return pathname === to || pathname.startsWith(`${to}/`);
}

function sectionHasActive(pathname, items) {
  return items.some((item) => isPathActive(pathname, item.to, item.end));
}

function NavItem({ item, onNavigate }) {
  const Icon = item.icon;
  return (
    <NavLink
      to={item.to}
      end={item.end || false}
      className={({ isActive }) => `sidebar-link${isActive ? ' is-active' : ''}`}
      onClick={onNavigate}
    >
      {Icon ? <Icon size={16} className="sidebar-link-icon" aria-hidden /> : null}
      <span className="sidebar-link-label">{item.label}</span>
    </NavLink>
  );
}

function CollapsibleSection({ id, label, items, open, onToggle, onNavigate, headerAction }) {
  const panelId = `sidebar-section-${id}`;
  return (
    <div className={`sidebar-section${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="sidebar-section-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onToggle(id)}
      >
        <span className="sidebar-section-label">{label}</span>
        <span className="sidebar-section-actions">
          {headerAction}
          <ChevronDown size={14} className="sidebar-section-chevron" aria-hidden />
        </span>
      </button>
      <div id={panelId} className="sidebar-section-body" hidden={!open}>
        {items.map((item) => (
          <NavItem key={item.to} item={item} onNavigate={onNavigate} />
        ))}
      </div>
    </div>
  );
}

export default function Sidebar({ onNavigate }) {
  const { user, logout, isAdmin, defaultHomePath } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [openSections, setOpenSections] = useState(() => readStoredOpen() || {});
  const { sections, masterItems, floorOnly, restrictedOnly, showHome } = useNavTabs();

  // Auto-open the section that owns the current route
  useEffect(() => {
    setOpenSections((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const section of sections) {
        if (sectionHasActive(location.pathname, section.items) && !next[section.id]) {
          next[section.id] = true;
          changed = true;
        }
      }
      if (masterItems.length && sectionHasActive(location.pathname, masterItems) && !next.masters) {
        next.masters = true;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [location.pathname, sections, masterItems]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(openSections));
    } catch {
      /* ignore */
    }
  }, [openSections]);

  function toggleSection(id) {
    setOpenSections((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const initials =
    user?.name
      ?.split(' ')
      .map((n) => n[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?';

  return (
    <>
      <div className="sidebar-brand">
        <NavLink
          to={defaultHomePath()}
          className="sidebar-brand-link"
          aria-label="Go to home"
          onClick={onNavigate}
        >
          <img src="/dascnclogo1.png" alt="DAS CNC" className="brand-logo sidebar-logo" />
        </NavLink>
      </div>

      <nav className="sidebar-nav" aria-label="Main">
        {showHome ? (
          <div className="sidebar-pin">
            <NavItem item={HOME_TAB} onNavigate={onNavigate} />
          </div>
        ) : null}

        <div className="sidebar-sections">
          {floorOnly ? (
            <div className="sidebar-pin">
              {sections
                .flatMap((section) => section.items)
                .map((item) => (
                  <NavItem key={item.to} item={item} onNavigate={onNavigate} />
                ))}
            </div>
          ) : (
            <>
              {sections.map((section) => (
                <CollapsibleSection
                  key={section.id}
                  id={section.id}
                  label={section.label}
                  items={section.items}
                  open={!!openSections[section.id]}
                  onToggle={toggleSection}
                  onNavigate={onNavigate}
                />
              ))}

              {!restrictedOnly && (masterItems.length || isAdmin()) ? (
                <CollapsibleSection
                  id="masters"
                  label="Masters"
                  items={masterItems}
                  open={!!openSections.masters}
                  onToggle={toggleSection}
                  onNavigate={onNavigate}
                  headerAction={
                    isAdmin() ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="sidebar-section-plus"
                        aria-label="Add master"
                        title="Add master"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          navigate('/masters/config/new');
                          onNavigate?.();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            navigate('/masters/config/new');
                            onNavigate?.();
                          }
                        }}
                      >
                        <Plus size={14} />
                      </span>
                    ) : null
                  }
                />
              ) : null}
            </>
          )}
        </div>
      </nav>

      <div className="sidebar-footer">
        <AccountSettingsMenu className="sidebar-account" onNavigate={onNavigate}>
          {({ open, toggle }) => (
            <button
              type="button"
              className={`sidebar-account-btn${open ? ' is-open' : ''}`}
              onClick={toggle}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-label="Account settings"
            >
              <span className="sidebar-avatar" aria-hidden>
                {initials}
              </span>
              <span className="sidebar-user-info">
                <span className="sidebar-user">{user?.name}</span>
                <span className="sidebar-user-role">{user?.job_description || 'Worker'}</span>
              </span>
            </button>
          )}
        </AccountSettingsMenu>
        <button type="button" className="logout-btn" onClick={logout} aria-label="Log out">
          <LogOut size={15} />
        </button>
      </div>
    </>
  );
}
