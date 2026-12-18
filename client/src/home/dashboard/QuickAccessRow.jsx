import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Plus } from 'lucide-react';
import { useAuth } from '../../auth/authContext';
import { useNavTabs } from '../../components/Layout/navTabs';

export const QUICK_ACCESS_MAX = 5;

function storageKey(userId) {
  return `das-home-quick-access-v1:${userId || 'anon'}`;
}

function readSaved(userId) {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey(userId)) || 'null');
    return Array.isArray(raw) ? raw.filter((p) => typeof p === 'string') : null;
  } catch {
    return null;
  }
}

function writeSaved(userId, paths) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(paths));
  } catch {
    /* ignore */
  }
}

/** Shortcut tiles to sidebar tabs — edited with the page Customize toggle, like KPI tiles. */
export default function QuickAccessRow({ editing = false }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { sections, masterItems } = useNavTabs();
  const [saved, setSaved] = useState(() => readSaved(user?.id));
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef(null);

  const groups = useMemo(() => {
    const list = sections.map((s) => ({ id: s.id, label: s.label, items: s.items }));
    if (masterItems.length) list.push({ id: 'masters', label: 'Masters', items: masterItems });
    return list;
  }, [sections, masterItems]);

  const byPath = useMemo(() => {
    const map = new Map();
    for (const group of groups) {
      for (const item of group.items) {
        if (!map.has(item.to)) map.set(item.to, { ...item, group: group.label });
      }
    }
    return map;
  }, [groups]);

  // Until the user picks, default to the first tabs they can open.
  const selected = useMemo(() => {
    const source = saved ?? [...byPath.keys()].slice(0, QUICK_ACCESS_MAX);
    return source.filter((p) => byPath.has(p)).slice(0, QUICK_ACCESS_MAX);
  }, [saved, byPath]);

  const full = selected.length >= QUICK_ACCESS_MAX;

  useEffect(() => {
    if (!editing) setPickerOpen(false);
  }, [editing]);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    function onDoc(event) {
      if (!pickerRef.current?.contains(event.target)) setPickerOpen(false);
    }
    function onKey(event) {
      if (event.key === 'Escape') setPickerOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  function persist(next) {
    const trimmed = next.slice(0, QUICK_ACCESS_MAX);
    setSaved(trimmed);
    writeSaved(user?.id, trimmed);
  }

  function toggle(path) {
    if (selected.includes(path)) {
      persist(selected.filter((p) => p !== path));
    } else if (!full) {
      persist([...selected, path]);
    }
  }

  function handleDrop(fromPath, toPath) {
    if (!fromPath || fromPath === toPath) return;
    const next = [...selected];
    const fromIdx = next.indexOf(fromPath);
    const toIdx = next.indexOf(toPath);
    if (fromIdx < 0 || toIdx < 0) return;
    next.splice(fromIdx, 1);
    next.splice(toIdx, 0, fromPath);
    persist(next);
  }

  if (!selected.length && !editing) return null;

  return (
    <div
      className={`mes-dashboard-kpis mes-quick-access${editing ? ' is-editing' : ''}`}
      aria-label="Shortcuts"
    >
      {selected.map((path) => {
        const item = byPath.get(path);
        const Icon = item.icon;
        return (
          <div
            key={path}
            className="mes-kpi-tile mes-quick-tile"
            draggable={editing}
            onDragStart={(e) => {
              if (!editing) return;
              e.dataTransfer.setData('text/plain', path);
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => {
              if (editing) e.preventDefault();
            }}
            onDrop={(e) => {
              if (!editing) return;
              e.preventDefault();
              handleDrop(e.dataTransfer.getData('text/plain'), path);
            }}
          >
            {editing ? (
              <button
                type="button"
                className="mes-kpi-minus"
                aria-label={`Remove ${item.label}`}
                title="Remove shortcut"
                onClick={() => toggle(path)}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                −
              </button>
            ) : null}
            <button
              type="button"
              className="mes-metric-btn mes-metric-btn-spark mes-quick-tile-btn"
              onClick={() => {
                if (!editing) navigate(item.to);
              }}
            >
              <span className="mes-quick-tile-icon" aria-hidden>
                {Icon ? <Icon size={18} /> : null}
              </span>
              <span className="mes-quick-tile-text">
                <span className="mes-quick-tile-label">{item.label}</span>
                <span className="mes-quick-tile-group">{item.group}</span>
              </span>
            </button>
          </div>
        );
      })}

      {editing && !full ? (
        <div className="mes-kpi-add-wrap" ref={pickerRef}>
          <button
            type="button"
            className="mes-kpi-add mes-quick-add"
            onClick={() => setPickerOpen((v) => !v)}
          >
            <Plus size={18} />
            Add shortcut
          </button>
          {pickerOpen ? (
            <div className="mes-quick-picker" role="menu">
              <p className="mes-quick-picker-hint">
                Up to {QUICK_ACCESS_MAX} tabs ({QUICK_ACCESS_MAX - selected.length} left)
              </p>
              {groups.map((group) => (
                <div key={group.id} className="mes-quick-picker-group">
                  <span className="mes-quick-picker-group-label">{group.label}</span>
                  {group.items.map((item) => {
                    const checked = selected.includes(item.to);
                    const disabled = !checked && full;
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.to}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={checked}
                        disabled={disabled}
                        className={`mes-quick-picker-item${checked ? ' is-checked' : ''}`}
                        onClick={() => toggle(item.to)}
                      >
                        {Icon ? <Icon size={14} aria-hidden /> : null}
                        <span>{item.label}</span>
                        {checked ? <Check size={14} className="mes-quick-picker-check" /> : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
