const { getDb } = require('../lib/db');
const {
  TERMINAL_DISPATCH_TYPES,
  SCHEDULABLE_TYPES,
  PATH_GATE_TYPES,
} = require('../config/activityFlowTypes');
const { generateProductionLotNumber } = require('./componentLotEngine');
const { todayDateString } = require('./blanketPosEngine');
const {
  loadFlowGraph,
  resolveNextTravelerNode,
  priorSchedulableOnPath,
  walkPrimaryPath,
} = require('./activityFlowRoute');

const supabase = getDb();

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Completions for a lot: lot ledger + Op1 card ledger for the parent schedule card.
 * Also inherit merge-source lot/card completions so a merged traveler cannot skip
 * ops that were only recorded on contributing lots.
 */
async function completedNodeIdsForLot(lot) {
  const done = new Set();
  if (!lot?.id) return done;

  const { data: lotComps, error: lcErr } = await supabase
    .from('production_lot_op_completions')
    .select('activity_flow_node_id')
    .eq('production_lot_id', lot.id);
  if (lcErr) throw lcErr;
  for (const c of lotComps || []) {
    if (c.activity_flow_node_id) done.add(c.activity_flow_node_id);
  }

  const cardIds = new Set();
  if (lot.production_card_id) cardIds.add(lot.production_card_id);
  // Create-site node (Op1) counts as done once lot was minted from it
  if (lot.activity_flow_node_id) done.add(lot.activity_flow_node_id);

  const { data: merges, error: mErr } = await supabase
    .from('production_lot_merges')
    .select('source_lot_id')
    .eq('result_lot_id', lot.id);
  if (mErr) throw mErr;

  if (merges?.length) {
    const sourceIds = merges.map((m) => m.source_lot_id).filter(Boolean);
    if (sourceIds.length) {
      const [{ data: srcComps, error: scErr }, { data: srcLots, error: slErr }] = await Promise.all([
        supabase
          .from('production_lot_op_completions')
          .select('activity_flow_node_id')
          .in('production_lot_id', sourceIds),
        supabase
          .from('production_lots')
          .select('id, production_card_id, activity_flow_node_id')
          .in('id', sourceIds),
      ]);
      if (scErr) throw scErr;
      if (slErr) throw slErr;
      for (const c of srcComps || []) {
        if (c.activity_flow_node_id) done.add(c.activity_flow_node_id);
      }
      for (const src of srcLots || []) {
        if (src.production_card_id) cardIds.add(src.production_card_id);
        if (src.activity_flow_node_id) done.add(src.activity_flow_node_id);
      }
    }
  }

  if (cardIds.size) {
    const { data: cardComps, error: ccErr } = await supabase
      .from('production_card_op_completions')
      .select('activity_flow_node_id')
      .in('production_card_id', [...cardIds]);
    if (ccErr) throw ccErr;
    for (const c of cardComps || []) {
      if (c.activity_flow_node_id) done.add(c.activity_flow_node_id);
    }
  }

  return done;
}

/**
 * If intending to place on dispatch, ensure every prior schedulable on the
 * primary path is complete. Otherwise redirect to the first incomplete node.
 * Fail closed when AF version cannot be resolved — never skip the prior check.
 */
async function gateDispatchOrRedirect(lot, intendedNode, activityFlowVersionId) {
  if (!intendedNode || !TERMINAL_DISPATCH_TYPES.has(intendedNode.activity_type)) {
    return intendedNode;
  }
  if (!activityFlowVersionId) {
    throw httpError(
      'Cannot move lot to dispatch — activity flow version unresolved; complete routing first',
      409
    );
  }

  const { nodes, edges } = await loadFlowGraph(activityFlowVersionId);
  const priors = priorSchedulableOnPath(nodes, edges, intendedNode.id);
  const done = await completedNodeIdsForLot(lot);
  const missing = priors.find((n) => !done.has(n.id));
  if (missing) return missing;
  return intendedNode;
}

/** Kiosk-minted lots have no card or campaign; their flow version comes from the create-site node. */
async function flowVersionIdFromLotNode(lot) {
  const nodeId = lot?.activity_flow_node_id || lot?.current_activity_flow_node_id;
  if (!nodeId) return null;
  const { data, error } = await supabase
    .from('activity_flow_nodes')
    .select('flow_version_id')
    .eq('id', nodeId)
    .maybeSingle();
  if (error) throw error;
  return data?.flow_version_id || null;
}

async function getAfVersionIdForLot(lot) {
  if (lot?.campaign_id) {
    const { data: camp, error: campErr } = await supabase
      .from('production_campaigns')
      .select('activity_flow_version_id')
      .eq('id', lot.campaign_id)
      .maybeSingle();
    if (campErr) throw campErr;
    if (camp?.activity_flow_version_id) return camp.activity_flow_version_id;
  }
  if (!lot?.production_card_id) return flowVersionIdFromLotNode(lot);
  const { data: card, error } = await supabase
    .from('production_cards')
    .select('id, delivery_schedule_id, activity_flow_version_id, campaign_id')
    .eq('id', lot.production_card_id)
    .maybeSingle();
  if (error) throw error;
  if (card?.activity_flow_version_id) return card.activity_flow_version_id;
  if (card?.campaign_id && !lot.campaign_id) {
    const { data: camp, error: campErr } = await supabase
      .from('production_campaigns')
      .select('activity_flow_version_id')
      .eq('id', card.campaign_id)
      .maybeSingle();
    if (campErr) throw campErr;
    if (camp?.activity_flow_version_id) return camp.activity_flow_version_id;
  }
  if (!card?.delivery_schedule_id) return null;
  const { data: schedule, error: sErr } = await supabase
    .from('delivery_schedules')
    .select('activity_flow_version_id')
    .eq('id', card.delivery_schedule_id)
    .maybeSingle();
  if (sErr) throw sErr;
  return schedule?.activity_flow_version_id || null;
}

async function recordLotOpCompletion(lot, snapshot = {}) {
  const goodQty =
    snapshot.good_qty != null ? toNumber(snapshot.good_qty) : toNumber(lot.quantity);
  const scrapQty =
    snapshot.scrap_qty != null ? toNumber(snapshot.scrap_qty) : toNumber(lot.scrap_qty);
  const employeeId = snapshot.employee_id || lot.assigned_employee_id || null;
  const nodeId =
    snapshot.activity_flow_node_id ||
    snapshot.node_id ||
    lot.current_activity_flow_node_id ||
    lot.activity_flow_node_id ||
    null;
  const workCenterId = snapshot.work_center_id || lot.work_center_id || null;

  const { data, error } = await supabase
    .from('production_lot_op_completions')
    .insert({
      production_lot_id: lot.id,
      activity_flow_node_id: nodeId,
      work_center_id: workCenterId,
      employee_id: employeeId,
      good_qty: goodQty,
      scrap_qty: scrapQty,
      completed_at: snapshot.completed_at || new Date().toISOString(),
    })
    .select('*')
    .single();
  if (error) throw error;
  return data;
}

async function getActivityTypeForNode(nodeId) {
  if (!nodeId) return null;
  const { data, error } = await supabase
    .from('activity_flow_nodes')
    .select('id, activity_type')
    .eq('id', nodeId)
    .maybeSingle();
  if (error) throw error;
  return data?.activity_type || null;
}

/**
 * Ready for Dispatch is valid only when standing on an AF dispatch node
 * with all prior primary-path schedulable ops complete.
 * Mid-route false RFD → heal back to in_process (and redirect pointer if needed).
 */
