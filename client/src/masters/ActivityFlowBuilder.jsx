import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlow, Controls, MarkerType, PanOnScrollMode } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CirclePlay,
  FilePlus2,
  History,
  Plus,
  Trash2,
  Workflow,
} from 'lucide-react';
import api from '../api/client';
import { appConfirm } from '../components/dialog';
import {
  AlertBanner,
  EmptyState,
  SkeletonForm,
  SlidingPillBar,
  StatusBadge,
} from '../components/mes';
import ActivityFlowNode from './ActivityFlowNode';
import {
  ACTIVITY_TYPES,
  OUTSOURCE_TYPES,
  SCHEDULABLE_TYPES,
  SINGLE_PER_FLOW_TYPES,
  getActivityTypeMeta,
} from './activityFlowTypes';
import { BomTable, useComponentBom } from './ActivityBomSection';
import { isBomsMasterSlug } from './bomsMasterSlugs';
import { formatDisplayDate } from '../utils/dateFormat';

const nodeTypes = { activity: ActivityFlowNode };
const NODE_ORIGIN = [0.5, 0];

/** Types offered in the plan table (notes don't belong on a linear route) */
const TABLE_TYPES = ACTIVITY_TYPES.filter((t) => t.value !== 'note');
const TABLE_TYPE_VALUES = new Set(TABLE_TYPES.map((t) => t.value));

/** Legacy node types are mapped to their replacement when re-planning */
const LEGACY_TYPE_MAP = { outsource_inward: 'inward_inspection' };

let rowSeq = 0;
function newRowKey() {
  rowSeq += 1;
  return `row-${Date.now()}-${rowSeq}`;
}

function emptyRow(type = '') {
  return {
    key: newRowKey(),
    activity_type: type,
    label: type ? getActivityTypeMeta(type).label : '',
    work_center_id: '',
    work_center_label: '',
    supplier_id: '',
    supplier_label: '',
    supplier_lead_days: null,
  };
}

const bySequence = (a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0);

/**
 * Route order follows the arrows, not `sequence` (drafts from the old canvas
 * builder kept stale sequences). Steps not connected to anything are dropped.
 */
function orderNodesByPath(nodes, edges) {
  const list = [...(nodes || [])];
  const links = (edges || []).filter((e) => (e.edge_kind || 'default') === 'default');
  if (!links.length) return list.sort(bySequence);

  const byId = new Map(list.map((n) => [n.id, n]));
  const children = new Map();
  const indegree = new Map();
  const linked = new Set();
  for (const e of links) {
    if (!byId.has(e.from_node_id) || !byId.has(e.to_node_id)) continue;
    linked.add(e.from_node_id);
    linked.add(e.to_node_id);
    if (!children.has(e.from_node_id)) children.set(e.from_node_id, []);
    children.get(e.from_node_id).push(e.to_node_id);
    indegree.set(e.to_node_id, (indegree.get(e.to_node_id) || 0) + 1);
  }

  const connected = list.filter((n) => linked.has(n.id)).sort(bySequence);
  const ordered = [];
  const seen = new Set();
  function walk(id) {
    if (seen.has(id)) return;
    seen.add(id);
    ordered.push(byId.get(id));
    const next = (children.get(id) || []).map((cid) => byId.get(cid)).sort(bySequence);
    for (const n of next) walk(n.id);
  }
  for (const n of connected) {
    if (!indegree.get(n.id)) walk(n.id);
  }
  for (const n of connected) walk(n.id);
  return ordered;
}

function rowsFromNodes(nodes, edges) {
  const ordered = orderNodesByPath(nodes, edges).filter((n) => n.activity_type !== 'note');
  if (!ordered.length) {
    return [
      emptyRow('raw_material'),
      emptyRow('machining'),
      emptyRow('inspection'),
      emptyRow('packing'),
      emptyRow('dispatch'),
    ];
  }
  return ordered.map((n) => {
    const mapped = LEGACY_TYPE_MAP[n.activity_type] || n.activity_type;
    const type = TABLE_TYPE_VALUES.has(mapped) ? mapped : '';
    const keepLabel = mapped === n.activity_type;
    return {
      key: newRowKey(),
      activity_type: type,
      label: keepLabel ? n.label || '' : getActivityTypeMeta(type).label,
      work_center_id: SCHEDULABLE_TYPES.has(type) ? n.work_center_id || '' : '',
      work_center_label:
        SCHEDULABLE_TYPES.has(type) && n.work_center_code
          ? `${n.work_center_code} — ${n.work_center_name || ''}`
          : '',
      supplier_id: OUTSOURCE_TYPES.has(type) ? n.supplier_id || '' : '',
      supplier_label: OUTSOURCE_TYPES.has(type) ? n.supplier_name || '' : '',
      supplier_lead_days: OUTSOURCE_TYPES.has(type) ? n.lead_time_days ?? null : null,
    };
  });
}

