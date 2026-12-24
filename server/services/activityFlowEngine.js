const { getDb } = require('../lib/db');
const {
  ACTIVITY_TYPES,
  SCHEDULABLE_TYPES,
  PATH_GATE_TYPES,
  STOCK_RANGE_TYPES,
  EDGE_KINDS,
  INSPECTION_KINDS,
  DEFAULT_LABELS,
  SINGLE_PER_FLOW_TYPES,
} = require('../config/activityFlowTypes');

const supabase = getDb();

function todayDateString() {
  return new Date().toISOString().slice(0, 10);
}

function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function loadNodes(versionId) {
  const { data, error } = await supabase
    .from('activity_flow_nodes')
    .select('*')
    .eq('flow_version_id', versionId)
    .order('sequence', { ascending: true })
    .order('created_at', { ascending: true });

  if (error) throw error;
  return data || [];
}

async function loadEdges(versionId) {
  const { data, error } = await supabase
    .from('activity_flow_edges')
    .select('*')
    .eq('flow_version_id', versionId)
    .order('created_at', { ascending: true });

  if (error) throw error;
  return data || [];
}

async function enrichGraph(nodes, edges) {
  const wcIds = [...new Set(nodes.map((n) => n.work_center_id).filter(Boolean))];
  const planIds = [...new Set(nodes.map((n) => n.inspection_plan_id).filter(Boolean))];
  const supplierIds = [...new Set(nodes.map((n) => n.supplier_id).filter(Boolean))];

  const [wcRes, planRes, supplierRes] = await Promise.all([
    wcIds.length
      ? supabase.from('work_centers').select('id, code, name').in('id', wcIds)
      : Promise.resolve({ data: [] }),
    planIds.length
      ? supabase.from('inspection_plans').select('id, plan_code, revision, status').in('id', planIds)
      : Promise.resolve({ data: [] }),
    supplierIds.length
      ? supabase.from('suppliers').select('id, name').in('id', supplierIds)
      : Promise.resolve({ data: [] }),
  ]);

  if (wcRes.error) throw wcRes.error;
  if (planRes.error) throw planRes.error;
  if (supplierRes.error) throw supplierRes.error;

  const wcMap = new Map((wcRes.data || []).map((r) => [r.id, r]));
  const planMap = new Map((planRes.data || []).map((r) => [r.id, r]));
  const supplierMap = new Map((supplierRes.data || []).map((r) => [r.id, r]));

  const enrichedNodes = nodes.map((n) => {
    const wc = n.work_center_id ? wcMap.get(n.work_center_id) : null;
    const plan = n.inspection_plan_id ? planMap.get(n.inspection_plan_id) : null;
    const supplier = n.supplier_id ? supplierMap.get(n.supplier_id) : null;
    return {
      ...n,
      setup_time_minutes: n.setup_time_minutes != null ? Number(n.setup_time_minutes) : null,
      run_time_per_unit_minutes:
        n.run_time_per_unit_minutes != null ? Number(n.run_time_per_unit_minutes) : null,
      queue_time_minutes: n.queue_time_minutes != null ? Number(n.queue_time_minutes) : null,
      lead_time_days: n.lead_time_days != null ? Number(n.lead_time_days) : null,
      min_ship_qty: n.min_ship_qty != null ? Number(n.min_ship_qty) : null,
      min_stock_qty: n.min_stock_qty != null ? Number(n.min_stock_qty) : null,
      max_stock_qty: n.max_stock_qty != null ? Number(n.max_stock_qty) : null,
      position_x: Number(n.position_x) || 0,
      position_y: Number(n.position_y) || 0,
      work_center_code: wc?.code || null,
      work_center_name: wc?.name || null,
      inspection_plan_code: plan?.plan_code || null,
      inspection_plan_revision: plan?.revision ?? null,
      supplier_name: supplier?.name || null,
    };
  });

  return { nodes: enrichedNodes, edges: edges || [] };
}

async function attachVersionPayload(version) {
  if (!version) return null;
  const [nodes, edges] = await Promise.all([
    loadNodes(version.id),
    loadEdges(version.id),
  ]);
  const graph = await enrichGraph(nodes, edges);
  return { ...version, ...graph };
}