async function healFalseReadyForDispatch(lot) {
  if (!lot || lot.status !== 'ready_for_dispatch') return lot;

  const currentType = await getActivityTypeForNode(lot.current_activity_flow_node_id);
  if (currentType && TERMINAL_DISPATCH_TYPES.has(currentType)) {
    const afVersionId = await getAfVersionIdForLot(lot);
    if (!afVersionId) {
      // Cannot verify priors — demote out of Ready for Dispatch
      const { data: demoted, error } = await supabase
        .from('production_lots')
        .update({
          status: 'in_process',
          assignment_status: lot.assigned_employee_id ? 'assigned' : 'unassigned',
        })
        .eq('id', lot.id)
        .eq('status', 'ready_for_dispatch')
        .select('*')
        .single();
      if (error) throw error;
      return demoted || lot;
    }
    const { nodes, edges } = await loadFlowGraph(afVersionId);
    const dispatchNode = (nodes || []).find((n) => n.id === lot.current_activity_flow_node_id);
    const priors = priorSchedulableOnPath(nodes, edges, dispatchNode?.id);
    const done = await completedNodeIdsForLot(lot);
    const missing = priors.find((n) => !done.has(n.id));
    if (missing) {
      // Redirect onto first incomplete op instead of RFD
      const workDate = null;
      const placed = await assignLotToNode(lot.id, missing, workDate, { afVersionId, skipGate: true });
      return placed.lot;
    }
    return lot; // legitimate RFD at dispatch
  }

  const { data: healed, error } = await supabase
    .from('production_lots')
    .update({
      status: 'in_process',
      assignment_status: lot.assigned_employee_id ? 'assigned' : 'unassigned',
    })
    .eq('id', lot.id)
    .eq('status', 'ready_for_dispatch')
    .select('*')
    .single();
  if (error) throw error;
  return healed || lot;
}

