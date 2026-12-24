const ACTIVITY_TYPES = [
  'raw_material',
  'machining',
  'inward_inspection',
  'inspection',
  'outsource',
  'assembly',
  'firewall',
  'packing',
  'dispatch',
  'note',
];

const SCHEDULABLE_TYPES = new Set([
  'machining',
  'assembly',
  'inspection',
  'inward_inspection',
  'packing',
]);

/** Outsource is a traveler stop (routing gate) but not a WC-board op */
const OUTSOURCE_TYPES = new Set(['outsource']);

/** Primary-path ops lots must complete before dispatch (WC ops + outsource) */
const PATH_GATE_TYPES = new Set([...SCHEDULABLE_TYPES, ...OUTSOURCE_TYPES]);

/** Nodes where lots pause on the traveler (not firewall/note skips) */
const TRAVELER_STOP_TYPES = PATH_GATE_TYPES;

/** Steps that carry a min / max stock range (P1 alert when outside it) */
const STOCK_RANGE_TYPES = new Set(['machining']);

/** Terminal gate — Ready for Dispatch queue (not shop-floor EQL assign unless node has WC) */
const TERMINAL_DISPATCH_TYPES = new Set(['dispatch']);
const EDGE_KINDS = ['default', 'optional', 'rework'];
const INSPECTION_KINDS = ['in_process', 'final'];

/** BOM card: raw materials consumed/backflushed for the component. One per flow. */
const SINGLE_PER_FLOW_TYPES = new Set(['raw_material']);

const DEFAULT_LABELS = {
  raw_material: 'Raw Materials',
  machining: 'Operation',
  inward_inspection: 'Inward Inspection',
  inspection: 'Inspection',
  outsource: 'Outsource',
  assembly: 'Assembly',
  firewall: 'Fire Wall',
  packing: 'Packing',
  dispatch: 'Dispatch',
  note: 'Note',
  // legacy (display only; no longer creatable)
  outsource_inward: 'Outsource Inward',
  material_issue: 'Material Issue',
  storage: 'Storage',
};

module.exports = {
  ACTIVITY_TYPES,
  SCHEDULABLE_TYPES,
  OUTSOURCE_TYPES,
  PATH_GATE_TYPES,
  TRAVELER_STOP_TYPES,
  STOCK_RANGE_TYPES,
  TERMINAL_DISPATCH_TYPES,
  EDGE_KINDS,
  INSPECTION_KINDS,
  DEFAULT_LABELS,
  SINGLE_PER_FLOW_TYPES,
};