async function getVersionRow(versionId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('id', versionId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getDraftVersionRow(masterRecordId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('master_record_id', masterRecordId)
    .eq('status', 'draft')
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getActiveVersionRow(masterRecordId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('master_record_id', masterRecordId)
    .eq('status', 'active')
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getDraftVersionForRecord(masterRecordId) {
  const row = await getDraftVersionRow(masterRecordId);
  return attachVersionPayload(row);
}

async function getActiveVersionForRecord(masterRecordId) {
  const row = await getActiveVersionRow(masterRecordId);
  return attachVersionPayload(row);
}

async function getLatestVersionForRecord(masterRecordId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('master_record_id', masterRecordId)
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return attachVersionPayload(data);
}

async function getVersionById(versionId, masterRecordId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('id', versionId)
    .eq('master_record_id', masterRecordId)
    .maybeSingle();

  if (error) throw error;
  return attachVersionPayload(data);
}

async function getVersionHistory(masterRecordId) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .select('*')
    .eq('master_record_id', masterRecordId)
    .order('revision', { ascending: false });

  if (error) throw error;
  return data || [];
}

async function createInitialDraft(masterRecordId, createdBy) {
  const { data, error } = await supabase
    .from('activity_flow_versions')
    .insert({
      master_record_id: masterRecordId,
      revision: 1,
      status: 'draft',
      created_by: createdBy || null,
    })
    .select()
    .single();

  if (error) throw error;
  return attachVersionPayload(data);
}

async function cloneVersionRevision(sourceVersion, createdBy) {
  const { data: newVersion, error: insertErr } = await supabase
    .from('activity_flow_versions')
    .insert({
      master_record_id: sourceVersion.master_record_id,
      revision: sourceVersion.revision + 1,
      status: 'draft',
      created_by: createdBy || sourceVersion.created_by || null,
    })
    .select()
    .single();

  if (insertErr) throw insertErr;

  const sourceNodes = sourceVersion.nodes || (await loadNodes(sourceVersion.id));
  const sourceEdges = sourceVersion.edges || (await loadEdges(sourceVersion.id));

  const idMap = new Map();

  if (sourceNodes.length) {
    for (const n of sourceNodes) {
      const { data: insertedNode, error: nodeErr } = await supabase
        .from('activity_flow_nodes')
        .insert({
          flow_version_id: newVersion.id,
          activity_type: n.activity_type,
          label: n.label,
          sequence: n.sequence,
          work_center_id: n.work_center_id,
          setup_time_minutes: n.setup_time_minutes,
          run_time_per_unit_minutes: n.run_time_per_unit_minutes,
          queue_time_minutes: n.queue_time_minutes,
          inspection_plan_id: n.inspection_plan_id,
          inspection_kind: n.inspection_kind,
          supplier_id: n.supplier_id,
          lead_time_days: n.lead_time_days,
          min_ship_qty: n.min_ship_qty,
          min_stock_qty: n.min_stock_qty,
          max_stock_qty: n.max_stock_qty,
          position_x: n.position_x,
          position_y: n.position_y,
          notes: n.notes,
          config: n.config || {},
        })
        .select('id')
        .single();

      if (nodeErr) throw nodeErr;
      idMap.set(n.id, insertedNode.id);
    }
  }

  if (sourceEdges.length) {
    const edgeRows = sourceEdges
      .map((e) => {
        const fromId = idMap.get(e.from_node_id);
        const toId = idMap.get(e.to_node_id);
        if (!fromId || !toId) return null;
        return {
          flow_version_id: newVersion.id,
          from_node_id: fromId,
          to_node_id: toId,
          label: e.label,
          edge_kind: e.edge_kind || 'default',
        };
      })
      .filter(Boolean);

    if (edgeRows.length) {
      const { error: edgeErr } = await supabase.from('activity_flow_edges').insert(edgeRows);
      if (edgeErr) throw edgeErr;
    }
  }

  return attachVersionPayload(newVersion);
}

async function ensureDraftVersion(masterRecordId, createdBy) {
  const existing = await getDraftVersionForRecord(masterRecordId);
  if (existing) return existing;

  const active = await getActiveVersionForRecord(masterRecordId);
  if (active) {
    return cloneVersionRevision(active, createdBy);
  }

  return createInitialDraft(masterRecordId, createdBy);
}

function assertDraftVersion(version) {
  if (!version) throw httpError('Activity flow version not found', 404);
  if (version.status !== 'draft') {
    throw httpError('Only draft activity flow versions can be edited', 400);
  }
}

function parseOptionalNumber(value, field, { min = 0, allowNull = true } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return allowNull ? null : undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) throw httpError(`${field} must be a number`);
  if (num < min) throw httpError(`${field} must be >= ${min}`);
  return num;
}

/** Lead days: whole days, 1 or more, or null when not set. */
function parseLeadDays(value, field = 'lead_time_days') {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) throw httpError(`${field} must be a whole number of days, 1 or more`);
  return num;
}

/** Stock range: whole pieces, 0 or more, or null when not set. */
function parseStockQty(value, field) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) throw httpError(`${field} must be a whole number of pieces, 0 or more`);
  return num;
}

