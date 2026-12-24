/**
 * `shape` drives the node outline on the flow canvas:
 * oval (operation / packing), arrow (outsource / dispatch), diamond (inspections),
 * rect (raw materials / BOM), card (default).
 */
export const ACTIVITY_TYPES = [
  { value: 'raw_material', label: 'Raw Materials', color: '#b45309', shape: 'rect' },
  { value: 'machining', label: 'Operation', color: '#2563eb', shape: 'oval' },
  { value: 'inward_inspection', label: 'Inward Inspection', color: '#9333ea', shape: 'diamond' },
  { value: 'inspection', label: 'Inspection', color: '#7c3aed', shape: 'diamond' },
  { value: 'outsource', label: 'Outsource', color: '#ea580c', shape: 'arrow' },
  { value: 'assembly', label: 'Assembly', color: '#0891b2', shape: 'card' },
  { value: 'firewall', label: 'Fire Wall', color: '#dc2626', shape: 'card' },
  { value: 'packing', label: 'Packing', color: '#059669', shape: 'oval' },
  { value: 'dispatch', label: 'Dispatch', color: '#0f766e', shape: 'arrow' },
  { value: 'note', label: 'Note', color: '#6b7280', shape: 'card' },
];

/** Labels for legacy nodes that may still exist on older flows */
const LEGACY_TYPES = {
  material_issue: { value: 'material_issue', label: 'Material Issue', color: '#64748b', shape: 'card' },
  storage: { value: 'storage', label: 'Storage', color: '#78716c', shape: 'card' },
  outsource_inward: {
    value: 'outsource_inward',
    label: 'Outsource Inward (legacy)',
    color: '#c2410c',
    shape: 'card',
  },
};

export function getActivityTypeMeta(type) {
  return (
    ACTIVITY_TYPES.find((t) => t.value === type) ||
    LEGACY_TYPES[type] || {
      value: type,
      label: type,
      color: '#6b7280',
      shape: 'card',
    }
  );
}

export const SCHEDULABLE_TYPES = new Set([
  'machining',
  'assembly',
  'inspection',
  'inward_inspection',
  'packing',
]);

/** Outsource uses the Outsourcing tab — not a work center */
export const OUTSOURCE_TYPES = new Set(['outsource']);

export const TERMINAL_DISPATCH_TYPES = new Set(['dispatch']);

/** Steps that carry lead days (every operation, including outsource). The first one has no deadline. */
export const LEAD_DAY_TYPES = new Set([...SCHEDULABLE_TYPES, ...OUTSOURCE_TYPES]);

/** Steps that carry a min / max stock range (P1 alert when outside it) */
export const STOCK_RANGE_TYPES = new Set(['machining']);

/** Only one card of these types per component flow */
export const SINGLE_PER_FLOW_TYPES = new Set(['raw_material']);