function FlowStatusBadge({ status, revision }) {
  if (!status) return null;
  return (
    <StatusBadge status={status}>
      {status} · rev {revision ?? '—'}
    </StatusBadge>
  );
}

function formatDate(d) {
  if (!d) return '';
  return formatDisplayDate(d);
}

const STACK_GAP = 40;
const BOM_CARD_ID = '__bom_card__';
const BOM_CARD_MAX_ITEMS = 6;

/** Rough rendered height; keep in sync with the .af-node sizes in index.css. */
function estimateNodeHeight(n) {
  const meta = getActivityTypeMeta(n.activity_type);
  if (meta.shape === 'diamond') return 214;
  const label = n.label || meta.label;
  const showType = label.trim().toLowerCase() !== meta.label.toLowerCase();
  const detail =
    n.activity_type === 'raw_material'
      ? true
      : n.activity_type === 'outsource'
        ? n.supplier_name
        : n.work_center_code;
  const bomRows = (n.bom_items?.length || 0) + (n.bom_more ? 1 : 0);
  return 64 + (showType ? 28 : 0) + (detail ? 28 : 0) + (bomRows ? 22 + bomRows * 24 : 0);
}

/** Single-column flows are restacked by height so saved spacing never leaves big gaps. */
function layoutPositions(apiNodes) {
  const nodes = apiNodes || [];
  const xs = new Set(nodes.map((n) => Number(n.position_x) || 0));
  if (xs.size > 1) {
    return new Map(
      nodes.map((n) => [n.id, { x: Number(n.position_x) || 0, y: Number(n.position_y) || 0 }])
    );
  }
  const ordered = [...nodes].sort(
    (a, b) =>
      (Number(a.position_y) || 0) - (Number(b.position_y) || 0) ||
      (Number(a.sequence) || 0) - (Number(b.sequence) || 0)
  );
  const positions = new Map();
  let y = 0;
  for (const n of ordered) {
    positions.set(n.id, { x: 0, y });
    y += estimateNodeHeight(n) + STACK_GAP;
  }
  return positions;
}

function toFlowNodes(apiNodes) {
  const positions = layoutPositions(apiNodes);
  return (apiNodes || []).map((n) => ({
    id: n.id,
    type: 'activity',
    position: positions.get(n.id) || { x: 0, y: 0 },
    data: { ...n },
    draggable: false,
    connectable: false,
    selectable: true,
  }));
}

function toFlowEdges(apiEdges) {
  return (apiEdges || []).map((e) => ({
    id: e.id,
    source: e.from_node_id,
    target: e.to_node_id,
    selectable: false,
    focusable: false,
    markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18, color: '#94a3b8' },
    style: {
      stroke: e.edge_kind === 'rework' ? '#f59e0b' : '#94a3b8',
      strokeWidth: 2,
      strokeDasharray: e.edge_kind === 'optional' ? '6 4' : undefined,
    },
  }));
}