function assertStockRange(min, max, prefix = '') {
  if (min != null && max != null && min > max) {
    throw httpError(`${prefix}Min stock (${min}) cannot be more than max stock (${max})`);
  }
}

function validateNodeFields(payload, { partial = false, existing = null } = {}) {
  const type = payload.activity_type ?? existing?.activity_type;
  const fields = {};

  if (payload.activity_type !== undefined) {
    if (!ACTIVITY_TYPES.includes(payload.activity_type)) {
      throw httpError(`Invalid activity_type. Allowed: ${ACTIVITY_TYPES.join(', ')}`);
    }
    fields.activity_type = payload.activity_type;
  } else if (!partial) {
    throw httpError('activity_type is required');
  }

  if (payload.label !== undefined) {
    const label = String(payload.label || '').trim();
    if (!label) throw httpError('label is required');
    fields.label = label;
  } else if (!partial) {
    fields.label = DEFAULT_LABELS[type] || type;
  }

  if (payload.sequence !== undefined) {
    const seq = parseInt(payload.sequence, 10);
    if (!Number.isFinite(seq) || seq < 1) throw httpError('sequence must be >= 1');
    fields.sequence = seq;
  }

  if (payload.work_center_id !== undefined) {
    const id = payload.work_center_id;
    if (id && !isValidUUID(id)) throw httpError('Invalid work_center_id');
    fields.work_center_id = id || null;
  }

  if (payload.setup_time_minutes !== undefined) {
    fields.setup_time_minutes = parseOptionalNumber(payload.setup_time_minutes, 'setup_time_minutes');
  }
  if (payload.run_time_per_unit_minutes !== undefined) {
    fields.run_time_per_unit_minutes = parseOptionalNumber(
      payload.run_time_per_unit_minutes,
      'run_time_per_unit_minutes'
    );
  }
  if (payload.queue_time_minutes !== undefined) {
    fields.queue_time_minutes = parseOptionalNumber(payload.queue_time_minutes, 'queue_time_minutes');
  }

  if (payload.inspection_plan_id !== undefined) {
    const id = payload.inspection_plan_id;
    if (id && !isValidUUID(id)) throw httpError('Invalid inspection_plan_id');
    fields.inspection_plan_id = id || null;
  }

  if (payload.inspection_kind !== undefined) {
    const kind = payload.inspection_kind || null;
    if (kind && !INSPECTION_KINDS.includes(kind)) {
      throw httpError('inspection_kind must be in_process or final');
    }
    fields.inspection_kind = kind;
  }

  if (payload.supplier_id !== undefined) {
    const id = payload.supplier_id;
    if (id && !isValidUUID(id)) throw httpError('Invalid supplier_id');
    fields.supplier_id = id || null;
  }

  if (payload.lead_time_days !== undefined) {
    fields.lead_time_days = parseLeadDays(payload.lead_time_days);
  }

  if (payload.min_ship_qty !== undefined) {
    fields.min_ship_qty = parseOptionalNumber(payload.min_ship_qty, 'min_ship_qty', {
      min: 0.0001,
    });
  }

  if (payload.min_stock_qty !== undefined) {
    fields.min_stock_qty = parseStockQty(payload.min_stock_qty, 'Min stock');
  }
  if (payload.max_stock_qty !== undefined) {
    fields.max_stock_qty = parseStockQty(payload.max_stock_qty, 'Max stock');
  }
  const touchesStock =
    payload.activity_type !== undefined ||
    payload.min_stock_qty !== undefined ||
    payload.max_stock_qty !== undefined;
  if (type && !STOCK_RANGE_TYPES.has(type) && touchesStock) {
    fields.min_stock_qty = null;
    fields.max_stock_qty = null;
  }
  assertStockRange(
    fields.min_stock_qty !== undefined ? fields.min_stock_qty : existing?.min_stock_qty ?? null,
    fields.max_stock_qty !== undefined ? fields.max_stock_qty : existing?.max_stock_qty ?? null
  );

  if (payload.position_x !== undefined) {
    fields.position_x = Number(payload.position_x) || 0;
  }
  if (payload.position_y !== undefined) {
    fields.position_y = Number(payload.position_y) || 0;
  }

  if (payload.notes !== undefined) {
    fields.notes = payload.notes == null || payload.notes === ''
      ? null
      : String(payload.notes).trim();
  }

  if (payload.config !== undefined) {
    fields.config = payload.config && typeof payload.config === 'object' ? payload.config : {};
  }

  const effectiveType = fields.activity_type || existing?.activity_type;
  const effectiveMinShip =
    fields.min_ship_qty !== undefined ? fields.min_ship_qty : existing?.min_ship_qty;

  // Outsource requires min_ship_qty; lead days are checked per path on activate
  if (effectiveType === 'outsource' && !partial) {
    if (effectiveMinShip == null || !(Number(effectiveMinShip) > 0)) {
      throw httpError('outsource requires min_ship_qty');
    }
  }

  if (partial && effectiveType === 'outsource') {
    if (fields.min_ship_qty !== undefined && (fields.min_ship_qty == null || !(Number(fields.min_ship_qty) > 0))) {
      throw httpError('outsource requires min_ship_qty');
    }
    if (
      fields.activity_type === 'outsource' &&
      (effectiveMinShip == null || !(Number(effectiveMinShip) > 0)) &&
      fields.min_ship_qty === undefined
    ) {
      throw httpError('outsource requires min_ship_qty');
    }
  }

  // Outsource never uses a work center — cleared on every save
  if (effectiveType === 'outsource') {
    fields.work_center_id = null;
    fields.setup_time_minutes = null;
    fields.run_time_per_unit_minutes = null;
    fields.queue_time_minutes = null;
  }

  return fields;
}

