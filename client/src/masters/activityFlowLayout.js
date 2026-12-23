import { getActivityTypeMeta } from './activityFlowTypes';

export const NODE_ORIGIN = [0.5, 0];
export const STACK_GAP = 40;

/** Rough rendered height; keep in sync with the .af-node sizes in index.css. */
export function estimateNodeHeight(n) {
  const meta = getActivityTypeMeta(n.activity_type);
  const statusRow = n.status_text ? 30 : 0;
  if (meta.shape === 'diamond') return 214 + statusRow;
  const label = n.label || meta.label;
  const showType = label.trim().toLowerCase() !== meta.label.toLowerCase();
  const detail =
    n.detail_text ??
    (n.activity_type === 'raw_material'
      ? true
      : n.activity_type === 'outsource'
        ? n.supplier_name
        : n.work_center_code);
  const bomRows = (n.bom_items?.length || 0) + (n.bom_more ? 1 : 0);
  return (
    64 +
    (showType ? 28 : 0) +
    (detail ? 28 : 0) +
    (bomRows ? 22 + bomRows * 24 : 0) +
    statusRow
  );
}

/** Single-column flows are restacked by height so saved spacing never leaves big gaps. */
export function layoutPositions(apiNodes) {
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

/** Wheel scrolls vertically only; the column stays centred and can't be scrolled far past either end. */
export function flowTranslateExtent(flowNodes) {
  const bottom = (flowNodes || []).reduce(
    (max, n) => Math.max(max, n.position.y + estimateNodeHeight(n.data)),
    0
  );
  return [
    [-4000, -80],
    [4000, Math.max(bottom + 120, 2000)],
  ];
}