function useOutsideClose(ref, setOpen) {
  useEffect(() => {
    function onDoc(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [ref, setOpen]);
}

function WorkCenterSelect({ value, label, onChange, disabled }) {
  const [options, setOptions] = useState([]);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useOutsideClose(wrapRef, setOpen);

  useEffect(() => {
    if (!open) return undefined;
    const t = setTimeout(() => {
      api
        .get('/work-centers/lookup', { params: { search: search.trim() } })
        .then(({ data }) => setOptions(data.results || []))
        .catch(() => setOptions([]));
    }, 200);
    return () => clearTimeout(t);
  }, [open, search]);

  return (
    <div ref={wrapRef} className="af-select">
      <button
        type="button"
        className={`af-select-btn${value ? '' : ' is-placeholder'}`}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {label || (value ? 'Selected work center' : 'Select work center…')}
      </button>
      {open && !disabled ? (
        <div className="af-dropdown">
          <input
            type="search"
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search…"
          />
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => {
                onChange({ id: o.id, label: o.label });
                setOpen(false);
              }}
            >
              {o.label}
            </button>
          ))}
          {!options.length ? <p className="af-dropdown-empty">No results</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function SupplierSelect({ value, label, onChange, disabled }) {
  const [options, setOptions] = useState([]);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useOutsideClose(wrapRef, setOpen);

  useEffect(() => {
    if (!open) return;
    api
      .get('/suppliers')
      .then(({ data }) => setOptions(data.suppliers || []))
      .catch(() => setOptions([]));
  }, [open]);

  const q = search.trim().toLowerCase();
  const filtered = q
    ? options.filter((s) => String(s.name || '').toLowerCase().includes(q))
    : options;

  return (
    <div ref={wrapRef} className="af-select">
      <button
        type="button"
        className={`af-select-btn${value ? '' : ' is-placeholder'}`}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {label || (value ? 'Selected supplier' : 'Select supplier…')}
      </button>
      {open && !disabled ? (
        <div className="af-dropdown">
          <input
            type="search"
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search…"
          />
          {filtered.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                onChange({ id: s.id, label: s.name, lead_time_days: s.lead_time_days ?? null });
                setOpen(false);
              }}
            >
              {s.name}
              {s.lead_time_days != null && s.lead_time_days !== '' ? (
                <span className="af-dropdown-hint"> · {s.lead_time_days}d lead</span>
              ) : (
                <span className="af-dropdown-hint is-warn"> · no lead days</span>
              )}
            </button>
          ))}
          {!filtered.length ? <p className="af-dropdown-empty">No results</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function SupplierLeadDaysInput({ supplierId, disabled, onSaved }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  async function save() {
    if (value === '' || busy) return;
    const days = Number(value);
    if (!Number.isInteger(days) || days < 0) {
      setErr('Whole days, 0 or more');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const { data } = await api.patch(`/suppliers/${supplierId}/lead-days`, { lead_time_days: days });
      onSaved(data?.supplier?.lead_time_days ?? days);
    } catch (e) {
      setErr(e.response?.data?.error || 'Unable to save lead days');
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="af-plan-hint is-warn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      Lead days
      <input
        type="number"
        min="0"
        step="1"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            save();
          }
        }}
        disabled={disabled || busy}
        placeholder="e.g. 7"
        aria-label="Supplier lead days"
        style={{ width: 72 }}
      />
      {busy ? 'Saving…' : err}
    </span>
  );
}

function PlanTable({ rows, setRows, saving, bomPanel = null }) {
  function updateRow(key, patch) {
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function setSupplierLeadDays(supplierId, days) {
    setRows((list) =>
      list.map((r) => (r.supplier_id === supplierId ? { ...r, supplier_lead_days: days } : r))
    );
  }

  function changeType(row, type) {
    const prevDefault = row.activity_type ? getActivityTypeMeta(row.activity_type).label : '';
    const label = !row.label.trim() || row.label === prevDefault
      ? (type ? getActivityTypeMeta(type).label : '')
      : row.label;
    updateRow(row.key, {
      activity_type: type,
      label,
      ...(SCHEDULABLE_TYPES.has(type) ? {} : { work_center_id: '', work_center_label: '' }),
      ...(OUTSOURCE_TYPES.has(type)
        ? {}
        : { supplier_id: '', supplier_label: '', supplier_lead_days: null }),
    });
  }

  function move(index, delta) {
    setRows((list) => {
      const next = [...list];
      const target = index + delta;
      if (target < 0 || target >= next.length) return list;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function remove(key) {
    setRows((list) => list.filter((r) => r.key !== key));
  }

  return (
    <div className="af-plan">
      <table className="af-plan-table">
        <thead>
          <tr>
            <th className="af-plan-col-no">#</th>
            <th>Type of activity</th>
            <th>Name of activity</th>
            <th>Work center / Supplier</th>
            <th className="af-plan-col-actions" aria-label="Line actions" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const meta = row.activity_type ? getActivityTypeMeta(row.activity_type) : null;
            const needsWc = SCHEDULABLE_TYPES.has(row.activity_type);
            const isOutsource = OUTSOURCE_TYPES.has(row.activity_type);
            return (
              <Fragment key={row.key}>
              <tr className={row.activity_type === 'raw_material' && bomPanel ? 'af-plan-row-bom' : undefined}>
                <td className="af-plan-col-no">
                  <span
                    className="af-plan-dot"
                    style={{ '--af-node-accent': meta?.color || '#cbd5e1' }}
                  >
                    {index + 1}
                  </span>
                </td>
                <td>
                  <select
                    value={row.activity_type}
                    onChange={(e) => changeType(row, e.target.value)}
                    disabled={saving}
                  >
                    <option value="">Select type…</option>
                    {TABLE_TYPES.map((t) => {
                      const taken =
                        SINGLE_PER_FLOW_TYPES.has(t.value) &&
                        row.activity_type !== t.value &&
                        rows.some((r) => r.activity_type === t.value);
                      return (
                        <option key={t.value} value={t.value} disabled={taken}>
                          {t.label}
                          {taken ? ' (already added)' : ''}
                        </option>
                      );
                    })}
                  </select>
                </td>
                <td>
                  <input
                    value={row.label}
                    onChange={(e) => updateRow(row.key, { label: e.target.value })}
                    placeholder={meta?.label || 'Activity name'}
                    disabled={saving}
                  />
                </td>
                <td>
                  {needsWc ? (
                    <WorkCenterSelect
                      value={row.work_center_id}
                      label={row.work_center_label}
                      disabled={saving}
                      onChange={({ id, label }) =>
                        updateRow(row.key, { work_center_id: id || '', work_center_label: label || '' })
                      }
                    />
                  ) : isOutsource ? (
                    <div className="af-plan-supplier">
                      <SupplierSelect
                        value={row.supplier_id}
                        label={row.supplier_label}
                        disabled={saving}
                        onChange={({ id, label, lead_time_days }) =>
                          updateRow(row.key, {
                            supplier_id: id || '',
                            supplier_label: label || '',
                            supplier_lead_days: lead_time_days,
                          })
                        }
                      />
                      {!row.supplier_id ? null : row.supplier_lead_days == null ||
                        row.supplier_lead_days === '' ? (
                        <SupplierLeadDaysInput
                          key={row.supplier_id}
                          supplierId={row.supplier_id}
                          disabled={saving}
                          onSaved={(days) => setSupplierLeadDays(row.supplier_id, days)}
                        />
                      ) : (
                        <span className="af-plan-hint">
                          {`${row.supplier_lead_days}d lead (from Suppliers)`}
                        </span>
                      )}
                    </div>
                  ) : row.activity_type === 'raw_material' ? (
                    <span className="af-plan-na">Bill of Materials below</span>
                  ) : (
                    <span className="af-plan-na">—</span>
                  )}
                </td>
                <td className="af-plan-col-actions">
                  <button
                    type="button"
                    className="af-plan-icon"
                    onClick={() => move(index, -1)}
                    disabled={saving || index === 0}
                    title="Move up"
                    aria-label="Move up"
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    type="button"
                    className="af-plan-icon"
                    onClick={() => move(index, 1)}
                    disabled={saving || index === rows.length - 1}
                    title="Move down"
                    aria-label="Move down"
                  >
                    <ArrowDown size={14} />
                  </button>
                  <button
                    type="button"
                    className="af-plan-icon is-danger"
                    onClick={() => remove(row.key)}
                    disabled={saving || rows.length <= 1}
                    title="Remove line"
                    aria-label="Remove line"
                  >
                    <Trash2 size={14} />
                  </button>
                </td>
              </tr>
              {row.activity_type === 'raw_material' && bomPanel ? (
                <tr className="af-plan-bom-row">
                  <td />
                  <td colSpan={4}>{bomPanel}</td>
                </tr>
              ) : null}
              </Fragment>
            );
          })}
          {bomPanel && !rows.some((r) => r.activity_type === 'raw_material') ? (
            <tr>
              <td />
              <td colSpan={4}>
                <span className="af-plan-hint">
                  Add a Raw Materials line to edit the Bill of Materials here.
                </span>
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <button
        type="button"
        className="neutral-button af-plan-add"
        onClick={() => setRows((list) => [...list, emptyRow()])}
        disabled={saving}
      >
        <Plus size={14} /> Add line
      </button>
    </div>
  );
}

function NodeDetails({ node, stepNo, stepCount, bomLines = [] }) {
  if (!node) {
    return (
      <div className="af-info-empty">
        <Workflow size={20} strokeWidth={1.5} />
        <p>Select a step to see its details</p>
      </div>
    );
  }
  const meta = getActivityTypeMeta(node.activity_type);
  const facts = [];
  if (SCHEDULABLE_TYPES.has(node.activity_type)) {
    facts.push({
      label: 'Work center',
      value: node.work_center_code || 'Not set',
      sub: node.work_center_code ? node.work_center_name : null,
      missing: !node.work_center_code,
    });
  }
  if (OUTSOURCE_TYPES.has(node.activity_type)) {
    facts.push({
      label: 'Supplier',
      value: node.supplier_name || 'Not set',
      missing: !node.supplier_name,
    });
    facts.push({
      label: 'Lead time',
      value: node.lead_time_days != null ? `${node.lead_time_days} days` : '—',
    });
    facts.push({
      label: 'Min ship qty',
      value: node.min_ship_qty != null ? `${node.min_ship_qty}` : '—',
    });
  }

  return (
    <div className="af-info" style={{ '--af-node-accent': meta.color }}>
      <div className="af-info-head">
        <span className="af-info-type">{meta.label}</span>
        {stepNo ? (
          <span className="af-info-step">
            Step {stepNo}
            {stepCount ? <span className="af-info-step-total"> / {stepCount}</span> : null}
          </span>
        ) : null}
      </div>
      <div className="af-info-title">{node.label || meta.label}</div>

      {facts.length ? (
        <dl className="af-info-facts">
          {facts.map((f) => (
            <div key={f.label} className="af-info-fact">
              <dt>{f.label}</dt>
              <dd className={f.missing ? 'is-missing' : ''}>
                {f.value}
                {f.sub ? <span className="af-info-fact-sub">{f.sub}</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {node.activity_type === 'raw_material' ? (
        bomLines.length ? (
          <dl className="af-info-facts af-info-bom">
            {bomLines.map(({ node: line, depth }) => (
              <div key={`${line.edge?.id || line.recordId}-${depth}`} className="af-info-fact">
                <dt style={depth ? { paddingLeft: depth * 12 } : undefined}>{line.label}</dt>
                <dd>
                  {line.edge?.quantity ?? '—'} {line.edge?.uom || ''}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="af-info-notes">
            No BOM lines yet. Click New plan and add them under the Raw Materials line.
          </p>
        )
      ) : null}

      {node.notes ? <p className="af-info-notes">{node.notes}</p> : null}
    </div>
  );
}

export default function ActivityFlowBuilder({ slug, recordId }) {
  const base = `/masters/${slug}/records/${recordId}/activity-flow`;

  const bomEnabled = isBomsMasterSlug(slug);
  const bom = useComponentBom(slug, recordId, bomEnabled);

  const [version, setVersion] = useState(null);
  const [apiNodes, setApiNodes] = useState([]);
  const [apiEdges, setApiEdges] = useState([]);
  const [hasActive, setHasActive] = useState(false);
  const [history, setHistory] = useState([]);
  const [showHistory, setShowHistory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [mode, setMode] = useState('diagram');
  const [rows, setRows] = useState([]);
  const canvasWrapRef = useRef(null);
  const [viewingOld, setViewingOld] = useState(false);
  const [draftState, setDraftState] = useState(null);

  const draftTimer = useRef(null);
  const pendingSteps = useRef(null);
  const knownDraftId = useRef(null);

  const applyPayload = useCallback((data, { forceDiagram = false } = {}) => {
    const v = data.version || null;
    const nodes = data.nodes || [];
    setVersion(v);
    setApiNodes(nodes);
    setApiEdges(data.edges || []);
    setHasActive(!!data.has_active_version || v?.status === 'active');
    if (v?.status === 'draft') knownDraftId.current = v.id;
    setSelectedNodeId(null);
    const needsPlan = !forceDiagram && (!v || v.status === 'draft' || !nodes.length);
    setMode(needsPlan ? 'table' : 'diagram');
    if (needsPlan) {
      setRows(rowsFromNodes(nodes, data.edges));
      setDraftState(v?.status === 'draft' && nodes.length ? 'saved' : null);
    }
  }, []);

  const flushDraft = useCallback(async () => {
    clearTimeout(draftTimer.current);
    draftTimer.current = null;
    const steps = pendingSteps.current;
    if (!steps) return;
    pendingSteps.current = null;
    setDraftState('saving');
    try {
      const { data } = await api.put(`${base}/draft-steps`, { steps });
      setVersion((prev) => (prev?.id === data.version?.id ? prev : data.version));
      setDraftState('saved');
      if (data.version?.id && data.version.id !== knownDraftId.current) {
        knownDraftId.current = data.version.id;
        const { data: hist } = await api.get(`${base}/history`);
        setHistory(hist.history || []);
      }
    } catch (err) {
      console.error('Draft save failed:', err);
      setDraftState('error');
    }
  }, [base]);

  /** Table edits go through here so they are remembered as the draft. */
  const editRows = useCallback(
    (updater) => {
      setRows((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        pendingSteps.current = next.map((r) => ({
          activity_type: r.activity_type,
          label: r.label.trim(),
          work_center_id: r.work_center_id || null,
          supplier_id: r.supplier_id || null,
        }));
        return next;
      });
      setDraftState('dirty');
      clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(() => {
        flushDraft();
      }, 800);
    },
    [flushDraft]
  );

  useEffect(() => () => {
    if (pendingSteps.current) flushDraft();
  }, [flushDraft]);

  const loadFlow = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const { data } = await api.get(base);
      applyPayload(data);
      setViewingOld(false);
    } catch (err) {
      console.error('Failed to load activity flow:', err);
      setError(err.response?.data?.error || 'Unable to load activity flow');
    } finally {
      setLoading(false);
    }
  }, [base, applyPayload]);

  const loadHistory = useCallback(async () => {
    try {
      const { data } = await api.get(`${base}/history`);
      setHistory(data.history || []);
    } catch (err) {
      console.error('Failed to load history:', err);
    }
  }, [base]);

  useEffect(() => {
    loadFlow();
    loadHistory();
  }, [loadFlow, loadHistory]);

  const orderedIds = useMemo(
    () => orderNodesByPath(apiNodes, apiEdges).map((n) => n.id),
    [apiNodes, apiEdges]
  );

  const bomCard = useMemo(() => {
    const top = bom.lines.filter((l) => l.depth === 0);
    const items = top.slice(0, BOM_CARD_MAX_ITEMS).map(({ node }) => ({
      key: node.edge?.id || node.recordId,
      label: node.label,
      qty: `${node.edge?.quantity ?? '—'} ${node.edge?.uom || ''}`.trim(),
    }));
    return {
      detail_text: top.length ? `${top.length} BOM line${top.length === 1 ? '' : 's'}` : 'No BOM lines yet',
      bom_items: items,
      bom_more: Math.max(0, top.length - items.length),
    };
  }, [bom.lines]);

  // Every component flow shows the BOM card; older flows without one get it drawn at the top.
  const { displayNodes, displayEdges } = useMemo(() => {
    const nodes = apiNodes.map((n) => (n.activity_type === 'raw_material' ? { ...n, ...bomCard } : n));
    const hasCard = apiNodes.some((n) => n.activity_type === 'raw_material');
    if (!bomEnabled || hasCard || !orderedIds.length) {
      return { displayNodes: nodes, displayEdges: apiEdges };
    }
    const top = Math.min(...apiNodes.map((n) => Number(n.position_y) || 0));
    return {
      displayNodes: [
        {
          id: BOM_CARD_ID,
          activity_type: 'raw_material',
          label: 'Raw Materials',
          sequence: 0,
          position_x: Number(apiNodes[0]?.position_x) || 0,
          position_y: top - 320,
          ...bomCard,
        },
        ...nodes,
      ],
      displayEdges: [
        ...apiEdges,
        { id: `${BOM_CARD_ID}-edge`, from_node_id: BOM_CARD_ID, to_node_id: orderedIds[0], edge_kind: 'default' },
      ],
    };
  }, [apiNodes, apiEdges, bomCard, bomEnabled, orderedIds]);

  const flowNodes = useMemo(
    () => toFlowNodes(displayNodes).map((n) => ({ ...n, selected: n.id === selectedNodeId })),
    [displayNodes, selectedNodeId]
  );
  const flowEdges = useMemo(() => toFlowEdges(displayEdges), [displayEdges]);

  // Wheel scrolls vertically only; the column stays centred and can't be scrolled far past either end.
  const translateExtent = useMemo(() => {
    const bottom = flowNodes.reduce(
      (max, n) => Math.max(max, n.position.y + estimateNodeHeight(n.data)),
      0
    );
    return [
      [-4000, -80],
      [4000, Math.max(bottom + 120, 2000)],
    ];
  }, [flowNodes]);

  const selectedNode = displayNodes.find((n) => n.id === selectedNodeId) || null;
  const selectedStepNo = selectedNode ? orderedIds.indexOf(selectedNode.id) + 1 : null;

  async function startNewPlan() {
    setMessage(null);
    setError(null);
    const draft = history.find((h) => h.status === 'draft');
    if (draft && draft.id !== version?.id) {
      try {
        const { data } = await api.get(`${base}/versions/${draft.id}`);
        if ((data.nodes || []).length) {
          applyPayload(data);
          setViewingOld(false);
          return;
        }
      } catch (err) {
        console.error('Failed to load draft:', err);
      }
    }
    setRows(rowsFromNodes(apiNodes, apiEdges));
    setDraftState(null);
    setMode('table');
  }

  async function cancelNewPlan() {
    setError(null);
    await flushDraft();
    await loadHistory();
    if (viewingOld || version?.status === 'draft') {
      const { data: hist } = await api.get(`${base}/history`).catch(() => ({ data: {} }));
      const active = (hist?.history || history).find((h) => h.status === 'active');
      if (active) {
        await handleViewVersion(active.id);
      } else {
        await loadFlow();
      }
      return;
    }
    setMode('diagram');
  }

  async function handleGenerate() {
    const steps = rows.map((r) => ({
      activity_type: r.activity_type,
      label: r.label.trim(),
      work_center_id: r.work_center_id || null,
      supplier_id: r.supplier_id || null,
    }));
    if (
      hasActive &&
      !(await appConfirm({
        title: 'Generate new plan',
        message:
          'Generate this plan and make it active? The current active flow will be retired.',
        confirmLabel: 'Generate',
        tone: 'warning',
      }))
    ) {
      return;
    }
    clearTimeout(draftTimer.current);
    pendingSteps.current = null;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const { data } = await api.post(`${base}/generate`, { steps });
      setDraftState(null);
      applyPayload(data, { forceDiagram: true });
      setViewingOld(false);
      setMessage(data.message || 'Activity work flow generated');
      await loadHistory();
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to generate activity flow');
      pendingSteps.current = steps;
      await flushDraft();
    } finally {
      setSaving(false);
    }
  }

  async function handleViewVersion(versionId) {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const { data } = await api.get(`${base}/versions/${versionId}`);
      applyPayload(data, { forceDiagram: true });
      setViewingOld(data.version?.status !== 'active');
      setShowHistory(false);
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load version');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <SkeletonForm embedded showHeader={false} />;
  }

  const viewTab = showHistory ? 'history' : 'flow';
  const isTable = mode === 'table' && !showHistory;
  const canCancelPlan = isTable && hasActive;

  return (
    <div className="af-builder">
      <div className="af-toolbar">
        <div className="af-toolbar-left">
          <h2 className="af-title">Activity Work Flow</h2>
          {version ? (
            <FlowStatusBadge status={version.status} revision={version.revision} />
          ) : (
            <span className="af-empty-chip">No flow yet</span>
          )}
        </div>

        <div className="af-toolbar-right">
          <SlidingPillBar className="mes-view-toggle" role="group" aria-label="Flow view">
            <button
              type="button"
              className={`mes-view-toggle-btn${viewTab === 'flow' ? ' is-active' : ''}`}
              onClick={() => setShowHistory(false)}
            >
              Flow
            </button>
            <button
              type="button"
              className={`mes-view-toggle-btn${viewTab === 'history' ? ' is-active' : ''}`}
              onClick={() => setShowHistory(true)}
            >
              History
            </button>
          </SlidingPillBar>

          {!showHistory ? (
            <div className="af-toolbar-actions">
              {isTable ? (
                <>
                  {draftState ? (
                    <span className={`af-draft-state is-${draftState}`}>
                      {draftState === 'saving' || draftState === 'dirty'
                        ? 'Saving draft…'
                        : draftState === 'error'
                          ? 'Draft not saved'
                          : 'Draft saved'}
                    </span>
                  ) : null}
                  {canCancelPlan ? (
                    <button
                      type="button"
                      className="neutral-button"
                      onClick={cancelNewPlan}
                      disabled={saving}
                    >
                      Cancel
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="primary-button"
                    onClick={handleGenerate}
                    disabled={saving || !rows.length}
                  >
                    <CirclePlay size={16} />
                    {saving ? 'Generating…' : 'Generate'}
                  </button>
                </>
              ) : (
                <>
                  {viewingOld ? (
                    <button
                      type="button"
                      className="neutral-button"
                      onClick={loadFlow}
                      disabled={saving}
                    >
                      Back to current
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="primary-button"
                    onClick={startNewPlan}
                    disabled={saving}
                  >
                    <FilePlus2 size={16} />
                    New plan
                  </button>
                </>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {error ? <AlertBanner tone="danger">{error}</AlertBanner> : null}
      {message && !error ? (
        <AlertBanner tone="success" icon={CheckCircle2}>
          {message}
        </AlertBanner>
      ) : null}
      {viewingOld && !showHistory && !isTable ? (
        <AlertBanner tone="amber">
          Viewing revision {version?.revision} ({version?.status}). Read-only.
        </AlertBanner>
      ) : null}

      {showHistory ? (
        <section className="af-history">
          {history.length === 0 ? (
            <EmptyState
              icon={History}
              title="No revisions yet"
              description="Generate a plan to start revision history."
            />
          ) : (
            <div className="af-history-list">
              {history.map((rev) => (
                <button
                  key={rev.id}
                  type="button"
                  className={`af-history-row${rev.id === version?.id ? ' is-current' : ''}`}
                  onClick={() => handleViewVersion(rev.id)}
                >
                  <div className="af-history-title-row">
                    <strong>Revision {rev.revision}</strong>
                    <FlowStatusBadge status={rev.status} revision={rev.revision} />
                    {rev.id === version?.id ? <span className="af-history-current">Current</span> : null}
                  </div>
                  <span className="af-history-meta">
                    {formatDate(rev.valid_from) || '—'} — {formatDate(rev.valid_to) || 'present'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      ) : isTable ? (
        <PlanTable
          rows={rows}
          setRows={editRows}
          saving={saving}
          bomPanel={bomEnabled ? <BomTable bom={bom} recordId={recordId} embedded /> : null}
        />
      ) : (
        <div className="af-workspace">
          <div ref={canvasWrapRef} className="af-canvas-wrap">
            {!apiNodes.length ? (
              <div className="af-canvas-empty">
                <EmptyState
                  icon={Workflow}
                  title="No activities yet"
                  description="Click New plan to list the activities and generate the activity work flow."
                  actionLabel="New plan"
                  onAction={startNewPlan}
                />
              </div>
            ) : null}
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={nodeTypes}
              nodeOrigin={NODE_ORIGIN}
              onNodeClick={(_, node) => setSelectedNodeId(node.id)}
              onPaneClick={() => setSelectedNodeId(null)}
              onInit={(rf) => {
                const width = canvasWrapRef.current?.clientWidth || 800;
                rf.setViewport({ x: width / 2, y: 32, zoom: 1 });
              }}
              minZoom={0.3}
              maxZoom={1.5}
              translateExtent={translateExtent}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable
              panOnDrag={false}
              panOnScroll
              panOnScrollMode={PanOnScrollMode.Vertical}
              zoomOnScroll={false}
              zoomOnPinch={false}
              zoomOnDoubleClick={false}
              preventScrolling
              deleteKeyCode={null}
              selectionKeyCode={null}
              multiSelectionKeyCode={null}
              proOptions={{ hideAttribution: true }}
            >
              <Controls position="top-right" showInteractive={false} showFitView={false} />
            </ReactFlow>
          </div>

          <aside className="af-inspector-panel af-info-panel">
            <NodeDetails
              node={selectedNode}
              stepNo={selectedStepNo}
              stepCount={apiNodes.length}
              bomLines={bom.lines}
            />
          </aside>
        </div>
      )}

    </div>
  );
}