function wouldCreateDefaultCycle(edges, fromId, toId) {
  // Adding from -> to: if to can reach from via default edges, cycle
  const children = new Map();
  for (const e of edges) {
    if ((e.edge_kind || 'default') !== 'default') continue;
    const list = children.get(e.from_node_id) || [];
    list.push(e.to_node_id);
    children.set(e.from_node_id, list);
  }

  const visited = new Set();
  const stack = [toId];
  while (stack.length) {
    const current = stack.pop();
    if (current === fromId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of children.get(current) || []) stack.push(next);
  }
  return false;
}

async function nextSequence(versionId) {
  const { data, error } = await supabase
    .from('activity_flow_nodes')
    .select('sequence')
    .eq('flow_version_id', versionId)
    .order('sequence', { ascending: false })
    .limit(1);

  if (error) throw error;
  return (data?.[0]?.sequence || 0) + 1;
}

async function addNode(masterRecordId, payload, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  const fields = validateNodeFields(payload, { partial: false });
  if (
    SINGLE_PER_FLOW_TYPES.has(fields.activity_type) &&
    (version.nodes || []).some((n) => n.activity_type === fields.activity_type)
  ) {
    throw httpError(
      `Only one ${DEFAULT_LABELS[fields.activity_type] || fields.activity_type} card is allowed per component`
    );
  }
  if (fields.sequence == null) {
    fields.sequence = await nextSequence(version.id);
  }
  if (fields.position_x == null) fields.position_x = 280;
  if (fields.position_y == null) fields.position_y = 40 + (fields.sequence - 1) * 140;

  const { data: node, error } = await supabase
    .from('activity_flow_nodes')
    .insert({
      flow_version_id: version.id,
      ...fields,
    })
    .select('*')
    .single();

  if (error) throw error;
  return getVersionById(version.id, masterRecordId);
}

