import { useMemo, useRef, useState } from 'react';
import { ReactFlow, Controls, MarkerType, PanOnScrollMode } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Workflow } from 'lucide-react';
import ActivityFlowNode from '../masters/ActivityFlowNode';
import {
  OUTSOURCE_TYPES,
  SCHEDULABLE_TYPES,
  getActivityTypeMeta,
} from '../masters/activityFlowTypes';
import { NODE_ORIGIN, flowTranslateExtent, layoutPositions } from '../masters/activityFlowLayout';
import { formatDisplayDateTime } from '../utils/dateFormat';

const nodeTypes = { activity: ActivityFlowNode };

const STATUS_LABEL = {
  done: 'Done',
  running: 'Running',
  pending: 'Pending',
  passed: 'Passed',
  ahead: 'Ahead',
};

function formatQty(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return Number.isInteger(v) ? String(v) : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function firstName(name) {
  return name ? String(name).trim().split(/\s+/)[0] : '';
}

function trackStatus(track) {
  if (!track) return 'pending';
  if (track.status === 'info') return track.phase === 'passed' ? 'passed' : 'ahead';
  return track.status || 'pending';
}

function statusText(status, track) {
  const label = STATUS_LABEL[status] || 'Pending';
  if ((status === 'done' || status === 'running') && track?.operator_name) {
    return `${label} · ${firstName(track.operator_name)}`;
  }
  return label;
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

function TrackingDetails({ node, stepNo, stepCount }) {
  if (!node) {
    return (
      <div className="af-info-empty">
        <Workflow size={20} strokeWidth={1.5} />
        <p>Select a step to see who ran it</p>
      </div>
    );
  }
  const meta = getActivityTypeMeta(node.activity_type);
  const track = node.tracking || {};
  const status = node.track_status;
  const ran = status === 'done' || status === 'running';
  const facts = [];

  if (SCHEDULABLE_TYPES.has(node.activity_type) || node.work_center_code) {
    facts.push({
      label: 'Work center',
      value: node.work_center_code || '—',
      sub: node.work_center_code ? node.work_center_name : null,
    });
  }
  if (OUTSOURCE_TYPES.has(node.activity_type)) {
    facts.push({ label: 'Supplier', value: node.supplier_name || '—' });
  }
  facts.push({
    label: 'Operator',
    value: ran ? track.operator_name || (status === 'running' ? 'Unassigned' : '—') : '—',
    sub: ran && track.operator_code ? track.operator_code : null,
  });
  if (ran) {
    facts.push({ label: status === 'running' ? 'Good so far' : 'Good', value: formatQty(track.good_qty) });
  }
  if (status === 'done') {
    facts.push({ label: 'Scrap', value: formatQty(track.scrap_qty) });
    facts.push({
      label: 'Efficiency',
      value: track.efficiency_pct != null ? `${track.efficiency_pct}%` : '—',
    });
    if (track.completed_at) {
      facts.push({ label: 'Completed', value: formatDisplayDateTime(track.completed_at) });
    }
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
      <span className={`af-node-status is-${status} pc-af-info-status`}>
        <span className="af-node-status-dot" aria-hidden="true" />
        {STATUS_LABEL[status] || 'Pending'}
      </span>
      <dl className="af-info-facts">
        {facts.map((f) => (
          <div key={f.label} className="af-info-fact">
            <dt>{f.label}</dt>
            <dd>
              {f.value}
              {f.sub ? <span className="af-info-fact-sub">{f.sub}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Same fixed, centred canvas as the component's activity work flow, with tracking status on each step. */
export default function ProductionCardFlowChart({ flow, tracking, children }) {
  const canvasWrapRef = useRef(null);
  const [selectedId, setSelectedId] = useState(undefined);

  const trackById = useMemo(() => {
    const map = {};
    for (const t of tracking || []) map[t.node_id] = t;
    return map;
  }, [tracking]);

  const displayNodes = useMemo(
    () =>
      (flow?.nodes || []).map((n) => {
        const track = trackById[n.id] || null;
        const status = trackStatus(track);
        return {
          ...n,
          work_center_code: n.work_center_code || track?.work_center_code || null,
          work_center_name: n.work_center_name || track?.work_center_name || null,
          tracking: track,
          track_status: status,
          status_text: statusText(status, track),
        };
      }),
    [flow?.nodes, trackById]
  );

  const orderedIds = useMemo(() => {
    const positions = layoutPositions(displayNodes);
    return [...displayNodes]
      .sort((a, b) => positions.get(a.id).y - positions.get(b.id).y || positions.get(a.id).x - positions.get(b.id).x)
      .map((n) => n.id);
  }, [displayNodes]);

  const runningId = useMemo(
    () => displayNodes.find((n) => n.track_status === 'running')?.id || null,
    [displayNodes]
  );
  const activeId = selectedId === undefined ? runningId : selectedId;

  const flowNodes = useMemo(() => {
    const positions = layoutPositions(displayNodes);
    return displayNodes.map((n) => ({
      id: n.id,
      type: 'activity',
      position: positions.get(n.id) || { x: 0, y: 0 },
      data: n,
      draggable: false,
      connectable: false,
      selectable: true,
      selected: n.id === activeId,
    }));
  }, [displayNodes, activeId]);
  const flowEdges = useMemo(() => toFlowEdges(flow?.edges), [flow?.edges]);
  const translateExtent = useMemo(() => flowTranslateExtent(flowNodes), [flowNodes]);

  const selectedNode = displayNodes.find((n) => n.id === activeId) || null;
  const selectedStepNo = selectedNode ? orderedIds.indexOf(selectedNode.id) + 1 : null;

  return (
    <div className={`af-workspace pc-af-workspace${children ? ' has-side' : ''}`}>
      <div ref={canvasWrapRef} className="af-canvas-wrap">
        {!flowNodes.length ? (
          <div className="af-canvas-empty">
            <p className="muted">No activity flow frozen on this card’s schedule.</p>
          </div>
        ) : null}
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={nodeTypes}
          nodeOrigin={NODE_ORIGIN}
          onNodeClick={(_, node) => setSelectedId(node.id)}
          onPaneClick={() => setSelectedId(null)}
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
        <TrackingDetails
          node={selectedNode}
          stepNo={selectedStepNo}
          stepCount={displayNodes.length}
        />
      </aside>

      {children}
    </div>
  );
}
