const { getDb } = require('../lib/db');
const { getCategoryConfig } = require('../config/girnCategoryConfig');

const supabase = getDb();

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function defaultUnit(category, storedUnit) {
  if (storedUnit) return storedUnit;
  const cfg = getCategoryConfig(category);
  return cfg.quantityType === 'kg' ? 'kg' : 'nos';
}

async function fetchLabelMap(recordIds = []) {
  if (!recordIds.length) return {};

  const { data, error } = await supabase
    .from('v_master_lookup')
    .select('record_id, label, master_slug')
    .in('record_id', recordIds);

  if (error) throw error;

  return Object.fromEntries(
    (data || []).map((row) => [row.record_id, { label: row.label, master_slug: row.master_slug }])
  );
}

async function fetchLastMovementMap(rows = []) {
  if (!rows.length) return {};

  const recordIds = [...new Set(rows.map((r) => r.master_record_id))];
  const { data, error } = await supabase
    .from('inventory_ledger')
    .select('item_category, master_record_id, lot_number, created_at')
    .in('master_record_id', recordIds)
    .order('created_at', { ascending: false });

  if (error) throw error;

  const map = {};
  for (const entry of data || []) {
    const key = `${entry.item_category}|${entry.master_record_id}|${entry.lot_number ?? ''}`;
    if (!map[key]) map[key] = entry.created_at;
  }
  return map;
}

function movementKey(row) {
  return `${row.item_category}|${row.master_record_id}|${row.lot_number ?? ''}`;
}

function enrichStockRow(row, labelMap, movementMap) {
  const lookup = labelMap[row.master_record_id] || {};
  const cfg = getCategoryConfig(row.item_category);
  return {
    id: row.id,
    item_category: row.item_category,
    category_label: cfg.label,
    master_record_id: row.master_record_id,
    master_slug: lookup.master_slug || null,
    item_label: lookup.label || row.master_record_id,
    lot_number: row.lot_number,
    current_stock: toNumber(row.current_stock),
    unit: defaultUnit(row.item_category, row.unit),
    last_movement_at: movementMap[movementKey(row)] || null,
  };
}

async function searchRecordIds(search) {
  const term = String(search || '').trim();
  if (!term) return null;

  const { data, error } = await supabase
    .from('v_master_lookup')
    .select('record_id')
    .ilike('label', `%${term}%`)
    .limit(500);

  if (error) throw error;
  return (data || []).map((r) => r.record_id);
}

async function listStock({
  category,
  search,
  masterRecordId,
  page = 1,
  limit = 50,
  sort = 'current_stock',
  order = 'desc',
}) {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const ascending = order === 'asc';

  let query = supabase.from('inventory_stock').select('*', { count: 'exact' });

  if (category) query = query.eq('item_category', category);
  if (masterRecordId) query = query.eq('master_record_id', masterRecordId);

  const searchIds = await searchRecordIds(search);
  if (searchIds !== null) {
    if (!searchIds.length) {
      return { rows: [], total: 0, page: safePage, limit: safeLimit };
    }
    query = query.in('master_record_id', searchIds);
  }

  if (sort === 'current_stock') {
    query = query.order('current_stock', { ascending });
  } else if (sort === 'category') {
    query = query.order('item_category', { ascending });
  } else {
    query = query.order('id', { ascending });
  }

  const needsLabelSort = sort === 'label';
  if (needsLabelSort) {
    const { data: allRows, error } = await query;
    if (error) throw error;

    const labelMap = await fetchLabelMap((allRows || []).map((r) => r.master_record_id));
    const movementMap = await fetchLastMovementMap(allRows || []);

    const enriched = (allRows || [])
      .map((row) => enrichStockRow(row, labelMap, movementMap))
      .sort((a, b) => {
        const l = String(a.item_label).toLowerCase();
        const r = String(b.item_label).toLowerCase();
        if (l === r) return 0;
        return ascending ? (l < r ? -1 : 1) : (l > r ? -1 : 1);
      });

    const total = enriched.length;
    const offset = (safePage - 1) * safeLimit;
    return {
      rows: enriched.slice(offset, offset + safeLimit),
      total,
      page: safePage,
      limit: safeLimit,
    };
  }

  const offset = (safePage - 1) * safeLimit;
  const { data, error, count } = await query.range(offset, offset + safeLimit - 1);
  if (error) throw error;

  const labelMap = await fetchLabelMap((data || []).map((r) => r.master_record_id));
  const movementMap = await fetchLastMovementMap(data || []);

  return {
    rows: (data || []).map((row) => enrichStockRow(row, labelMap, movementMap)),
    total: count || 0,
    page: safePage,
    limit: safeLimit,
  };
}