async function updateNode(masterRecordId, nodeId, payload, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  const existing = (version.nodes || []).find((n) => n.id === nodeId);
  if (!existing) throw httpError('Activity flow node not found', 404);

  const fields = validateNodeFields(payload, { partial: true, existing });
  if (!Object.keys(fields).length) throw httpError('No fields to update');

  const nextType = fields.activity_type || existing.activity_type;
  if (nextType === 'outsource') {
    const minShip =
      fields.min_ship_qty !== undefined ? fields.min_ship_qty : existing.min_ship_qty;
    if (minShip == null || !(Number(minShip) > 0)) {
      throw httpError('outsource requires min_ship_qty');
    }
  }

  const { error } = await supabase
    .from('activity_flow_nodes')
    .update(fields)
    .eq('id', nodeId)
    .eq('flow_version_id', version.id);

  if (error) throw error;
  return getVersionById(version.id, masterRecordId);
}

async function deleteNode(masterRecordId, nodeId, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  const existing = (version.nodes || []).find((n) => n.id === nodeId);
  if (!existing) throw httpError('Activity flow node not found', 404);

  // Edges cascade via FK ON DELETE CASCADE
  const { error } = await supabase
    .from('activity_flow_nodes')
    .delete()
    .eq('id', nodeId)
    .eq('flow_version_id', version.id);

  if (error) throw error;
  return getVersionById(version.id, masterRecordId);
}

async function addEdge(masterRecordId, payload, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  const fromId = payload.from_node_id;
  const toId = payload.to_node_id;
  if (!fromId || !toId) throw httpError('from_node_id and to_node_id are required');
  if (fromId === toId) throw httpError('Cannot connect a node to itself');

  const nodeIds = new Set((version.nodes || []).map((n) => n.id));
  if (!nodeIds.has(fromId) || !nodeIds.has(toId)) {
    throw httpError('Both nodes must belong to this activity flow');
  }

  const edgeKind = payload.edge_kind || 'default';
  if (!EDGE_KINDS.includes(edgeKind)) {
    throw httpError(`edge_kind must be one of: ${EDGE_KINDS.join(', ')}`);
  }

  const duplicate = (version.edges || []).some(
    (e) => e.from_node_id === fromId && e.to_node_id === toId
  );
  if (duplicate) throw httpError('This connection already exists');

  if (edgeKind === 'default' && wouldCreateDefaultCycle(version.edges || [], fromId, toId)) {
    throw httpError('This connection would create a cycle on default edges');
  }

  const { error } = await supabase.from('activity_flow_edges').insert({
    flow_version_id: version.id,
    from_node_id: fromId,
    to_node_id: toId,
    label: payload.label?.trim() || null,
    edge_kind: edgeKind,
  });

  if (error) {
    if (error.code === '23505') throw httpError('This connection already exists', 409);
    throw error;
  }

  return getVersionById(version.id, masterRecordId);
}

async function deleteEdge(masterRecordId, edgeId, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  const existing = (version.edges || []).find((e) => e.id === edgeId);
  if (!existing) throw httpError('Activity flow edge not found', 404);

  const { error } = await supabase
    .from('activity_flow_edges')
    .delete()
    .eq('id', edgeId)
    .eq('flow_version_id', version.id);

  if (error) throw error;
  return getVersionById(version.id, masterRecordId);
}

async function updateLayout(masterRecordId, layoutNodes, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  if (!Array.isArray(layoutNodes) || !layoutNodes.length) {
    throw httpError('nodes array is required');
  }

  const allowed = new Set((version.nodes || []).map((n) => n.id));

  for (const item of layoutNodes) {
    if (!item?.id || !allowed.has(item.id)) continue;
    const { error } = await supabase
      .from('activity_flow_nodes')
      .update({
        position_x: Number(item.x) || 0,
        position_y: Number(item.y) || 0,
      })
      .eq('id', item.id)
      .eq('flow_version_id', version.id);

    if (error) throw error;
  }

  return getVersionById(version.id, masterRecordId);
}

