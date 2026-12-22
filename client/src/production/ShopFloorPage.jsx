import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Building2,
  GripVertical,
  Move,
  Pencil,
  Radio,
  RefreshCw,
  UserPlus,
  UserRound,
} from 'lucide-react';
import api from '../api/client';
import { PageHeader, ProgressBar, EmptyState, StatusBadge } from '../components/mes';
import { useProductionRealtime, useSocket } from '../socket/socketContext';
import { appAlert } from '../components/dialog';
import { formatDisplayDate } from '../utils/dateFormat';
import WorkCenterPanel from './shopFloor/WorkCenterPanel';

function plantToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

const FLOOR_ORDER = ['2', '1', 'G', 'B']; // rail top → bottom (building)
const FLOOR_INDEX = { B: 0, G: 1, 1: 2, 2: 3 }; // for slide direction (low → high)

function formatElapsed(startedAt, nowMs) {
  if (!startedAt) return '—';
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return '—';
  const total = Math.max(0, Math.floor((nowMs - start) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function WorkCenterTile({
  tile,
  nowMs,
  editMode,
  onDragStart,
  dragging,
  onOpen,
}) {
  const running = tile.running || [];
  const isRunning = running.length > 0;

  return (
    <article
      className={`sf-tile${isRunning ? ' is-running' : ' is-idle'}${
        dragging ? ' is-dragging' : ''
      }${editMode ? ' is-editable' : ' is-openable'}`}
      style={{ left: `${tile.pos_x}%`, top: `${tile.pos_y}%` }}
      data-wc-id={tile.id}
      onPointerDown={editMode ? (e) => onDragStart(e, tile) : undefined}
      onClick={editMode ? undefined : () => onOpen(tile)}
      onKeyDown={
        editMode
          ? undefined
          : (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpen(tile);
              }
            }
      }
      role={editMode ? undefined : 'button'}
      tabIndex={editMode ? undefined : 0}
      title={editMode ? undefined : 'Open queue, operators and tracking'}
    >
      <header className="sf-tile-head">
        {editMode ? <GripVertical size={14} className="sf-tile-grip" aria-hidden /> : null}
        <div className="sf-tile-title-block">
          <h3 className="sf-tile-name">{tile.name}</h3>
          <p className="sf-tile-meta">
            {tile.code ? <span className="sf-tile-code">{tile.code}</span> : null}
            <span>
              {tile.machine_count} machine{tile.machine_count === 1 ? '' : 's'}
            </span>
          </p>
        </div>
        <StatusBadge status={isRunning ? 'running' : 'draft'}>
          {isRunning ? 'Running' : 'Idle'}
        </StatusBadge>
      </header>

      <div className="sf-tile-manager">
        <UserRound size={13} aria-hidden />
        <span>
          {tile.manager_name || 'No manager'}
          {tile.acting ? <span className="sf-acting">acting</span> : null}
        </span>
      </div>

      {isRunning ? (
        <ul className="sf-card-stack">
          {running.map((card) => (
            <li key={card.id} className="sf-card">
              <div className="sf-card-top">
                <Link
                  to={`/production/cards/${card.id}`}
                  className="sf-card-number"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {card.card_number}
                </Link>
                <span className="sf-elapsed" title="Time since start">
                  {formatElapsed(card.started_at, nowMs)}
                </span>
              </div>
              <p className="sf-card-component">{card.component_label || '—'}</p>
              <p className="sf-card-operator">
                Op · {card.operator_name || 'Unassigned'}
              </p>
              <ProgressBar
                value={card.produced}
                max={card.goal || 1}
                label={`Goal ${card.goal}`}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="sf-idle-copy">No job running</p>
      )}
    </article>
  );
}

function FloorCanvas({
  floor,
  active,
  direction,
  editMode,
  nowMs,
  onDragStart,
  draggingId,
  onOpen,
}) {
  return (
    <div
      className={`sf-canvas${active ? ' is-active' : ''}${
        direction ? ` slide-${direction}` : ''
      }`}
      aria-hidden={!active}
    >
      <div className="sf-canvas-grid" aria-hidden />
      <div className="sf-canvas-label">{floor.key}</div>
      {floor.work_centers.length === 0 ? (
        <div className="sf-canvas-empty">
          <Building2 size={22} aria-hidden />
          <p>No work centers on this floor</p>
          <span>Assign machines with a Location in Machine Master</span>
        </div>
      ) : (
        floor.work_centers.map((tile) => (
          <WorkCenterTile
            key={tile.id}
            tile={tile}
            nowMs={nowMs}
            editMode={editMode}
            onDragStart={onDragStart}
            dragging={draggingId === tile.id}
            onOpen={onOpen}
          />
        ))
      )}
    </div>
  );
}

export default function ShopFloorPage() {
  const { connected } = useSocket();
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [floorKey, setFloorKey] = useState('G');
  const [prevFloorKey, setPrevFloorKey] = useState(null);
  const [editMode, setEditMode] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());
  const [draggingId, setDraggingId] = useState(null);
  const [openTile, setOpenTile] = useState(null);
  const [assignBusy, setAssignBusy] = useState(false);
  const dragRef = useRef(null);
  const canvasHostRef = useRef(null);

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const { data } = await api.get('/production/shop-floor');
      setState(data);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Unable to load shop floor');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const onRealtime = useCallback(() => {
    load({ silent: true });
  }, [load]);
  useProductionRealtime(onRealtime, [onRealtime]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const floorsByKey = useMemo(() => {
    const map = {};
    for (const f of state?.floors || []) map[f.key] = f;
    return map;
  }, [state]);

  const activeFloor = floorsByKey[floorKey] || {
    key: floorKey,
    label: floorKey,
    work_centers: [],
  };

  const slideDirection = useMemo(() => {
    if (!prevFloorKey || prevFloorKey === floorKey) return null;
    const from = FLOOR_INDEX[prevFloorKey] ?? 0;
    const to = FLOOR_INDEX[floorKey] ?? 0;
    return to > from ? 'up' : 'down';
  }, [floorKey, prevFloorKey]);

  function selectFloor(next) {
    if (next === floorKey) return;
    setPrevFloorKey(floorKey);
    setFloorKey(next);
  }

  function updateLocalPosition(workCenterId, posX, posY) {
    setState((current) => {
      if (!current) return current;
      const patchTile = (tile) =>
        tile.id === workCenterId
          ? { ...tile, pos_x: posX, pos_y: posY, position_saved: true }
          : tile;
      return {
        ...current,
        floors: current.floors.map((f) => ({
          ...f,
          work_centers: f.work_centers.map(patchTile),
        })),
        unplaced: (current.unplaced || []).map(patchTile),
      };
    });
  }

  const onDragStart = useCallback((event, tile) => {
    if (event.button !== 0) return;
    const host = canvasHostRef.current;
    if (!host) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);

    const rect = host.getBoundingClientRect();
    dragRef.current = {
      id: tile.id,
      pointerId: event.pointerId,
      offsetX: (event.clientX - rect.left) / rect.width * 100 - tile.pos_x,
      offsetY: (event.clientY - rect.top) / rect.height * 100 - tile.pos_y,
      lastX: tile.pos_x,
      lastY: tile.pos_y,
    };
    setDraggingId(tile.id);
  }, []);

  useEffect(() => {
    if (!draggingId) return undefined;

    function onMove(event) {
      const drag = dragRef.current;
      const host = canvasHostRef.current;
      if (!drag || !host) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      let x = (event.clientX - rect.left) / rect.width * 100 - drag.offsetX;
      let y = (event.clientY - rect.top) / rect.height * 100 - drag.offsetY;
      // Soft snap to a 2% grid
      x = Math.round(Math.min(92, Math.max(2, x)) / 2) * 2;
      y = Math.round(Math.min(88, Math.max(2, y)) / 2) * 2;
      drag.lastX = x;
      drag.lastY = y;
      updateLocalPosition(drag.id, x, y);
    }

    async function onUp() {
      const drag = dragRef.current;
      dragRef.current = null;
      setDraggingId(null);
      if (!drag) return;
      try {
        await api.put(`/production/shop-floor/positions/${drag.id}`, {
          pos_x: drag.lastX,
          pos_y: drag.lastY,
        });
      } catch (err) {
        await appAlert({
          title: 'Could not save position',
          message: err.response?.data?.error || err.message || 'Save failed',
          tone: 'danger',
        });
        load({ silent: true });
      }
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggingId, load]);

  const workDate = state?.work_date || plantToday();

  async function handleFillUnassigned() {
    setAssignBusy(true);
    try {
      await api.post('/production/assign-unassigned', { date: workDate });
      await load({ silent: true });
    } catch (err) {
      await appAlert({
        title: 'Could not fill unassigned',
        message: err.response?.data?.error || err.message || 'Request failed',
        tone: 'danger',
      });
    } finally {
      setAssignBusy(false);
    }
  }

  const runningCount = useMemo(() => {
    let n = 0;
    for (const f of state?.floors || []) {
      for (const wc of f.work_centers) n += (wc.running || []).length;
    }
    return n;
  }, [state]);

  return (
    <main className="mes-shell shop-floor-page">
      <PageHeader
        eyebrow="Production"
        title="Shop Floor"
        subtitle={
          state
            ? `${runningCount} running · ${formatDisplayDate(state.work_date)}`
            : 'Live machine-center monitor'
        }
        actions={
          <>
            <span
              className={`sf-live-pill${connected ? ' is-live' : ''}`}
              title={connected ? 'Socket connected' : 'Socket offline'}
            >
              <Radio size={13} aria-hidden />
              {connected ? 'Live' : 'Offline'}
            </span>
            <button
              type="button"
              className={`mes-btn ${editMode ? 'mes-btn-primary' : 'mes-btn-secondary'}`}
              onClick={() => setEditMode((v) => !v)}
              aria-pressed={editMode}
            >
              {editMode ? <Move size={15} /> : <Pencil size={15} />}
              {editMode ? 'Done arranging' : 'Edit layout'}
            </button>
            <button
              type="button"
              className="mes-btn mes-btn-secondary"
              onClick={() => load()}
              disabled={loading}
            >
              <RefreshCw size={15} />
              Refresh
            </button>
            <button
              type="button"
              className="mes-btn mes-btn-primary"
              onClick={handleFillUnassigned}
              disabled={assignBusy}
              title="Assign every unassigned job card to an operator"
            >
              <UserPlus size={15} />
              {assignBusy ? 'Working…' : 'Fill unassigned'}
            </button>
          </>
        }
      />

      {!editMode ? (
        <p className="sf-edit-hint">
          Click a work center to see its queue, change operators, or open job card tracking.
        </p>
      ) : null}

      {error ? <p className="error-message">{error}</p> : null}

      {editMode ? (
        <p className="sf-edit-hint">
          Drag work centers to arrange this floor. Positions are saved when you drop.
        </p>
      ) : null}

      <div className="sf-stage">
        <div className="sf-canvas-host" ref={canvasHostRef}>
          {loading && !state ? (
            <div className="sf-loading">Loading shop floor…</div>
          ) : (
            (state?.floors || []).map((floor) => (
              <FloorCanvas
                key={floor.key}
                floor={floor}
                active={floor.key === floorKey}
                direction={floor.key === floorKey ? slideDirection : null}
                editMode={editMode && floor.key === floorKey}
                nowMs={nowMs}
                onDragStart={onDragStart}
                draggingId={draggingId}
                onOpen={setOpenTile}
              />
            ))
          )}

          <nav className="sf-floor-rail" aria-label="Floor">
            <div className="sf-floor-rail-track">
              {FLOOR_ORDER.map((key) => {
                const selected = key === floorKey;
                const running = (floorsByKey[key]?.work_centers || []).some(
                  (wc) => (wc.running?.length || 0) > 0
                );
                return (
                  <button
                    key={key}
                    type="button"
                    className={`sf-floor-btn${selected ? ' is-active' : ''}${
                      running ? ' has-running' : ''
                    }`}
                    aria-pressed={selected}
                    onClick={() => selectFloor(key)}
                    title={key}
                  >
                    <span className="sf-floor-key">{key}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        </div>
      </div>

      {(state?.unplaced || []).length ? (
        <section className="sf-unplaced" aria-label="Unplaced work centers">
          <header>
            <h2>Unplaced</h2>
            <p>
              No located machines — set Location on machines in Machine Master, then assign them
              to a work center.
            </p>
          </header>
          <div className="sf-unplaced-list">
            {state.unplaced.map((tile) => (
              <button
                key={tile.id}
                type="button"
                className="sf-unplaced-chip"
                onClick={() => setOpenTile(tile)}
              >
                <strong>{tile.name}</strong>
                <span>{tile.machine_count} machines</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {!loading && state && !(state.floors || []).some((f) => f.work_centers.length) && !state.unplaced?.length ? (
        <EmptyState
          title="No active work centers"
          description="Activate a work center and assign machines with a Location to see them on the floor."
          actionLabel="Work centers"
          actionHref="/work-centers"
        />
      ) : null}

      {openTile ? (
        <WorkCenterPanel
          key={openTile.id}
          workCenter={openTile}
          date={workDate}
          onClose={() => setOpenTile(null)}
        />
      ) : null}
    </main>
  );
}