async function getStockSummary() {
  const { data, error } = await supabase
    .from('inventory_stock')
    .select('item_category, current_stock');

  if (error) throw error;

  const byCategory = {};
  for (const row of data || []) {
    const cat = row.item_category || 'unknown';
    if (!byCategory[cat]) {
      byCategory[cat] = { category: cat, total_rows: 0, total_qty: 0 };
    }
    byCategory[cat].total_rows += 1;
    byCategory[cat].total_qty += toNumber(row.current_stock);
  }

  return Object.values(byCategory).map((entry) => ({
    ...entry,
    category_label: getCategoryConfig(entry.category).label,
  }));
}

async function getStockById(stockId) {
  const { data: row, error } = await supabase
    .from('inventory_stock')
    .select('*')
    .eq('id', stockId)
    .maybeSingle();

  if (error) throw error;
  if (!row) return null;

  const labelMap = await fetchLabelMap([row.master_record_id]);
  const movementMap = await fetchLastMovementMap([row]);
  const stock = enrichStockRow(row, labelMap, movementMap);
  const ledger = await getLedger({
    itemCategory: row.item_category,
    masterRecordId: row.master_record_id,
    lotNumber: row.lot_number,
  });

  return { stock, ledger };
}

async function getLedger({ itemCategory, masterRecordId, lotNumber }) {
  let query = supabase
    .from('inventory_ledger')
    .select('*')
    .eq('item_category', itemCategory)
    .eq('master_record_id', masterRecordId)
    .order('created_at', { ascending: false });

  if (lotNumber) {
    query = query.eq('lot_number', lotNumber);
  } else {
    query = query.is('lot_number', null);
  }

  const { data: entries, error } = await query;
  if (error) throw error;

  const girnIds = [...new Set(
    (entries || [])
      .filter((e) => e.reason === 'girn' && e.reference_id)
      .map((e) => e.reference_id)
  )];
  const cardIds = [...new Set(
    (entries || [])
      .filter((e) => e.reason === 'backflush' && e.reference_id)
      .map((e) => e.reference_id)
  )];

  let girnMap = {};
  if (girnIds.length) {
    const { data: girns, error: girnError } = await supabase
      .from('girns')
      .select('id, girn_number')
      .in('id', girnIds);

    if (girnError) throw girnError;
    girnMap = Object.fromEntries((girns || []).map((g) => [g.id, g.girn_number]));
  }

  let cardMap = {};
  if (cardIds.length) {
    const { data: cards, error: cardError } = await supabase
      .from('production_cards')
      .select('id, card_number')
      .in('id', cardIds);
    if (cardError) throw cardError;
    cardMap = Object.fromEntries((cards || []).map((c) => [c.id, c.card_number]));
  }

  // Kiosk / manual entry lots backflush against the lot itself rather than a production card.
  let lotMap = {};
  const lotIds = cardIds.filter((id) => !cardMap[id]);
  if (lotIds.length) {
    const { data: lots, error: lotError } = await supabase
      .from('production_lots')
      .select('id, lot_number')
      .in('id', lotIds);
    if (lotError) throw lotError;
    lotMap = Object.fromEntries((lots || []).map((l) => [l.id, l.lot_number]));
  }

  const chronological = [...(entries || [])].reverse();
  let running = 0;
  const withBalance = chronological.map((entry) => {
    running += toNumber(entry.change_qty);
    return {
      ...entry,
      change_qty: toNumber(entry.change_qty),
      balance_after: Math.round(running * 10000) / 10000,
      girn_number: entry.reason === 'girn' && entry.reference_id
        ? girnMap[entry.reference_id] || null
        : null,
      production_card_number:
        entry.reason === 'backflush' && entry.reference_id
          ? cardMap[entry.reference_id] || null
          : null,
      production_lot_number:
        entry.reason === 'backflush' && entry.reference_id
          ? lotMap[entry.reference_id] || null
          : null,
    };
  });

  return withBalance.reverse();
}

// ─── Component pipeline (stock at each activity-flow step) ───────────────────

const ACTIVE_LOT_STATUSES = ['in_process', 'staged', 'at_supplier', 'received', 'quarantine'];
const IN_CHUNK = 200;

function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(str || ''));
}

function roundQty(n) {
  return Math.round(toNumber(n) * 10000) / 10000;
}