async function insertSkeleton(masterRecordId, createdBy) {
  const version = await ensureDraftVersion(masterRecordId, createdBy);
  assertDraftVersion(version);

  if ((version.nodes || []).length > 0) {
    throw httpError('Skeleton can only be inserted on an empty flow');
  }

  const skeleton = [
    { activity_type: 'machining', label: 'Operation', sequence: 1, x: 280, y: 0 },
    { activity_type: 'inspection', label: 'Inspection', sequence: 2, x: 280, y: 140, inspection_kind: 'in_process' },
    { activity_type: 'packing', label: 'Packing', sequence: 3, x: 280, y: 280 },
    { activity_type: 'dispatch', label: 'Dispatch', sequence: 4, x: 280, y: 420 },
  ];

  // Machining needs work_center — create without WC first as draft skeleton;
  // user must assign WC before activate. Soften validation for skeleton insert.
  const nodeRows = skeleton.map((s) => ({
    flow_version_id: version.id,
    activity_type: s.activity_type,
    label: s.label,
    sequence: s.sequence,
    position_x: s.x,
    position_y: s.y,
    inspection_kind: s.inspection_kind || null,
    work_center_id: null,
    lead_time_days: null,
  }));

  const { data: inserted, error } = await supabase
    .from('activity_flow_nodes')
    .insert(nodeRows)
    .select('id, sequence');

  if (error) throw error;

  const bySeq = new Map((inserted || []).map((n) => [n.sequence, n.id]));
  const edgeRows = [];
  for (let seq = 1; seq < skeleton.length; seq++) {
    const fromId = bySeq.get(seq);
    const toId = bySeq.get(seq + 1);
    if (!fromId || !toId) continue;
    edgeRows.push({
      flow_version_id: version.id,
      from_node_id: fromId,
      to_node_id: toId,
      edge_kind: 'default',
    });
  }

  const { error: edgeErr } = await supabase.from('activity_flow_edges').insert(edgeRows);
  if (edgeErr) throw edgeErr;

  return getVersionById(version.id, masterRecordId);
}

async function activateVersion(versionId, masterRecordId) {
  const version = await getVersionById(versionId, masterRecordId);
  if (!version) throw httpError('Activity flow version not found', 404);
  if (version.status !== 'draft') {
    throw httpError('Only draft versions can be activated', 400);
  }

  // Validate schedulable nodes have work centers; outsource has lead time + min ship qty (no WC)
  for (const node of version.nodes || []) {
    if (SCHEDULABLE_TYPES.has(node.activity_type) && !node.work_center_id) {
      throw httpError(
        `Cannot activate: "${node.label}" (${node.activity_type}) requires a work center`
      );
    }
    if (node.activity_type === 'outsource' && node.work_center_id) {
      throw httpError(
        `Cannot activate: "${node.label}" (outsource) must not have a work center — use Outsourcing tab`
      );
    }
    if (
      node.activity_type === 'outsource' &&
      (node.min_ship_qty == null || !(Number(node.min_ship_qty) > 0))
    ) {
      throw httpError(
        `Cannot activate: "${node.label}" (outsource) requires min_ship_qty (minimum components to send)`
      );
    }
  }

  const { computeActivateSequencePlan } = require('./activityFlowRoute');
  const plan = computeActivateSequencePlan(version.nodes || [], version.edges || []);

  if (plan.unreachableSchedulable.length) {
    const labels = plan.unreachableSchedulable.map((n) => n.label || n.activity_type).join(', ');
    throw httpError(
      `Cannot activate: schedulable node(s) not on primary path (default edges): ${labels}`
    );
  }
  if (!plan.dispatchOnPath.length) {
    throw httpError('Cannot activate: primary path must include a Dispatch node');
  }
  if (!plan.dispatchIsTerminal) {
    throw httpError(
      'Cannot activate: Dispatch must be the last traveler node on the primary path'
    );
  }

  const operations = plan.path.filter((n) => PATH_GATE_TYPES.has(n.activity_type));
  for (const node of operations.slice(1)) {
    if (!(Number(node.lead_time_days) >= 1)) {
      throw httpError(`Cannot activate: "${node.label}" requires lead days (1 or more)`);
    }
  }

  // Sync sequence from primary-path order so display matches routing
  for (const upd of plan.sequenceUpdates) {
    const { error: seqErr } = await supabase
      .from('activity_flow_nodes')
      .update({ sequence: upd.sequence })
      .eq('id', upd.id)
      .eq('flow_version_id', versionId);
    if (seqErr) throw seqErr;
  }

  const today = todayDateString();
  const active = await getActiveVersionRow(masterRecordId);
  if (active) {
    const { error: retireErr } = await supabase
      .from('activity_flow_versions')
      .update({ status: 'retired', valid_to: today })
      .eq('id', active.id);

    if (retireErr) throw retireErr;
  }

  const { data: activated, error } = await supabase
    .from('activity_flow_versions')
    .update({ status: 'active', valid_from: today, valid_to: null })
    .eq('id', versionId)
    .select('*')
    .single();

  if (error) throw error;
  return attachVersionPayload(activated);
}