async function assignLotToNode(lotId, node, workDate, opts = {}) {
  const { pickAssignee } = require('./productionAssignEngine');
  const { receiveFinishedComponent } = require('./inventoryProductionEngine');
  const parkAtNext = opts.parkAtNext === true;

  // No further traveler node — do NOT auto RFD (only AF dispatch node is the gate)
  if (!node) {
    const { data: existing, error } = await supabase
      .from('production_lots')
      .select('*')
      .eq('id', lotId)
      .maybeSingle();
    if (error) throw error;
    if (!existing) throw httpError('Production lot not found', 404);

    let lot = existing;
    if (lot.status === 'ready_for_dispatch') {
      const { data: fixed, error: fErr } = await supabase
        .from('production_lots')
        .update({
          status: 'in_process',
          assignment_status: lot.assigned_employee_id ? 'assigned' : 'unassigned',
        })
        .eq('id', lotId)
        .select('*')
        .single();
      if (fErr) throw fErr;
      lot = fixed;
    }

    return {
      lot,
      assignee: null,
      node: null,
      ready_for_dispatch: false,
      reason: 'No further AF node including dispatch',
    };
  }

  // Fail-closed: never RFD if prior schedulable ops on primary path are incomplete
  if (!opts.skipGate && TERMINAL_DISPATCH_TYPES.has(node.activity_type)) {
    const { data: existingLot, error: exErr } = await supabase
      .from('production_lots')
      .select('*')
      .eq('id', lotId)
      .maybeSingle();
    if (exErr) throw exErr;
    const afVersionId = opts.afVersionId || (await getAfVersionIdForLot(existingLot));
    const gated = await gateDispatchOrRedirect(existingLot, node, afVersionId);
    if (gated && gated.id !== node.id) {
      return assignLotToNode(lotId, gated, workDate, { ...opts, skipGate: true });
    }
  }

  // Only an AF dispatch node is the Ready for Dispatch gate
  if (TERMINAL_DISPATCH_TYPES.has(node.activity_type)) {
    const { data, error } = await supabase
      .from('production_lots')
      .update({
        current_activity_flow_node_id: node.id,
        work_center_id: node.work_center_id || null,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        status: 'ready_for_dispatch',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (error) throw error;
    try {
      await receiveFinishedComponent(data);
    } catch (invErr) {
      console.error('FG inventory receive on RFD:', invErr.message);
    }
    return { lot: data, assignee: null, node, ready_for_dispatch: true };
  }

  // Outsource: no work center — lot waits on Outsourcing tab (stage / send / receive)
  if (node.activity_type === 'outsource') {
    const { data, error } = await supabase
      .from('production_lots')
      .update({
        current_activity_flow_node_id: node.id,
        work_center_id: null,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        status: 'in_process',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (error) throw error;
    return {
      lot: data,
      assignee: null,
      node,
      ready_for_dispatch: false,
      reason: 'Outsource — use Outsourcing tab',
    };
  }

  // Mid-route shop node without WC: stay in process unassigned (do NOT jump to RFD)
  if (!node.work_center_id) {
    const { data, error } = await supabase
      .from('production_lots')
      .update({
        current_activity_flow_node_id: node.id,
        work_center_id: null,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        status: 'in_process',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (error) throw error;
    return {
      lot: data,
      assignee: null,
      node,
      ready_for_dispatch: false,
      reason: 'Activity-flow node has no work center',
    };
  }

  // Park at next schedulable node — no auto-start
  if (parkAtNext && node.work_center_id && SCHEDULABLE_TYPES.has(node.activity_type)) {
    const { data, error } = await supabase
      .from('production_lots')
      .update({
        current_activity_flow_node_id: node.id,
        work_center_id: node.work_center_id,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        status: 'staged',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (error) throw error;
    return {
      lot: data,
      assignee: null,
      node,
      ready_for_dispatch: false,
      parked: true,
    };
  }

  const assignee = await pickAssignee(node.work_center_id, workDate || todayDateString());
  if (!assignee) {
    const { data, error } = await supabase
      .from('production_lots')
      .update({
        current_activity_flow_node_id: node.id,
        work_center_id: node.work_center_id,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        status: 'in_process',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (error) throw error;
    return {
      lot: data,
      assignee: null,
      node,
      ready_for_dispatch: false,
      reason: 'No present operator at this work center',
    };
  }

  const { data, error } = await supabase
    .from('production_lots')
    .update({
      current_activity_flow_node_id: node.id,
      work_center_id: node.work_center_id,
      assigned_employee_id: assignee.id,
      assignment_status: 'assigned',
      status: 'in_process',
    })
    .eq('id', lotId)
    .select('*')
    .single();
  if (error) throw error;
  return { lot: data, assignee, node, ready_for_dispatch: false };
}

async function mintLotFromScheduleCard(card, { quantity, scrapQty = 0, sourceNodeId, actorEmployeeId } = {}) {
  const qty = toNumber(quantity);
  if (!(qty > 0)) throw httpError('Lot quantity must be > 0');
  if (!card?.activity_flow_version_id) throw httpError('Schedule has no frozen activity flow');

  const sourceNode = sourceNodeId || card.current_activity_flow_node_id || null;
  const next = await resolveNextTravelerNode(card.activity_flow_version_id, sourceNode);

  const lotNumber = await generateProductionLotNumber();
  const { data: lot, error } = await supabase
    .from('production_lots')
    .insert({
      lot_number: lotNumber,
      master_record_id: card.master_record_id,
      production_card_id: card.id,
      campaign_id: card.campaign_id || null,
      activity_flow_node_id: sourceNode,
      current_activity_flow_node_id: sourceNode,
      quantity: qty,
      scrap_qty: toNumber(scrapQty),
      status: 'in_process',
      assignment_status: 'unassigned',
      work_center_id: null,
      assigned_employee_id: null,
    })
    .select('*')
    .single();
  if (error) throw error;

  if (sourceNode) {
    await recordLotOpCompletion(lot, {
      activity_flow_node_id: sourceNode,
      employee_id: actorEmployeeId || card.assigned_employee_id || null,
      good_qty: qty,
      scrap_qty: toNumber(scrapQty),
      work_center_id: card.work_center_id || null,
    });
  }

  // Prefer park at next schedulable op (WIP inventory) when mid-route
  const shouldPark =
    next &&
    next.work_center_id &&
    SCHEDULABLE_TYPES.has(next.activity_type) &&
    !TERMINAL_DISPATCH_TYPES.has(next.activity_type);

  const placed = await assignLotToNode(lot.id, next, card.work_date, {
    parkAtNext: !!shouldPark,
    afVersionId: card.activity_flow_version_id,
  });
  try {
    const { spawnOpCardForLotPlacement } = require('./productionOpCardEngine');
    await spawnOpCardForLotPlacement(placed, card);
  } catch (e) {
    console.error('spawnOpCardForLotPlacement after mint:', e.message);
  }
  return {
    lot: placed.lot,
    next_node: placed.node,
    assignee: placed.assignee,
    ready_for_dispatch: !!placed.ready_for_dispatch,
    parked: !!placed.parked,
    from_work_center_id: card.work_center_id || null,
    from_employee_id: actorEmployeeId || card.assigned_employee_id || null,
  };
}

/**
 * Mint a traveler lot from a WC daily commitment / campaign (no schedule card required).
 * Requires production_card_id nullable (see 20260729_commitment_lot_fks.sql).
 */
async function mintLotFromCommitment(campaign, commitment, { quantity, scrapQty = 0, actorEmployeeId } = {}) {
  const qty = toNumber(quantity);
  if (!(qty > 0)) throw httpError('Lot quantity must be > 0');
  if (!campaign?.id) throw httpError('Campaign is required');
  if (!campaign.activity_flow_version_id) {
    throw httpError('Campaign has no activity flow version — cannot mint lot');
  }

  const sourceNode = campaign.activity_flow_node_id || null;
  const next = await resolveNextTravelerNode(campaign.activity_flow_version_id, sourceNode);
  const lotNumber = await generateProductionLotNumber();
  const workDate = commitment?.work_date || todayDateString();

  const { data: lot, error } = await supabase
    .from('production_lots')
    .insert({
      lot_number: lotNumber,
      master_record_id: campaign.master_record_id,
      production_card_id: null,
      campaign_id: campaign.id,
      wc_daily_commitment_id: commitment?.id || null,
      activity_flow_node_id: sourceNode,
      current_activity_flow_node_id: sourceNode,
      quantity: qty,
      scrap_qty: toNumber(scrapQty),
      status: 'in_process',
      assignment_status: 'unassigned',
      work_center_id: campaign.work_center_id || null,
      assigned_employee_id: null,
    })
    .select('*')
    .single();
  if (error) throw error;

  if (sourceNode) {
    await recordLotOpCompletion(lot, {
      activity_flow_node_id: sourceNode,
      employee_id: actorEmployeeId || null,
      good_qty: qty,
      scrap_qty: toNumber(scrapQty),
      work_center_id: campaign.work_center_id || null,
    });
  }

  const placed = await assignLotToNode(lot.id, next, workDate, {
    afVersionId: campaign.activity_flow_version_id,
  });

  // Op cards require a parent schedule card — skip until a lightweight parent exists
  try {
    if (placed?.lot?.production_card_id) {
      const { spawnOpCardForLotPlacement } = require('./productionOpCardEngine');
      await spawnOpCardForLotPlacement(placed, null);
    }
  } catch (e) {
    console.error('spawnOpCardForLotPlacement after commitment mint:', e.message);
  }

  return {
    lot: placed.lot,
    next_node: placed.node,
    assignee: placed.assignee,
    ready_for_dispatch: !!placed.ready_for_dispatch,
    from_work_center_id: campaign.work_center_id || null,
    from_employee_id: actorEmployeeId || null,
  };
}

/**
 * Mint a lot at the kiosk from the component's active flow: the worker made `quantity`
 * good pieces on the first operation, so that op is completed and the lot parks at the next one.
 */
async function mintLotFromKiosk({
  masterRecordId,
  flowVersionId,
  sourceNodeId,
  workCenterId,
  quantity,
  actorEmployeeId,
  lotNumber: givenLotNumber = null,
  completedAt = null,
} = {}) {
  const qty = toNumber(quantity);
  if (!(qty > 0)) throw httpError('Lot quantity must be > 0');
  if (!masterRecordId) throw httpError('Component is required');
  if (!flowVersionId || !sourceNodeId) throw httpError('This component has no active activity flow');

  const next = await resolveNextTravelerNode(flowVersionId, sourceNodeId);
  const lotNumber = givenLotNumber || (await generateProductionLotNumber());
  const { data: lot, error } = await supabase
    .from('production_lots')
    .insert({
      lot_number: lotNumber,
      master_record_id: masterRecordId,
      production_card_id: null,
      campaign_id: null,
      activity_flow_node_id: sourceNodeId,
      current_activity_flow_node_id: sourceNodeId,
      quantity: qty,
      scrap_qty: 0,
      status: 'in_process',
      assignment_status: 'unassigned',
      work_center_id: workCenterId || null,
      assigned_employee_id: null,
    })
    .select('*')
    .single();
  if (error) throw error;

  await recordLotOpCompletion(lot, {
    activity_flow_node_id: sourceNodeId,
    employee_id: actorEmployeeId || null,
    good_qty: qty,
    scrap_qty: 0,
    work_center_id: workCenterId || null,
    completed_at: completedAt,
  });

  const shouldPark =
    next &&
    next.work_center_id &&
    SCHEDULABLE_TYPES.has(next.activity_type) &&
    !TERMINAL_DISPATCH_TYPES.has(next.activity_type);

  const placed = await assignLotToNode(lot.id, next, todayDateString(), {
    parkAtNext: !!shouldPark,
    afVersionId: flowVersionId,
  });
  return {
    lot: placed.lot,
    next_node: placed.node,
    ready_for_dispatch: !!placed.ready_for_dispatch,
  };
}

async function advanceLotAfterOp(lotId, completedNodeId, snapshot = {}) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');

  const { data: lot, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('id', lotId)
    .maybeSingle();
  if (error) throw error;
  if (!lot) throw httpError('Production lot not found', 404);
  if (['merged', 'dispatched', 'consumed'].includes(lot.status)) {
    throw httpError(`Lot cannot advance from status ${lot.status}`, 409);
  }

  const finishedNodeId =
    completedNodeId || lot.current_activity_flow_node_id || lot.activity_flow_node_id;

  const completion = await recordLotOpCompletion(lot, {
    ...snapshot,
    activity_flow_node_id: finishedNodeId,
    work_center_id: snapshot.work_center_id || lot.work_center_id,
    employee_id: snapshot.employee_id || lot.assigned_employee_id,
    good_qty: snapshot.good_qty != null ? snapshot.good_qty : toNumber(lot.quantity),
    scrap_qty: snapshot.scrap_qty != null ? snapshot.scrap_qty : 0,
  });

  const scrapDelta = snapshot.scrap_qty != null ? toNumber(snapshot.scrap_qty) : 0;
  let quantity = toNumber(lot.quantity);
  let scrapQty = toNumber(lot.scrap_qty) + scrapDelta;
  if (scrapDelta > 0) {
    quantity = Math.max(0, quantity - scrapDelta);
  }
  if (quantity <= 0) {
    const { data: emptied, error: eErr } = await supabase
      .from('production_lots')
      .update({
        // quantity CHECK (> 0) — keep prior qty for audit; scrap_qty holds yield loss
        scrap_qty: scrapQty,
        status: 'consumed',
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        work_center_id: null,
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (eErr) throw eErr;
    return {
      lot: emptied,
      advanced: false,
      completion,
      ready_for_dispatch: false,
      from_work_center_id: lot.work_center_id,
      from_employee_id: lot.assigned_employee_id,
    };
  }

  let card = null;
  if (lot.production_card_id) {
    const { data: cardRow, error: cErr } = await supabase
      .from('production_cards')
      .select('id, work_date, delivery_schedule_id')
      .eq('id', lot.production_card_id)
      .maybeSingle();
    if (cErr) throw cErr;
    card = cardRow;
  }

  let afVersionId = await getAfVersionIdForLot(lot);
  if (!afVersionId && card?.delivery_schedule_id) {
    const { data: schedule } = await supabase
      .from('delivery_schedules')
      .select('activity_flow_version_id')
      .eq('id', card.delivery_schedule_id)
      .maybeSingle();
    afVersionId = schedule?.activity_flow_version_id || null;
  }

  await supabase
    .from('production_lots')
    .update({ quantity, scrap_qty: scrapQty })
    .eq('id', lotId);

  const next = await resolveNextTravelerNode(afVersionId, finishedNodeId);
  const shouldPark =
    next &&
    next.work_center_id &&
    SCHEDULABLE_TYPES.has(next.activity_type) &&
    !TERMINAL_DISPATCH_TYPES.has(next.activity_type);
  const placed = await assignLotToNode(lotId, next, card?.work_date || todayDateString(), {
    parkAtNext: shouldPark,
    completedNodeId: finishedNodeId,
  });

  // Close any open Op Card for the finished node; spawn next if mid-route
  try {
    const { spawnOpCardForLotPlacement } = require('./productionOpCardEngine');
    const { data: openOps } = await supabase
      .from('production_op_cards')
      .select('id')
      .eq('production_lot_id', lotId)
      .eq('activity_flow_node_id', finishedNodeId)
      .in('status', ['READY', 'RUNNING']);
    const now = new Date().toISOString();
    for (const o of openOps || []) {
      await supabase
        .from('production_op_cards')
        .update({
          status: 'COMPLETED',
          completed_at: now,
          updated_at: now,
          good_qty: snapshot.good_qty != null ? toNumber(snapshot.good_qty) : quantity,
          scrap_qty: snapshot.scrap_qty != null ? toNumber(snapshot.scrap_qty) : scrapQty,
        })
        .eq('id', o.id);
    }
    await spawnOpCardForLotPlacement(placed, card);
  } catch (e) {
    console.error('Op card sync after advanceLotAfterOp:', e.message);
  }

  return {
    lot: placed.lot,
    advanced: !placed.ready_for_dispatch && !!placed.node,
    ready_for_dispatch: !!placed.ready_for_dispatch,
    node: placed.node,
    assignee: placed.assignee,
    completion,
    from_work_center_id: lot.work_center_id,
    from_employee_id: lot.assigned_employee_id,
  };
}

async function enrichLots(rows) {
  if (!rows?.length) return [];
  const lots = rows.map((l) => ({
    ...l,
    quantity: toNumber(l.quantity),
    scrap_qty: toNumber(l.scrap_qty),
    kind: 'lot',
  }));

  const recordIds = [...new Set(lots.map((l) => l.master_record_id).filter(Boolean))];
  const empIds = [...new Set(lots.map((l) => l.assigned_employee_id).filter(Boolean))];
  const wcIds = [...new Set(lots.map((l) => l.work_center_id).filter(Boolean))];
  const nodeIds = [
    ...new Set(
      lots
        .flatMap((l) => [l.current_activity_flow_node_id, l.activity_flow_node_id])
        .filter(Boolean)
    ),
  ];
  const cardIds = [...new Set(lots.map((l) => l.production_card_id).filter(Boolean))];

  const [
    { data: lookups },
    { data: employees },
    { data: workCenters },
    { data: nodes },
    { data: cards },
  ] = await Promise.all([
    recordIds.length
      ? supabase.from('v_master_lookup').select('record_id, label').in('record_id', recordIds)
      : Promise.resolve({ data: [] }),
    empIds.length
      ? supabase.from('employees').select('id, full_name, employee_code').in('id', empIds)
      : Promise.resolve({ data: [] }),
    wcIds.length
      ? supabase.from('work_centers').select('id, name, code').in('id', wcIds)
      : Promise.resolve({ data: [] }),
    nodeIds.length
      ? supabase
          .from('activity_flow_nodes')
          .select('id, label, activity_type, sequence')
          .in('id', nodeIds)
      : Promise.resolve({ data: [] }),
    cardIds.length
      ? supabase
          .from('production_cards')
          .select('id, card_number, work_date, delivery_schedule_id, status')
          .in('id', cardIds)
      : Promise.resolve({ data: [] }),
  ]);

  const labelById = Object.fromEntries((lookups || []).map((l) => [l.record_id, l.label]));
  const empById = Object.fromEntries((employees || []).map((e) => [e.id, e]));
  const wcById = Object.fromEntries((workCenters || []).map((w) => [w.id, w]));
  const nodeById = Object.fromEntries((nodes || []).map((n) => [n.id, n]));
  const cardById = Object.fromEntries((cards || []).map((c) => [c.id, c]));

  const scheduleIds = [
    ...new Set(
      [
        ...lots.map((l) => l.delivery_schedule_id),
        ...(cards || []).map((c) => c.delivery_schedule_id),
      ].filter(Boolean)
    ),
  ];
  let scheduleById = {};
  if (scheduleIds.length) {
    const { data: schedules } = await supabase
      .from('delivery_schedules')
      .select('id, schedule_number, due_date, quantity, blanket_po_line_id')
      .in('id', scheduleIds);
    scheduleById = Object.fromEntries((schedules || []).map((s) => [s.id, s]));
  }

  return lots.map((l) => {
    const card = cardById[l.production_card_id];
    const resolvedScheduleId = l.delivery_schedule_id || card?.delivery_schedule_id || null;
    const sched = resolvedScheduleId ? scheduleById[resolvedScheduleId] : null;
    const cur = l.current_activity_flow_node_id
      ? nodeById[l.current_activity_flow_node_id]
      : null;
    const emp = l.assigned_employee_id ? empById[l.assigned_employee_id] : null;
    const wc = l.work_center_id ? wcById[l.work_center_id] : null;
    return {
      ...l,
      component_label: labelById[l.master_record_id] || null,
      assigned_employee_name: emp?.full_name || null,
      assigned_employee_code: emp?.employee_code || null,
      work_center_code: wc?.code || null,
      work_center_name: wc?.name || null,
      current_node_label: cur?.label || null,
      current_node_type: cur?.activity_type || null,
      card_number: card?.card_number || null,
      work_date: card?.work_date || null,
      delivery_schedule_id: resolvedScheduleId,
      schedule_number: sched?.schedule_number || null,
      schedule_due_date: sched?.due_date || null,
      delivery_schedule_qty:
        sched?.quantity != null ? toNumber(sched.quantity) : null,
      production_card_status: card?.status || null,
    };
  });
}

async function getLotById(lotId) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');
  const { data, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('id', lotId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError('Production lot not found', 404);
  const healed = await healFalseReadyForDispatch(data);
  const [enriched] = await enrichLots([healed]);
  return enriched;
}

async function listMyTodayLots(employeeId) {
  if (!isValidUUID(employeeId)) throw httpError('Invalid employee id');
  const { data, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('assigned_employee_id', employeeId)
    .in('status', ['in_process', 'received', 'staged', 'at_supplier'])
    .order('created_at', { ascending: true });
  if (error) throw error;
  return enrichLots(data || []);
}

async function listLotsForWorkCenter(workCenterId, _date) {
  if (!isValidUUID(workCenterId)) throw httpError('Invalid work center id');
  // Traveler lots span days — include parked (staged) WIP waiting to start at this WC
  const { data, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('work_center_id', workCenterId)
    .in('status', ['in_process', 'received', 'staged'])
    .order('created_at', { ascending: true });
  if (error) throw error;
  return enrichLots(data || []);
}

function emptyQtyGate(lotQty) {
  return {
    schedule_id: null,
    schedule_qty: null,
    schedule_original_qty: null,
    schedule_number: null,
    schedule_due_date: null,
    lot_qty: lotQty,
    mode: 'no_schedule',
    approval: null,
  };
}

function buildQtyGate(lot, schedule, remaining, approval) {
  const lotQty = toNumber(lot.quantity);
  if (!schedule) return emptyQtyGate(lotQty);
  const originalQty = toNumber(schedule.quantity);
  const scheduleQty = remaining != null ? toNumber(remaining) : originalQty;
  if (!(scheduleQty > 0.0001)) {
    return {
      schedule_id: schedule.id,
      schedule_qty: 0,
      schedule_original_qty: originalQty,
      schedule_number: schedule.schedule_number || null,
      schedule_due_date: schedule.due_date || null,
      lot_qty: lotQty,
      mode: 'no_schedule',
      approval: null,
    };
  }

  let mode = 'match';
  if (lotQty > scheduleQty + 0.0001) mode = 'overage';
  else if (lotQty < scheduleQty - 0.0001) mode = 'shortfall';

  return {
    schedule_id: schedule.id,
    schedule_qty: scheduleQty,
    schedule_original_qty: originalQty,
    schedule_number: schedule.schedule_number || null,
    schedule_due_date: schedule.due_date || null,
    lot_qty: lotQty,
    mode,
    approval: mode === 'shortfall' ? approval || null : null,
  };
}

/**
 * Cheap list-path filter: keep lots on an AF dispatch node.
 * False RFD (wrong node) is demoted in batch. Prior-ops heal stays on getLotById / dispatch.
 */
async function filterTrueReadyForDispatch(lots) {
  if (!lots?.length) return [];
  const nodeIds = [
    ...new Set(lots.map((l) => l.current_activity_flow_node_id).filter(Boolean)),
  ];
  let typeById = {};
  if (nodeIds.length) {
    const { data: nodes, error } = await supabase
      .from('activity_flow_nodes')
      .select('id, activity_type')
      .in('id', nodeIds);
    if (error) throw error;
    typeById = Object.fromEntries((nodes || []).map((n) => [n.id, n.activity_type]));
  }

  const trueRfd = [];
  const falseRfd = [];
  for (const lot of lots) {
    const type = typeById[lot.current_activity_flow_node_id];
    if (type && TERMINAL_DISPATCH_TYPES.has(type)) trueRfd.push(lot);
    else falseRfd.push(lot);
  }

  if (falseRfd.length) {
    const assignedIds = falseRfd.filter((l) => l.assigned_employee_id).map((l) => l.id);
    const unassignedIds = falseRfd.filter((l) => !l.assigned_employee_id).map((l) => l.id);
    const updates = [];
    if (assignedIds.length) {
      updates.push(
        supabase
          .from('production_lots')
          .update({ status: 'in_process', assignment_status: 'assigned' })
          .in('id', assignedIds)
          .eq('status', 'ready_for_dispatch')
      );
    }
    if (unassignedIds.length) {
      updates.push(
        supabase
          .from('production_lots')
          .update({ status: 'in_process', assignment_status: 'unassigned' })
          .in('id', unassignedIds)
          .eq('status', 'ready_for_dispatch')
      );
    }
    await Promise.all(updates);
  }

  return trueRfd;
}

async function listReadyForDispatch() {
  const { data, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('status', 'ready_for_dispatch')
    .order('updated_at', { ascending: true });
  if (error) throw error;

  const trueRfd = await filterTrueReadyForDispatch(data || []);
  if (!trueRfd.length) return [];

  const enriched = await enrichLots(trueRfd);
  const { invoiceSummariesForLots, resolveScheduleRemainingForLots } = require('./salesInvoiceEngine');
  const { findActiveForLots } = require('./dispatchShortfallEngine');

  const lotIds = enriched.map((l) => l.id);
  const [invMap, scheduleMap] = await Promise.all([
    invoiceSummariesForLots(lotIds),
    resolveScheduleRemainingForLots(enriched),
  ]);

  const shortfallLotIds = [];
  for (const lot of enriched) {
    const ctx = scheduleMap[lot.id];
    if (!ctx?.schedule) continue;
    const remaining =
      ctx.remaining_qty != null ? toNumber(ctx.remaining_qty) : toNumber(ctx.schedule.quantity);
    if (remaining > 0.0001 && toNumber(lot.quantity) < remaining - 0.0001) {
      shortfallLotIds.push(lot.id);
    }
  }
  const shortfallMap = await findActiveForLots(shortfallLotIds);

  const out = enriched.map((lot) => {
    const inv = invMap[lot.id] || null;
    const printOk = !!(
      inv &&
      inv.printed &&
      inv.packing_slip_printed &&
      ['due', 'paid'].includes(inv.invoice_status)
    );
    const ctx = scheduleMap[lot.id];
    const gate = buildQtyGate(
      lot,
      ctx?.schedule || null,
      ctx?.remaining_qty,
      shortfallMap[lot.id] || null
    );
    const shortfallRequest = gate.approval || null;
    const qtyOk =
      gate.mode === 'match' ||
      gate.mode === 'overage' ||
      (gate.mode === 'shortfall' && shortfallRequest?.status === 'approved');
    const schedule_options = ctx?.schedule_options || [];
    const schedule_choice_required = !!ctx?.schedule_choice_required;
    return {
      ...lot,
      delivery_schedule_id: gate.schedule_id || lot.delivery_schedule_id || null,
      delivery_schedule_qty:
        gate.schedule_qty != null ? gate.schedule_qty : lot.delivery_schedule_qty,
      schedule_number: gate.schedule_number || lot.schedule_number || null,
      schedule_due_date: gate.schedule_due_date || lot.schedule_due_date || null,
      schedule_options,
      schedule_choice_required,
      qty_gate: gate,
      shortfall_request: shortfallRequest,
      sales_invoice: inv,
      can_dispatch: printOk && qtyOk,
    };
  });
  return attachMergeGroups(out);
}

function byCreatedAt(a, b) {
  return String(a.created_at || '').localeCompare(String(b.created_at || ''));
}

/**
 * Mark 2+ same-component / same-schedule RFD lots as a merge group,
 * whether combined qty meets remaining schedule demand or not.
 */
function attachMergeGroups(lots) {
  const buckets = {};
  for (const lot of lots) {
    const scheduleId = lot.qty_gate?.schedule_id || lot.delivery_schedule_id;
    const remaining = toNumber(lot.qty_gate?.schedule_qty);
    if (!lot.master_record_id || !scheduleId) continue;
    if (!lot.qty_gate || lot.qty_gate.mode === 'no_schedule') continue;
    if (!(remaining > 0.0001)) continue;
    const key = `${lot.master_record_id}:${scheduleId}`;
    if (!buckets[key]) {
      buckets[key] = {
        key,
        master_record_id: lot.master_record_id,
        delivery_schedule_id: scheduleId,
        schedule_qty: remaining,
        lots: [],
      };
    }
    buckets[key].lots.push(lot);
  }

  for (const bucket of Object.values(buckets)) {
    if (bucket.lots.length < 2) continue;
    const combined = bucket.lots.reduce((s, l) => s + toNumber(l.quantity), 0);
    const meetsDemand = combined + 0.0001 >= bucket.schedule_qty;
    const shipQty = Math.min(combined, bucket.schedule_qty);
    const withPrinted = bucket.lots
      .filter((l) => {
        const inv = l.sales_invoice;
        return (
          inv &&
          inv.printed &&
          inv.packing_slip_printed &&
          ['due', 'paid'].includes(inv.invoice_status)
        );
      })
      .sort(byCreatedAt);
    const issued = bucket.lots.filter((l) => {
      const inv = l.sales_invoice;
      return inv && ['due', 'paid'].includes(inv.invoice_status);
    });
    const primary = withPrinted[0] || [...bucket.lots].sort(byCreatedAt)[0];
    const primaryInv = primary?.sales_invoice;
    const primaryShortfall = primary?.shortfall_request || null;
    const qtyOk = meetsDemand || primaryShortfall?.status === 'approved';
    const canMergeDispatch =
      issued.length === 1 &&
      issued[0].id === primary.id &&
      !!primaryInv?.printed &&
      !!primaryInv?.packing_slip_printed &&
      ['due', 'paid'].includes(primaryInv.invoice_status) &&
      Math.abs(toNumber(primaryInv.quantity) - shipQty) <= 0.0001 &&
      qtyOk;

    const group = {
      key: bucket.key,
      primary_lot_id: primary.id,
      lot_ids: bucket.lots.map((l) => l.id),
      combined_qty: combined,
      schedule_qty: bucket.schedule_qty,
      ship_qty: shipQty,
      meets_demand: meetsDemand,
      shortfall_request: meetsDemand ? null : primaryShortfall,
      can_merge_dispatch: canMergeDispatch,
      component_label: primary.component_label || null,
      schedule_number: primary.schedule_number || null,
      schedule_due_date: primary.schedule_due_date || null,
      delivery_schedule_id: bucket.delivery_schedule_id,
      schedule_options: primary.schedule_options || [],
      schedule_choice_required: bucket.lots.some((l) => l.schedule_choice_required),
    };

    for (const lot of bucket.lots) {
      lot.dispatch_group = group;
    }
  }
  return lots;
}

/**
 * Compare lot qty to remaining shippable qty on the linked delivery schedule.
 */
async function getDispatchQtyGate(lot) {
  try {
    const { resolveLotBillingContext } = require('./salesInvoiceEngine');
    const ctx = await resolveLotBillingContext(lot.id);
    const remaining =
      ctx.remaining_qty != null ? toNumber(ctx.remaining_qty) : toNumber(ctx.schedule.quantity);
    let approval = null;
    if (remaining > 0.0001 && toNumber(lot.quantity) < remaining - 0.0001) {
      const { findActiveForLot } = require('./dispatchShortfallEngine');
      approval = await findActiveForLot(lot.id);
    }
    return buildQtyGate(lot, ctx.schedule, remaining, approval);
  } catch (err) {
    if (err.status === 422 || err.status === 404) {
      return emptyQtyGate(toNumber(lot.quantity));
    }
    throw err;
  }
}

/**
 * Pin which open delivery schedule an RFD lot invoices / dispatches against.
 */
async function pinLotDeliverySchedule(lotId, scheduleId) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');
  if (!isValidUUID(scheduleId)) throw httpError('delivery_schedule_id is required');

  const { data: lot, error: lotErr } = await supabase
    .from('production_lots')
    .select('*')
    .eq('id', lotId)
    .maybeSingle();
  if (lotErr) throw lotErr;
  if (!lot) throw httpError('Production lot not found', 404);
  if (lot.status !== 'ready_for_dispatch') {
    throw httpError('Only ready-for-dispatch lots can pin a delivery schedule', 409);
  }

  const { findActiveInvoiceForLot, listOpenScheduleOptionsForLot } = require('./salesInvoiceEngine');
  const existingInv = await findActiveInvoiceForLot(lotId);
  if (existingInv) {
    throw httpError(
      `Lot already has an active invoice (${existingInv.invoice_number || existingInv.status}). Cancel it before changing the delivery schedule.`,
      409
    );
  }

  const { findActiveForLot } = require('./dispatchShortfallEngine');
  const activeShortfall = await findActiveForLot(lotId);
  if (activeShortfall) {
    throw httpError(
      `Lot has a ${activeShortfall.status} shortfall request. Resolve or deny it before changing the delivery schedule.`,
      409
    );
  }

  let card = null;
  if (lot.production_card_id) {
    const { data, error: cErr } = await supabase
      .from('production_cards')
      .select('id, delivery_schedule_id, campaign_id')
      .eq('id', lot.production_card_id)
      .maybeSingle();
    if (cErr) throw cErr;
    card = data || null;
  }

  const options = await listOpenScheduleOptionsForLot(lot, { card });
  if (!options.some((o) => o.id === scheduleId)) {
    throw httpError('delivery_schedule_id is not an open schedule for this lot', 422);
  }

  const now = new Date().toISOString();
  const { data: updated, error: upErr } = await supabase
    .from('production_lots')
    .update({ delivery_schedule_id: scheduleId, updated_at: now })
    .eq('id', lotId)
    .select('*')
    .single();
  if (upErr) throw upErr;

  try {
    const { emitProductionUpdated } = require('../socket/emitter');
    emitProductionUpdated({
      action: 'lot_delivery_schedule_pinned',
      cardId: lot.production_card_id || null,
      workCenterId: lot.work_center_id || null,
      status: lot.status,
    });
  } catch (_) {
    /* optional */
  }

  return updated;
}

/**
 * Keep schedule qty on the original lot; mint a sibling RFD lot for the extra.
 * Rebalances FG stock by lot_number.
 */
async function splitLotRetainExtra(lotId, shipQty) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');
  const ship = toNumber(shipQty);
  if (!(ship > 0)) throw httpError('Ship quantity must be > 0');

  const { data: lot, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('id', lotId)
    .maybeSingle();
  if (error) throw error;
  if (!lot) throw httpError('Production lot not found', 404);
  if (lot.status !== 'ready_for_dispatch') {
    throw httpError('Only ready-for-dispatch lots can be split for overage', 409);
  }

  const lotQty = toNumber(lot.quantity);
  const retain = Math.round((lotQty - ship) * 10000) / 10000;
  if (!(retain > 0.0001)) {
    throw httpError('Nothing to retain — lot qty is not greater than ship qty', 409);
  }
  if (ship > lotQty + 0.0001) {
    throw httpError('Ship quantity cannot exceed lot quantity', 409);
  }

  const retainLotNumber = await generateProductionLotNumber();
  const now = new Date().toISOString();

  const { data: shipLot, error: upErr } = await supabase
    .from('production_lots')
    .update({
      quantity: ship,
      updated_at: now,
    })
    .eq('id', lotId)
    .select('*')
    .single();
  if (upErr) throw upErr;

  const { data: retained, error: insErr } = await supabase
    .from('production_lots')
    .insert({
      lot_number: retainLotNumber,
      master_record_id: lot.master_record_id,
      production_card_id: lot.production_card_id || null,
      campaign_id: lot.campaign_id || null,
      activity_flow_node_id: lot.activity_flow_node_id || null,
      current_activity_flow_node_id: lot.current_activity_flow_node_id,
      quantity: retain,
      scrap_qty: 0,
      status: 'ready_for_dispatch',
      assignment_status: 'unassigned',
      work_center_id: lot.work_center_id || null,
      assigned_employee_id: null,
      delivery_schedule_id: lot.delivery_schedule_id || null,
      split_from_lot_id: lot.id,
      created_at: now,
      updated_at: now,
    })
    .select('*')
    .single();
  if (insErr) throw insErr;

  const {
    applyInventoryMove,
    recordLotInventoryEvent,
    hasLotInventoryEvent,
  } = require('./inventoryProductionEngine');

  // Move FG from ship lot_number → retained lot_number
  try {
    await applyInventoryMove({
      itemCategory: 'component',
      masterRecordId: lot.master_record_id,
      lotNumber: lot.lot_number,
      delta: -retain,
      reason: 'production_fg_split',
      referenceId: lot.id,
      note: `Overage retain split → ${retainLotNumber}`,
    });
    await applyInventoryMove({
      itemCategory: 'component',
      masterRecordId: lot.master_record_id,
      lotNumber: retainLotNumber,
      delta: retain,
      reason: 'production_fg_split',
      referenceId: retained.id,
      note: `Overage retain from ${lot.lot_number}`,
    });
    if (!(await hasLotInventoryEvent(retained.id, 'receive_finished', null))) {
      await recordLotInventoryEvent(retained.id, 'receive_finished', null, null);
    }
  } catch (invErr) {
    console.error('FG rebalance on overage split failed:', invErr.message);
    throw invErr;
  }

  try {
    const { emitProductionUpdated } = require('../socket/emitter');
    emitProductionUpdated({
      action: 'lot_split_retain',
      cardId: lot.production_card_id || null,
      workCenterId: lot.work_center_id || null,
      status: 'ready_for_dispatch',
    });
  } catch (_) {
    /* optional */
  }

  return { ship_lot: shipLot, retained_lot: retained };
}

async function completeLotOp(lotId, payload, actorEmployeeId, { isManager = false } = {}) {
  const lot = await getLotById(lotId);
  if (!isManager && lot.assigned_employee_id !== actorEmployeeId) {
    throw httpError('Only the assigned employee can complete this lot operation', 403);
  }
  if (!['in_process', 'received'].includes(lot.status)) {
    throw httpError('Lot is not ready for operation completion', 409);
  }

  const scrapQty = toNumber(payload?.scrap_qty);
  const goodQty =
    payload?.good_qty != null
      ? toNumber(payload.good_qty)
      : Math.max(0, toNumber(lot.quantity) - scrapQty);

  return advanceLotAfterOp(lotId, lot.current_activity_flow_node_id, {
    good_qty: goodQty,
    scrap_qty: scrapQty,
    employee_id: actorEmployeeId || lot.assigned_employee_id,
    work_center_id: lot.work_center_id,
  });
}

/**
 * Merge same-component / same-schedule RFD lots into the primary lot, then dispatch.
 * Primary keeps its lot_number; sources become status=merged. FG stock is rebalanced.
 */
async function mergeLotsForDispatch(lotIds, actorEmployeeId) {
  const ids = [...new Set((lotIds || []).map((id) => String(id || '').trim()).filter(isValidUUID))];
  if (ids.length < 2) {
    throw httpError('Merge & dispatch requires at least two lots', 400);
  }

  const { data: rows, error } = await supabase
    .from('production_lots')
    .select('*')
    .in('id', ids);
  if (error) throw error;
  const lots = rows || [];
  if (lots.length !== ids.length) {
    throw httpError('One or more lots were not found', 404);
  }

  for (const lot of lots) {
    if (lot.status !== 'ready_for_dispatch') {
      throw httpError(`Lot ${lot.lot_number} is not ready for dispatch`, 409);
    }
    const nodeType = await getActivityTypeForNode(lot.current_activity_flow_node_id);
    if (!nodeType || !TERMINAL_DISPATCH_TYPES.has(nodeType)) {
      throw httpError(`Lot ${lot.lot_number} is not at an AF dispatch node`, 409);
    }
  }

  const masterId = lots[0].master_record_id;
  if (!masterId || lots.some((l) => l.master_record_id !== masterId)) {
    throw httpError('Lots must be the same component to merge', 409);
  }

  const gates = [];
  for (const lot of lots) {
    gates.push({ lot, gate: await getDispatchQtyGate(lot) });
  }
  if (gates.some((g) => !g.gate.schedule_id || g.gate.mode === 'no_schedule')) {
    throw httpError('All lots must share an open delivery schedule to merge', 409);
  }
  const scheduleId = gates[0].gate.schedule_id;
  if (gates.some((g) => g.gate.schedule_id !== scheduleId)) {
    throw httpError('Lots must belong to the same delivery schedule to merge', 409);
  }

  const remaining = toNumber(gates[0].gate.schedule_qty);
  const combined = lots.reduce((s, l) => s + toNumber(l.quantity), 0);
  if (!(remaining > 0.0001)) {
    throw httpError('Lots must share an open delivery schedule with remaining demand', 409);
  }
  const meetsDemand = combined + 0.0001 >= remaining;
  const shipQty = Math.min(combined, remaining);

  const {
    findActiveInvoiceForLot,
    cancelInvoice,
    invoiceSummariesForLots,
  } = require('./salesInvoiceEngine');
  const invMap = await invoiceSummariesForLots(ids);

  const withPrinted = lots
    .filter((l) => {
      const inv = invMap[l.id];
      return (
        inv &&
        inv.printed &&
        inv.packing_slip_printed &&
        ['due', 'paid'].includes(inv.invoice_status)
      );
    })
    .sort(byCreatedAt);
  const issued = lots.filter((l) => {
    const inv = invMap[l.id];
    return inv && ['due', 'paid'].includes(inv.invoice_status);
  });
  if (issued.length > 1) {
    throw httpError(
      'Cancel extra issued invoices on absorbed lots before merge & dispatch',
      409
    );
  }

  const primary = withPrinted[0] || [...lots].sort(byCreatedAt)[0];
  const primaryInv = invMap[primary.id];
  if (
    !primaryInv ||
    !primaryInv.printed ||
    !primaryInv.packing_slip_printed ||
    !['due', 'paid'].includes(primaryInv.invoice_status)
  ) {
    throw httpError(
      'Create, issue, and confirm print of the sales invoice and packing slip for the schedule qty before merge & dispatch',
      409
    );
  }
  if (Math.abs(toNumber(primaryInv.quantity) - shipQty) > 0.0001) {
    throw httpError(
      `Invoice quantity (${toNumber(primaryInv.quantity)}) must equal schedule dispatch quantity (${shipQty})`,
      409
    );
  }

  if (!meetsDemand) {
    const { getApprovedForLot } = require('./dispatchShortfallEngine');
    const approved = await getApprovedForLot(primary.id);
    if (!approved) {
      throw httpError(
        `Combined lot qty (${combined}) is less than remaining schedule demand (${remaining}). Request admin approval on the primary lot before merge & dispatch.`,
        409
      );
    }
  }

  const sources = lots.filter((l) => l.id !== primary.id);
  for (const src of sources) {
    const existing = await findActiveInvoiceForLot(src.id);
    if (!existing) continue;
    if (['due', 'paid'].includes(existing.status)) {
      throw httpError(
        `Lot ${src.lot_number} has an issued invoice — cancel it before merge`,
        409
      );
    }
    if (existing.status === 'draft') {
      await cancelInvoice(existing.id, actorEmployeeId, 'Absorbed into merge for dispatch');
    }
  }

  const { applyInventoryMove } = require('./inventoryProductionEngine');
  for (const src of sources) {
    const qty = toNumber(src.quantity);
    if (!(qty > 0)) continue;
    await applyInventoryMove({
      itemCategory: 'component',
      masterRecordId: masterId,
      lotNumber: src.lot_number,
      delta: -qty,
      reason: 'production_fg_merge',
      referenceId: src.id,
      note: `Merge into ${primary.lot_number}`,
    });
    await applyInventoryMove({
      itemCategory: 'component',
      masterRecordId: masterId,
      lotNumber: primary.lot_number,
      delta: qty,
      reason: 'production_fg_merge',
      referenceId: primary.id,
      note: `Merge from ${src.lot_number}`,
    });
  }

  const now = new Date().toISOString();
  const newPrimaryQty = Math.round(combined * 10000) / 10000;
  const { error: upPrimaryErr } = await supabase
    .from('production_lots')
    .update({ quantity: newPrimaryQty, updated_at: now })
    .eq('id', primary.id)
    .eq('status', 'ready_for_dispatch');
  if (upPrimaryErr) throw upPrimaryErr;

  for (const src of sources) {
    const { error: uErr } = await supabase
      .from('production_lots')
      .update({
        status: 'merged',
        merged_into_lot_id: primary.id,
        assigned_employee_id: null,
        assignment_status: 'unassigned',
        work_center_id: null,
        updated_at: now,
      })
      .eq('id', src.id)
      .eq('status', 'ready_for_dispatch');
    if (uErr) throw uErr;
    const { error: jErr } = await supabase.from('production_lot_merges').insert({
      result_lot_id: primary.id,
      source_lot_id: src.id,
    });
    if (jErr) throw jErr;
  }

  try {
    const { emitProductionUpdated } = require('../socket/emitter');
    emitProductionUpdated({
      action: 'lot_merged_for_dispatch',
      cardId: primary.production_card_id || null,
      workCenterId: primary.work_center_id || null,
      status: 'ready_for_dispatch',
    });
  } catch (_) {
    /* optional */
  }

  const dispatched = await dispatchLot(primary.id, actorEmployeeId);
  return {
    lot: dispatched,
    merged_lot_ids: sources.map((s) => s.id),
    primary_lot_id: primary.id,
  };
}

async function dispatchLot(lotId, actorEmployeeId) {
  let lot = await getLotById(lotId);
  if (lot.status !== 'ready_for_dispatch') {
    throw httpError('Lot is not ready for dispatch', 409);
  }
  const nodeType = await getActivityTypeForNode(lot.current_activity_flow_node_id);
  if (!nodeType || !TERMINAL_DISPATCH_TYPES.has(nodeType)) {
    throw httpError('Lot is not at an AF dispatch node', 409);
  }

  const gate = await getDispatchQtyGate(lot);
  if (gate.mode === 'no_schedule') {
    throw httpError(
      'Lot has no delivery schedule linked — cannot dispatch without a schedule quantity gate',
      409
    );
  }

  let consumedShortfallId = null;
  if (gate.mode === 'shortfall') {
    const { getApprovedForLot, consumeShortfallRequest } = require('./dispatchShortfallEngine');
    const approved = await getApprovedForLot(lotId);
    if (!approved) {
      const err = httpError(
        `Lot qty (${gate.lot_qty}) is less than delivery schedule qty (${gate.schedule_qty}). Request admin approval before dispatch.`,
        409
      );
      err.code = 'SHORTFALL_NEEDS_APPROVAL';
      throw err;
    }
    consumedShortfallId = approved.id;
  }

  if (gate.mode === 'overage') {
    await splitLotRetainExtra(lotId, gate.schedule_qty);
    lot = await getLotById(lotId);
    const {
      assertOrSyncInvoiceQtyForLot,
    } = require('./salesInvoiceEngine');
    await assertOrSyncInvoiceQtyForLot(lotId, toNumber(lot.quantity));
  }

  const { assertLotPrintGate, markDispatched } = require('./salesInvoiceEngine');
  await assertLotPrintGate(lotId);

  // Issued invoices must still match shippable lot qty (esp. after split)
  {
    const { findActiveInvoiceForLot } = require('./salesInvoiceEngine');
    const inv = await findActiveInvoiceForLot(lotId);
    if (inv && Math.abs(toNumber(inv.quantity) - toNumber(lot.quantity)) > 0.0001) {
      throw httpError(
        `Invoice quantity (${toNumber(inv.quantity)}) must equal lot/schedule dispatch quantity (${toNumber(lot.quantity)}). Cancel and recreate the invoice.`,
        409
      );
    }
  }

  const { issueFinishedComponent } = require('./inventoryProductionEngine');
  try {
    await issueFinishedComponent(lot);
  } catch (invErr) {
    console.error('FG inventory issue on dispatch:', invErr.message);
    throw invErr;
  }

  const { data: updated, error } = await supabase
    .from('production_lots')
    .update({
      status: 'dispatched',
      assigned_employee_id: null,
      assignment_status: 'unassigned',
      work_center_id: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', lotId)
    .select('*')
    .single();
  if (error) throw error;

  try {
    await markDispatched(lotId);
  } catch (e) {
    console.error('Failed to stamp sales invoice dispatched_at:', e.message);
  }

  if (consumedShortfallId) {
    try {
      const { consumeShortfallRequest } = require('./dispatchShortfallEngine');
      await consumeShortfallRequest(consumedShortfallId);
    } catch (e) {
      console.error('Failed to consume shortfall approval:', e.message);
    }
  }

  await recordLotOpCompletion(updated, {
    good_qty: toNumber(updated.quantity),
    scrap_qty: 0,
    employee_id: actorEmployeeId || null,
    activity_flow_node_id: lot.current_activity_flow_node_id,
    work_center_id: lot.work_center_id,
  });

  const [enriched] = await enrichLots([updated]);
  return enriched;
}

async function reassignLot(lotId, employeeId) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');
  const { data: lot, error } = await supabase
    .from('production_lots')
    .select('*')
    .eq('id', lotId)
    .maybeSingle();
  if (error) throw error;
  if (!lot) throw httpError('Production lot not found', 404);
  if (!lot.work_center_id) throw httpError('Lot has no work center; cannot reassign');

  const previousEmployeeId = lot.assigned_employee_id || null;

  if (!employeeId) {
    const { data: updated, error: upErr } = await supabase
      .from('production_lots')
      .update({
        assigned_employee_id: null,
        assignment_status: 'unassigned',
      })
      .eq('id', lotId)
      .select('*')
      .single();
    if (upErr) throw upErr;
    return { lot: updated, assignee: null, previous_employee_id: previousEmployeeId };
  }

  if (!isValidUUID(employeeId)) throw httpError('employee_id is required');

  const { data: membership, error: mErr } = await supabase
    .from('employee_work_centers')
    .select('id')
    .eq('work_center_id', lot.work_center_id)
    .eq('employee_id', employeeId)
    .maybeSingle();
  if (mErr) throw mErr;
  if (!membership) throw httpError('Employee is not a member of this work center');

  const { data: emp, error: eErr } = await supabase
    .from('employees')
    .select('id, full_name, employee_code, is_active')
    .eq('id', employeeId)
    .eq('is_active', true)
    .maybeSingle();
  if (eErr) throw eErr;
  if (!emp) throw httpError('Employee not found or inactive', 404);

  const { data: updated, error: upErr } = await supabase
    .from('production_lots')
    .update({
      assigned_employee_id: employeeId,
      assignment_status: 'assigned',
    })
    .eq('id', lotId)
    .select('*')
    .single();
  if (upErr) throw upErr;
  return { lot: updated, assignee: emp, previous_employee_id: previousEmployeeId };
}

const LOT_CARD_ROWS = 7;

async function listLotCardStops(lot) {
  const afVersionId = await getAfVersionIdForLot(lot);
  if (!afVersionId) return [];
  const { nodes, edges } = await loadFlowGraph(afVersionId);
  return walkPrimaryPath(nodes, edges).filter((node) => PATH_GATE_TYPES.has(node.activity_type));
}

function cardOperationsFromStops(stops) {
  return (stops || []).slice(0, LOT_CARD_ROWS).map((node) => String(node?.label || '').trim());
}

async function lotCardLine(lot, nodeId) {
  const stops = await listLotCardStops(lot);
  const rowCount = stops.length;
  const card_operations = cardOperationsFromStops(stops);

  if (!nodeId || !isValidUUID(String(nodeId))) {
    return { row_count: rowCount, card_line: null, card_operations };
  }
  const rowIndex = stops.findIndex((node) => node.id === nodeId);
  if (rowIndex < 0) return { row_count: rowCount, card_line: null, card_operations };
  if (rowIndex >= LOT_CARD_ROWS) {
    return {
      row_count: rowCount,
      card_line: { row_index: rowIndex, overflow: true },
      card_operations,
    };
  }

  const { data: comps, error } = await supabase
    .from('production_lot_op_completions')
    .select('completed_at, employee_id, good_qty, activity_flow_node_id')
    .eq('production_lot_id', lot.id)
    .eq('activity_flow_node_id', nodeId)
    .order('completed_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  const completion = comps?.[0];
  if (!completion) return { row_count: rowCount, card_line: null, card_operations };

  let operator = '';
  if (completion.employee_id && isValidUUID(completion.employee_id)) {
    const { data: employee, error: empErr } = await supabase
      .from('employees')
      .select('full_name')
      .eq('id', completion.employee_id)
      .maybeSingle();
    if (empErr) throw empErr;
    operator = employee?.full_name || '';
  }

  return {
    row_count: rowCount,
    card_operations,
    card_line: {
      row_index: rowIndex,
      date: completion.completed_at,
      operator,
      operation: stops[rowIndex]?.label || '',
      quantity: completion.good_qty,
    },
  };
}

/** Every printed lot-card row: operation per stop plus the latest completion on it. */
async function lotCardLines(lot) {
  const stops = (await listLotCardStops(lot)).slice(0, LOT_CARD_ROWS);
  if (!stops.length) return [];

  const { data: comps, error } = await supabase
    .from('production_lot_op_completions')
    .select('completed_at, employee_id, good_qty, activity_flow_node_id')
    .eq('production_lot_id', lot.id)
    .in('activity_flow_node_id', stops.map((s) => s.id))
    .order('completed_at', { ascending: false });
  if (error) throw error;

  const latestByNode = {};
  for (const c of comps || []) {
    if (!latestByNode[c.activity_flow_node_id]) latestByNode[c.activity_flow_node_id] = c;
  }

  const employeeIds = [
    ...new Set(Object.values(latestByNode).map((c) => c.employee_id).filter((v) => v && isValidUUID(v))),
  ];
  const nameById = {};
  if (employeeIds.length) {
    const { data: emps, error: empErr } = await supabase
      .from('employees')
      .select('id, full_name')
      .in('id', employeeIds);
    if (empErr) throw empErr;
    for (const e of emps || []) nameById[e.id] = e.full_name || '';
  }

  return stops.map((stop, rowIndex) => {
    const c = latestByNode[stop.id];
    return {
      row_index: rowIndex,
      node_id: stop.id,
      operation: String(stop.label || '').trim(),
      date: c?.completed_at || null,
      operator: c?.employee_id ? nameById[c.employee_id] || '' : '',
      quantity: c ? c.good_qty : null,
    };
  });
}

async function listLotOpCompletions(lotId) {
  if (!isValidUUID(lotId)) throw httpError('Invalid lot id');
  const { data, error } = await supabase
    .from('production_lot_op_completions')
    .select('*')
    .eq('production_lot_id', lotId)
    .order('completed_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

module.exports = {
  mintLotFromScheduleCard,
  mintLotFromCommitment,
  mintLotFromKiosk,
  completedNodeIdsForLot,
  advanceLotAfterOp,
  assignLotToNode,
  resolveNextTravelerNode,
  getLotById,
  enrichLots,
  listMyTodayLots,
  listLotsForWorkCenter,
  listReadyForDispatch,
  getDispatchQtyGate,
  pinLotDeliverySchedule,
  splitLotRetainExtra,
  completeLotOp,
  mergeLotsForDispatch,
  dispatchLot,
  reassignLot,
  listLotOpCompletions,
  lotCardLine,
  lotCardLines,
  listLotCardStops,
  recordLotOpCompletion,
  healFalseReadyForDispatch,
};