async function selectIn(table, columns, column, values, applyFilters = (q) => q) {
  const unique = [...new Set(values.filter(Boolean))];
  const rows = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const { data, error } = await applyFilters(
      supabase.from(table).select(columns).in(column, unique.slice(i, i + IN_CHUNK))
    );
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

function nodeMatchKey(node) {
  return `${node.activity_type}|${String(node.label || '').trim().toLowerCase()}`;
}

async function loadRawMaterialSummary(masterRecordId, cardIds) {
  const { loadBomEdges, enrichEdges } = require('./bomEngine');

  const { data: bomVersion, error: bomErr } = await supabase
    .from('bom_versions')
    .select('id')
    .eq('master_record_id', masterRecordId)
    .eq('status', 'active')
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (bomErr) throw bomErr;

  let items = [];
  if (bomVersion) {
    const edges = await enrichEdges(await loadBomEdges(bomVersion.id));
    const rmEdges = edges.filter(
      (e) => e.child_slug === 'raw-material' && e.parent_element_id === masterRecordId
    );
    const rmIds = rmEdges.map((e) => e.child_element_id);
    const stockRows = await selectIn(
      'inventory_stock',
      'master_record_id, current_stock, unit',
      'master_record_id',
      rmIds,
      (q) => q.eq('item_category', 'raw_material')
    );
    items = rmEdges.map((edge) => {
      const rows = stockRows.filter((r) => r.master_record_id === edge.child_element_id);
      return {
        master_record_id: edge.child_element_id,
        label: edge.child_label,
        per_piece: toNumber(edge.quantity),
        on_hand: roundQty(rows.reduce((s, r) => s + toNumber(r.current_stock), 0)),
        unit: rows.find((r) => r.unit)?.unit || edge.uom || 'kg',
      };
    });
  }

  const issuedRows = await selectIn(
    'inventory_ledger',
    'change_qty',
    'reference_id',
    cardIds,
    (q) => q.eq('item_category', 'raw_material').eq('reason', 'backflush')
  );
  const issuedQty = roundQty(issuedRows.reduce((s, r) => s - toNumber(r.change_qty), 0));

  const units = [...new Set(items.map((i) => i.unit))];
  return {
    has_bom: !!bomVersion,
    qty: items.length ? roundQty(items.reduce((s, i) => s + i.on_hand, 0)) : null,
    unit: units.length === 1 ? units[0] : null,
    issued_qty: issuedQty,
    items,
  };
}

/**
 * Quantity held at each primary-path step of a component's active activity flow.
 * A lot's quantity sits on the last operation where a worker logged it, and moves only when
 * quantity is logged at the next operation (a partly logged op card moves just the logged part).
 * Finished goods = component inventory (Ready for Dispatch lots + GIRN receipts).
 */
async function getComponentPipeline(masterRecordId) {
  if (!isValidUUID(masterRecordId)) {
    const err = new Error('Invalid component id');
    err.status = 400;
    throw err;
  }

  const { walkPrimaryPath, loadFlowGraph } = require('./activityFlowRoute');
  const { TRAVELER_STOP_TYPES } = require('../config/activityFlowTypes');

  const { data: flowVersion, error: flowErr } = await supabase
    .from('activity_flow_versions')
    .select('id, revision')
    .eq('master_record_id', masterRecordId)
    .eq('status', 'active')
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (flowErr) throw flowErr;

  let steps = [];
  if (flowVersion) {
    const { nodes, edges } = await loadFlowGraph(flowVersion.id);
    steps = walkPrimaryPath(nodes, edges)
      .filter((n) => TRAVELER_STOP_TYPES.has(n.activity_type))
      .map((n, i) => ({
        key: n.id,
        node_id: n.id,
        label: n.label,
        activity_type: n.activity_type,
        step: i + 1,
        qty: 0,
        lots: new Set(),
      }));
  }

  const stepByNodeId = new Map(steps.map((s) => [s.node_id, s]));
  const stepByMatchKey = new Map(steps.map((s) => [nodeMatchKey(s), s]));

  const [{ data: cards, error: cardErr }, { data: lots, error: lotErr }, { data: fgRows, error: fgErr }] =
    await Promise.all([
      supabase.from('production_cards').select('id').eq('master_record_id', masterRecordId),
      supabase
        .from('production_lots')
        .select('id, quantity, status, activity_flow_node_id, current_activity_flow_node_id')
        .eq('master_record_id', masterRecordId)
        .in('status', ACTIVE_LOT_STATUSES),
      supabase
        .from('inventory_stock')
        .select('current_stock')
        .eq('item_category', 'component')
        .eq('master_record_id', masterRecordId),
    ]);
  if (cardErr) throw cardErr;
  if (lotErr) throw lotErr;
  if (fgErr) throw fgErr;

  const activeLots = lots || [];
  const lotIds = activeLots.map((l) => l.id);
  const [completions, opCards] = await Promise.all([
    selectIn(
      'production_lot_op_completions',
      'production_lot_id, activity_flow_node_id, completed_at',
      'production_lot_id',
      lotIds
    ),
    selectIn(
      'production_op_cards',
      'production_lot_id, activity_flow_node_id, good_qty, scrap_qty, status',
      'production_lot_id',
      lotIds,
      (q) => q.eq('status', 'RUNNING')
    ),
  ]);

  const lastLoggedNode = new Map();
  const lastLoggedAt = new Map();
  for (const c of completions) {
    if (!c.activity_flow_node_id) continue;
    const at = new Date(c.completed_at || 0).getTime();
    if (!lastLoggedAt.has(c.production_lot_id) || at >= lastLoggedAt.get(c.production_lot_id)) {
      lastLoggedAt.set(c.production_lot_id, at);
      lastLoggedNode.set(c.production_lot_id, c.activity_flow_node_id);
    }
  }

  const foreignNodeIds = [
    ...activeLots.map((l) => l.current_activity_flow_node_id),
    ...lastLoggedNode.values(),
  ].filter((id) => id && !stepByNodeId.has(id));
  const foreignNodes = await selectIn('activity_flow_nodes', 'id, label, activity_type', 'id', foreignNodeIds);
  const foreignById = new Map(foreignNodes.map((n) => [n.id, n]));

  let offRoute = null;
  function stepFor(nodeId) {
    let step = stepByNodeId.get(nodeId);
    if (!step && foreignById.has(nodeId)) step = stepByMatchKey.get(nodeMatchKey(foreignById.get(nodeId)));
    if (step) return step;
    if (!offRoute) {
      offRoute = { key: 'off-route', node_id: null, label: 'Other steps', activity_type: null, step: null, qty: 0, lots: new Set() };
    }
    return offRoute;
  }

  function add(nodeId, qty, lotId) {
    if (!(qty > 0)) return;
    const step = stepFor(nodeId);
    step.qty += qty;
    step.lots.add(lotId);
  }

  for (const lot of activeLots) {
    const qty = toNumber(lot.quantity);
    const loggedNode =
      lastLoggedNode.get(lot.id) || lot.activity_flow_node_id || lot.current_activity_flow_node_id;
    const partial = opCards.find(
      (o) => o.production_lot_id === lot.id && o.activity_flow_node_id === lot.current_activity_flow_node_id
    );
    const partialGood = partial ? Math.min(qty, toNumber(partial.good_qty)) : 0;
    const partialScrap = partial ? toNumber(partial.scrap_qty) : 0;

    add(lot.current_activity_flow_node_id, partialGood, lot.id);
    add(loggedNode, Math.max(0, qty - partialGood - partialScrap), lot.id);
  }

  const { getStepDeadlines, formatLateBy } = require('./operationDeadlineEngine');
  const lateByNode = await getStepDeadlines(masterRecordId);
  const overdueByStep = new Map();
  for (const [nodeId, late] of lateByNode) {
    const step = stepFor(nodeId);
    const prev = overdueByStep.get(step) || { qty: 0, lots: 0, max_late_ms: 0 };
    overdueByStep.set(step, {
      qty: roundQty(prev.qty + late.qty),
      lots: prev.lots + late.lots,
      max_late_ms: Math.max(prev.max_late_ms, late.max_late_ms),
    });
  }

  const outSteps = (offRoute ? [...steps, offRoute] : steps).map((s) => {
    const late = overdueByStep.get(s);
    return {
      ...s,
      qty: roundQty(s.qty),
      lots: s.lots.size,
      overdue: late
        ? {
            qty: late.qty,
            lots: late.lots,
            max_late_hours: Math.floor(late.max_late_ms / 3600000),
            late_label: formatLateBy(late.max_late_ms),
          }
        : null,
    };
  });

  const { data: allComponentLots, error: allLotsErr } = await supabase
    .from('production_lots')
    .select('id')
    .eq('master_record_id', masterRecordId);
  if (allLotsErr) throw allLotsErr;

  const rawMaterial = await loadRawMaterialSummary(
    masterRecordId,
    [...(cards || []).map((c) => c.id), ...(allComponentLots || []).map((l) => l.id)]
  );

  const finishedQty = roundQty((fgRows || []).reduce((s, r) => s + toNumber(r.current_stock), 0));
  const finishedLots = (fgRows || []).filter((r) => toNumber(r.current_stock) > 0).length;

  return {
    flow_version_id: flowVersion?.id || null,
    flow_revision: flowVersion?.revision ?? null,
    raw_material: rawMaterial,
    steps: outSteps,
    in_process_qty: roundQty(outSteps.reduce((s, c) => s + c.qty, 0)),
    finished: { qty: finishedQty, lots: finishedLots, unit: 'nos' },
  };
}

module.exports = {
  listStock,
  getStockSummary,
  getStockById,
  getLedger,
  getComponentPipeline,
};