/**
 * Build a linear flow from table rows (type, name, work center / supplier),
 * replace any open draft with it, and activate it.
 * Every operation after the first carries its own lead days.
 */
function parsePlanSteps(steps, { strict }) {
  if (!Array.isArray(steps)) steps = [];
  if (strict && !steps.length) throw httpError('Add at least one activity line');

  const rows = [];
  steps.forEach((s, i) => {
    const lineNo = i + 1;
    const type = String(s?.activity_type || '').trim();
    if (!ACTIVITY_TYPES.includes(type)) {
      if (strict) throw httpError(`Line ${lineNo}: choose an activity type`);
      return;
    }
    const label = String(s?.label || '').trim() || DEFAULT_LABELS[type] || type;
    let workCenterId = s?.work_center_id || null;
    let supplierId = s?.supplier_id || null;
    if (workCenterId && !isValidUUID(workCenterId)) {
      if (strict) throw httpError(`Line ${lineNo}: invalid work center`);
      workCenterId = null;
    }
    if (supplierId && !isValidUUID(supplierId)) {
      if (strict) throw httpError(`Line ${lineNo}: invalid supplier`);
      supplierId = null;
    }
    if (strict && SCHEDULABLE_TYPES.has(type) && !workCenterId) {
      throw httpError(`Line ${lineNo} (${label}): choose a work center`);
    }
    if (strict && type === 'outsource' && !supplierId) {
      throw httpError(`Line ${lineNo} (${label}): choose a supplier`);
    }
    let leadDays = null;
    if (PATH_GATE_TYPES.has(type)) {
      try {
        leadDays = parseLeadDays(s?.lead_time_days, `Line ${lineNo} (${label}): lead days`);
      } catch (err) {
        if (strict) throw err;
      }
    }
    let minStock = null;
    let maxStock = null;
    if (STOCK_RANGE_TYPES.has(type)) {
      try {
        const prefix = `Line ${lineNo} (${label}): `;
        minStock = parseStockQty(s?.min_stock_qty, `${prefix}min stock`) ?? null;
        maxStock = parseStockQty(s?.max_stock_qty, `${prefix}max stock`) ?? null;
        assertStockRange(minStock, maxStock, prefix);
      } catch (err) {
        if (strict) throw err;
        minStock = null;
        maxStock = null;
      }
    }
    rows.push({
      type,
      label,
      workCenterId,
      supplierId,
      leadDays: leadDays ?? null,
      minStock,
      maxStock,
      lineNo,
    });
  });

  const firstOp = rows.find((r) => PATH_GATE_TYPES.has(r.type));
  for (const r of rows) {
    if (r === firstOp) r.leadDays = null;
    else if (strict && PATH_GATE_TYPES.has(r.type) && r.leadDays == null) {
      throw httpError(`Line ${r.lineNo} (${r.label}): enter lead days (1 or more)`);
    }
  }

  for (const type of SINGLE_PER_FLOW_TYPES) {
    const matches = rows.filter((r) => r.type === type);
    if (matches.length > 1) {
      if (strict) {
        throw httpError(`Only one ${DEFAULT_LABELS[type] || type} card is allowed per component`);
      }
      const keep = matches[0];
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].type === type && rows[i] !== keep) rows.splice(i, 1);
      }
    }
  }

  if (strict && rows[rows.length - 1].type !== 'dispatch') {
    throw httpError('The last line must be Dispatch');
  }
  return rows;
}

/** Replace the draft's nodes with `rows` as a straight chain. Returns the draft row. */
async function writeDraftSteps(masterRecordId, rows, createdBy, { strict }) {
  const supplierIds = [...new Set(rows.map((r) => r.supplierId).filter(Boolean))];
  const supplierMap = new Map();
  if (supplierIds.length) {
    const { data, error } = await supabase
      .from('suppliers')
      .select('id, name')
      .in('id', supplierIds);
    if (error) throw error;
    for (const s of data || []) supplierMap.set(s.id, s);
  }
  if (strict) {
    for (const r of rows) {
      if (r.type === 'outsource' && !supplierMap.has(r.supplierId)) {
        throw httpError(`Line ${r.lineNo}: supplier not found`);
      }
    }
  }

  // Keep min ship qty already agreed for the same outsource supplier
  const previous = (await getDraftVersionForRecord(masterRecordId))
    || (await getActiveVersionForRecord(masterRecordId));
  const prevMinShip = new Map();
  for (const n of previous?.nodes || []) {
    if (n.activity_type === 'outsource' && n.supplier_id && Number(n.min_ship_qty) > 0) {
      prevMinShip.set(n.supplier_id, Number(n.min_ship_qty));
    }
  }

  let draft = await getDraftVersionRow(masterRecordId);
  if (draft) {
    const { error: edgeDelErr } = await supabase
      .from('activity_flow_edges')
      .delete()
      .eq('flow_version_id', draft.id);
    if (edgeDelErr) throw edgeDelErr;
    const { error: nodeDelErr } = await supabase
      .from('activity_flow_nodes')
      .delete()
      .eq('flow_version_id', draft.id);
    if (nodeDelErr) throw nodeDelErr;
  } else {
    const { data: latest, error: latestErr } = await supabase
      .from('activity_flow_versions')
      .select('revision')
      .eq('master_record_id', masterRecordId)
      .order('revision', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestErr) throw latestErr;
    const { data: created, error: createErr } = await supabase
      .from('activity_flow_versions')
      .insert({
        master_record_id: masterRecordId,
        revision: (latest?.revision || 0) + 1,
        status: 'draft',
        created_by: createdBy || null,
      })
      .select()
      .single();
    if (createErr) throw createErr;
    draft = created;
  }

  if (!rows.length) return draft;

  const nodeRows = rows.map((r, i) => {
    const supplier = r.supplierId ? supplierMap.get(r.supplierId) : null;
    return {
      flow_version_id: draft.id,
      activity_type: r.type,
      label: r.label,
      sequence: i + 1,
      work_center_id: SCHEDULABLE_TYPES.has(r.type) ? r.workCenterId : null,
      supplier_id: r.type === 'outsource' && supplier ? r.supplierId : null,
      lead_time_days: PATH_GATE_TYPES.has(r.type) ? r.leadDays : null,
      min_ship_qty: r.type === 'outsource' ? prevMinShip.get(r.supplierId) || 1 : null,
      min_stock_qty: STOCK_RANGE_TYPES.has(r.type) ? r.minStock : null,
      max_stock_qty: STOCK_RANGE_TYPES.has(r.type) ? r.maxStock : null,
      inspection_kind: r.type === 'inspection' ? 'in_process' : null,
      position_x: 0,
      position_y: i * 180,
    };
  });

  const { data: inserted, error: insertErr } = await supabase
    .from('activity_flow_nodes')
    .insert(nodeRows)
    .select('id, sequence');
  if (insertErr) throw insertErr;

  const bySeq = new Map((inserted || []).map((n) => [n.sequence, n.id]));
  const edgeRows = [];
  for (let seq = 1; seq < nodeRows.length; seq++) {
    edgeRows.push({
      flow_version_id: draft.id,
      from_node_id: bySeq.get(seq),
      to_node_id: bySeq.get(seq + 1),
      edge_kind: 'default',
    });
  }
  if (edgeRows.length) {
    const { error: edgeErr } = await supabase.from('activity_flow_edges').insert(edgeRows);
    if (edgeErr) throw edgeErr;
  }

  return draft;
}

/** Strict: validate, write the draft, then activate it. */
async function generateFromSteps(masterRecordId, steps, createdBy) {
  const rows = parsePlanSteps(steps, { strict: true });
  const draft = await writeDraftSteps(masterRecordId, rows, createdBy, { strict: true });
  return activateVersion(draft.id, masterRecordId);
}

/** Lenient autosave of the plan table; untyped lines are skipped. */
async function saveDraftSteps(masterRecordId, steps, createdBy) {
  const rows = parsePlanSteps(steps, { strict: false });
  const draft = await writeDraftSteps(masterRecordId, rows, createdBy, { strict: false });
  return getVersionById(draft.id, masterRecordId);
}

module.exports = {
  ACTIVITY_TYPES,
  DEFAULT_LABELS,
  generateFromSteps,
  saveDraftSteps,
  getDraftVersionForRecord,
  getActiveVersionForRecord,
  getLatestVersionForRecord,
  getVersionById,
  getVersionHistory,
  ensureDraftVersion,
  addNode,
  updateNode,
  deleteNode,
  addEdge,
  deleteEdge,
  updateLayout,
  insertSkeleton,
  activateVersion,
};
