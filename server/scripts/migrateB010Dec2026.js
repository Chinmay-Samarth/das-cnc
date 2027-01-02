/**
 * Migrate full December 2026 B010 logs from Q_Log1.xlsx (cached in data/b010_dec2026_qlog.json)
 * into DAS CNC live tables:
 *   - production_lots (lot cards + DIVIDE split_from_lot_id links + workflow position & status)
 *   - production_lot_op_completions (all IN production, QC inspection, and GRN inward completions)
 *   - lot_card_signatures (SHA-256 hash-chained operator/machine/qty signatures)
 *   - inventory_ledger + inventory_stock (EN1AL 19 raw material backflush via active BOM)
 *   - inventory_stock + inventory_ledger + lot_inventory_events (FG receive for packed lots)
 *
 * Usage:
 *   node server/scripts/migrateB010Dec2026.js           # idempotent insert (skips existing lot numbers)
 *   node server/scripts/migrateB010Dec2026.js --clean   # remove previously migrated Dec 2026 B010 lots & re-import
 */

const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { getDb } = require('../lib/db');
const { signEntry, verifyLotSignatureChain } = require('../services/kioskEngine');
const { loadBomEdges, enrichEdges } = require('../services/bomEngine');
const { syncStockFromLedger } = require('../services/backflushEngine');
const { receiveFinishedComponent } = require('../services/inventoryProductionEngine');

const db = getDb();

const B010_ID = '84651a18-1bfa-4860-8e73-875d92300920';
const DATA_PATH = path.resolve(__dirname, 'data/b010_dec2026_qlog.json');

function roundQty(v) {
  return Math.round(Number(v || 0) * 10000) / 10000;
}

function toIstIso(dtStr, tmStr) {
  const d = dtStr || '2026-12-01';
  const t = tmStr && /^\d{2}:\d{2}:\d{2}$/.test(tmStr) ? tmStr : '09:00:00';
  return new Date(`${d}T${t}+05:30`).toISOString();
}

function normalizeEmpCode(code) {
  const s = String(code || '').trim();
  if (!s) return '';
  const stripped = s.replace(/^0+/, '');
  return stripped || '0';
}

/**
 * Map Q_Log1 (tran, operation) to B010 active activity_flow_nodes sequence number.
 * B010 rev 2 sequence:
 *   1: Machining (MSA-01)
 *   2: Intermediate Inspection (INSP-01)
 *   3: Reaming Operation (AR-01)
 *   4: Cleaning Operation (CLEAN-01)
 *   5: Blackening (outsource)
 *   6: Inward Inspection (INSP-01)
 *   7: Encapsulation (outsource)
 *   8: Inward Inspection (INSP-01)
 *   9: 100% Bore Checking (INSP-01)
 *  10: Visual Inspection (INSP-01)
 *  11: Final Inspection (INSP-01)
 *  12: Layout Inspection (INSP-01)
 *  13: Packing (PACK-01)
 *  14: Dispatch
 */
function mapEventToSeq(ev) {
  const tran = (ev.tran || '').toUpperCase();
  const op = (ev.operation || '').toUpperCase().trim();

  if (tran === 'GRN') return 8;
  if (tran === 'QC') return 2;

  if (op === 'AUTO') return 1;
  if (op === 'INTERMEDAITE INSPECTION' || op === 'INTERMEDIATE INSPECTION' || op === 'IIN') return 2;
  if (op === 'REAMING') return 3;
  if (op === 'CLEANING') return 4;
  if (op === 'INWARD INSPECTION') return 8;
  if (op === 'AIR GAUGE' || op === 'THREAD GAUGE') return 9;
  if (op === 'VISUAL') return 10;
  if (op === 'INSPECTION') return 11;
  if (op === 'PACKING') return 13;
  return 1;
}

async function cleanExisting(lotNumbers, rmId) {
  const { data: existing, error } = await db
    .from('production_lots')
    .select('id, lot_number')
    .eq('master_record_id', B010_ID)
    .in('lot_number', lotNumbers);
  if (error) throw error;
  if (!existing || !existing.length) {
    console.log('[clean] No previously migrated Dec 2026 B010 lots found.');
    return;
  }

  const lotIds = existing.map((l) => l.id);
  const nums = existing.map((l) => l.lot_number);
  console.log(`[clean] Removing ${lotIds.length} previously migrated lots and related rows...`);

  // Null out self-FK split_from_lot_id first
  await db.from('production_lots').update({ split_from_lot_id: null }).in('id', lotIds);
  await db.from('lot_inventory_events').delete().in('production_lot_id', lotIds);
  await db.from('inventory_ledger').delete().in('reference_id', lotIds);
  await db
    .from('inventory_stock')
    .delete()
    .eq('item_category', 'component')
    .eq('master_record_id', B010_ID)
    .in('lot_number', nums);
  await db.from('lot_card_signatures').delete().in('production_lot_id', lotIds);
  await db.from('production_lot_op_completions').delete().in('production_lot_id', lotIds);
  await db.from('production_lots').delete().in('id', lotIds);

  if (rmId) {
    const synced = await syncStockFromLedger('raw_material', rmId, null);
    console.log(`[clean] Re-synced RM stock after cleanup: ${synced?.current_stock} kgs`);
  }
}

async function main() {
  const doClean = process.argv.includes('--clean');
  const rawRows = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8'));
  console.log(`Loaded ${rawRows.length} B010 December 2026 events from ${path.basename(DATA_PATH)}`);

  // 1. Load active activity flow nodes for B010
  const { data: afVer, error: afErr } = await db
    .from('activity_flow_versions')
    .select('id, revision')
    .eq('master_record_id', B010_ID)
    .eq('status', 'active')
    .single();
  if (afErr) throw afErr;

  const { data: nodes, error: nErr } = await db
    .from('activity_flow_nodes')
    .select('id, sequence, label, activity_type, work_center_id')
    .eq('flow_version_id', afVer.id)
    .order('sequence', { ascending: true });
  if (nErr) throw nErr;

  const nodeBySeq = new Map(nodes.map((n) => [n.sequence, n]));
  const nextNodeAfter = (seq) => {
    const higher = nodes.find((n) => n.sequence > seq);
    return higher || nodeBySeq.get(seq);
  };

  // 2. Load active BOM RM edge for B010
  const { data: bomVer, error: bErr } = await db
    .from('bom_versions')
    .select('id')
    .eq('master_record_id', B010_ID)
    .eq('status', 'active')
    .single();
  if (bErr) throw bErr;

  const bomEdges = await enrichEdges(await loadBomEdges(bomVer.id));
  const rmEdge = bomEdges.find((e) => e.child_slug === 'raw-material' && e.parent_element_id === B010_ID);
  if (!rmEdge) throw new Error('Active BOM for B010 has no raw-material edge');
  console.log(`Active BOM RM: ${rmEdge.child_label} (${rmEdge.child_element_id}) @ ${rmEdge.quantity} ${rmEdge.uom}/pc`);

  // 3. Load machines (MS01, MS03, AR01)
  const { data: machRows, error: mErr } = await db
    .from('v_master_lookup')
    .select('record_id, label')
    .eq('master_slug', 'machine');
  if (mErr) throw mErr;
  const machByCode = new Map((machRows || []).map((m) => [String(m.label || '').trim().toUpperCase(), m.record_id]));

  // 4. Load employees & build lookup by normalized employee_code
  const { data: emps, error: eErr } = await db.from('employees').select('id, employee_code, full_name');
  if (eErr) throw eErr;
  const empByCode = new Map();
  for (const e of emps || []) {
    const norm = normalizeEmpCode(e.employee_code);
    if (norm) empByCode.set(norm, e);
  }
  const resolveEmpId = (ev) => {
    const norm = normalizeEmpCode(ev.emp_no);
    if (norm && empByCode.has(norm)) return empByCode.get(norm).id;
    return null;
  };

  // 5. Group events by lot code
  const byLot = new Map();
  const divideParentOf = new Map();
  const splitParentCodes = new Set();

  for (const ev of rawRows) {
    if (!ev.code) continue;
    if (!byLot.has(ev.code)) byLot.set(ev.code, []);
    byLot.get(ev.code).push(ev);
    if (ev.tran === 'DIVIDE' && ev.ref) {
      divideParentOf.set(ev.code, ev.ref);
      splitParentCodes.add(ev.ref);
    }
  }

  const allLotNumbers = [...byLot.keys()];
  if (doClean) {
    await cleanExisting(allLotNumbers, rmEdge.child_element_id);
  }

  // Check already existing lots to remain idempotent
  const { data: existingLots } = await db
    .from('production_lots')
    .select('id, lot_number')
    .eq('master_record_id', B010_ID)
    .in('lot_number', allLotNumbers);
  const existingMap = new Map((existingLots || []).map((l) => [l.lot_number, l.id]));

  // 6. Create lots
  const createdLotByCode = new Map(); // code -> lot row
  const lotEventsMeta = new Map(); // code -> { completionEvents, lotQty }
  let skippedZeroQty = 0;
  let skippedExisting = 0;

  for (const [code, evs] of byLot.entries()) {
    if (existingMap.has(code)) {
      skippedExisting++;
      createdLotByCode.set(code, { id: existingMap.get(code), lot_number: code });
      continue;
    }

    // Effective lot quantity: prefer latest positive IN, else QC, else GRN, else DIVIDE, else OUT
    const pickQty = (tranList) => {
      for (let i = evs.length - 1; i >= 0; i--) {
        if (tranList.includes(evs[i].tran) && evs[i].qty > 0) return Math.round(evs[i].qty);
      }
      return 0;
    };
    const lotQty =
      pickQty(['IN']) ||
      pickQty(['QC']) ||
      pickQty(['GRN']) ||
      pickQty(['DIVIDE']) ||
      pickQty(['OUT']);

    if (!(lotQty > 0)) {
      skippedZeroQty++;
      continue;
    }

    // Completion events: IN (qty > 0), QC, GRN (qty > 0)
    const completionEvents = evs.filter(
      (ev) =>
        (ev.tran === 'IN' && ev.qty > 0) ||
        ev.tran === 'QC' ||
        (ev.tran === 'GRN' && ev.qty > 0)
    );

    const allSeqs = evs.map(mapEventToSeq);
    const minSeq = Math.min(...allSeqs);
    const firstNode = nodeBySeq.get(minSeq) || nodeBySeq.get(1);

    let currentNode;
    let status;
    let wcId;

    const hasQuarantine = evs.some((ev) => (ev.status || '').toUpperCase() === 'FOR SORTING');
    const wasSplit = splitParentCodes.has(code);

    if (completionEvents.length > 0) {
      const maxCompSeq = Math.max(...completionEvents.map(mapEventToSeq));
      const nextN = nextNodeAfter(maxCompSeq);
      currentNode = nextN;
      wcId = nextN.work_center_id || null;
      if (wasSplit) {
        status = 'consumed';
      } else if (hasQuarantine) {
        status = 'quarantine';
      } else if (maxCompSeq >= 13) {
        status = 'ready_for_dispatch';
        wcId = null;
      } else {
        status = 'staged';
      }
    } else {
      // DIVIDE-only or OUT-only with positive qty
      const maxSeq = Math.max(...allSeqs);
      currentNode = nodeBySeq.get(maxSeq) || firstNode;
      wcId = currentNode.work_center_id || null;
      if (wasSplit) {
        status = 'consumed';
      } else if (hasQuarantine) {
        status = 'quarantine';
      } else if (evs.some((ev) => ev.tran === 'OUT')) {
        status = 'in_process';
      } else {
        status = 'staged';
      }
    }

    const createdAt = toIstIso(evs[0].dt, evs[0].tm);
    const updatedAt = toIstIso(evs[evs.length - 1].dt, evs[evs.length - 1].tm);

    const { data: insertedLot, error: insErr } = await db
      .from('production_lots')
      .insert({
        lot_number: code,
        master_record_id: B010_ID,
        activity_flow_node_id: firstNode.id,
        current_activity_flow_node_id: currentNode.id,
        work_center_id: wcId,
        quantity: lotQty,
        scrap_qty: 0,
        status,
        assignment_status: 'unassigned',
        created_at: createdAt,
        updated_at: updatedAt,
      })
      .select('*')
      .single();
    if (insErr) throw new Error(`Failed inserting lot ${code}: ${insErr.message}`);

    createdLotByCode.set(code, insertedLot);
    lotEventsMeta.set(code, { completionEvents, lotQty });
  }

  // 7. Link DIVIDE split_from_lot_id where parent exists
  let splitLinks = 0;
  for (const [childCode, parentCode] of divideParentOf.entries()) {
    const child = createdLotByCode.get(childCode);
    const parent = createdLotByCode.get(parentCode);
    if (child && parent && child.id !== parent.id && !existingMap.has(childCode)) {
      const { error: uErr } = await db
        .from('production_lots')
        .update({ split_from_lot_id: parent.id })
        .eq('id', child.id);
      if (uErr) throw uErr;
      splitLinks++;
    }
  }

  // 8. Record op completions, hash-chained signatures, RM backflush, and FG receive
  let opCompletionsCount = 0;
  let signaturesCount = 0;
  let backflushCount = 0;
  let backflushTotalKg = 0;
  let fgReceiveCount = 0;
  let fgReceiveTotalQty = 0;

  for (const [code, meta] of lotEventsMeta.entries()) {
    const lot = createdLotByCode.get(code);
    const { completionEvents, lotQty } = meta;

    // Sort completion events chronologically (with small 1s offset if identical timestamps so hash chain ordering is deterministic)
    const usedTs = new Set();
    let lotBackflushed = false;

    for (const ev of completionEvents) {
      const seq = mapEventToSeq(ev);
      const node = nodeBySeq.get(seq);
      const goodQty = ev.qty > 0 ? Math.round(ev.qty) : lotQty;
      const empId = resolveEmpId(ev);
      const machId = ev.mach ? machByCode.get(ev.mach.toUpperCase()) || null : null;

      let ts = new Date(toIstIso(ev.dt, ev.tm)).getTime();
      while (usedTs.has(ts)) ts += 1000;
      usedTs.add(ts);
      const completedIso = new Date(ts).toISOString();

      // 8a. production_lot_op_completions
      const { error: cErr } = await db.from('production_lot_op_completions').insert({
        production_lot_id: lot.id,
        activity_flow_node_id: node.id,
        work_center_id: node.work_center_id || null,
        employee_id: empId,
        good_qty: goodQty,
        scrap_qty: 0,
        completed_at: completedIso,
      });
      if (cErr) throw new Error(`Failed op completion for ${code}: ${cErr.message}`);
      opCompletionsCount++;

      // 8b. lot_card_signatures (requires employee_id and work_center_id)
      if (empId && node.work_center_id) {
        const entryKind = seq === 1 ? 'first_op' : 'operation';
        await signEntry({
          production_lot_id: lot.id,
          lot_number: lot.lot_number,
          entry_kind: entryKind,
          activity_flow_node_id: node.id,
          operation_label: node.label,
          work_center_id: node.work_center_id,
          employee_id: empId,
          kiosk_manager_id: null,
          attendance_record_id: null,
          production_card_id: null,
          production_op_card_id: null,
          machine_record_id: machId,
          component_record_id: B010_ID,
          good_qty: goodQty,
          scrap_qty: 0,
          signed_at: completedIso,
        });
        signaturesCount++;
      }

      // 8c. Raw material backflush on Machining (Op1 / AUTO)
      if (seq === 1 && ev.tran === 'IN' && !lotBackflushed) {
        const needKg = roundQty(Number(rmEdge.quantity) * goodQty);
        if (needKg > 0) {
          const { error: ledErr } = await db.from('inventory_ledger').insert({
            item_category: 'raw_material',
            master_record_id: rmEdge.child_element_id,
            lot_number: null,
            change_qty: -needKg,
            reason: 'backflush',
            reference_id: lot.id,
            note: `Dec 2026 B010 migration backflush (${lot.lot_number}, ${goodQty} pcs on ${ev.mach || 'AUTO'})`,
            created_at: completedIso,
          });
          if (ledErr) throw new Error(`Failed RM backflush for ${code}: ${ledErr.message}`);
          lotBackflushed = true;
          backflushCount++;
          backflushTotalKg = roundQty(backflushTotalKg + needKg);
        }
      }
    }

    // 8d. Finished goods receive for lots that reached ready_for_dispatch
    if (lot.status === 'ready_for_dispatch') {
      await receiveFinishedComponent(lot, `Dec 2026 B010 migration FG receive (${lot.lot_number})`);
      fgReceiveCount++;
      fgReceiveTotalQty += lotQty;
    }
  }

  // 8e. Ensure all operators who signed/completed ops are assigned to their respective work centers
  const wcPairs = new Map(); // empId -> Map(wcId -> count)
  for (const [, meta] of lotEventsMeta.entries()) {
    for (const ev of meta.completionEvents) {
      const empId = resolveEmpId(ev);
      const node = nodeBySeq.get(mapEventToSeq(ev));
      if (!empId || !node?.work_center_id) continue;
      if (!wcPairs.has(empId)) wcPairs.set(empId, new Map());
      const m = wcPairs.get(empId);
      m.set(node.work_center_id, (m.get(node.work_center_id) || 0) + 1);
    }
  }
  const { data: existingEwc } = await db
    .from('employee_work_centers')
    .select('employee_id, work_center_id, is_primary');
  const existingEwcSet = new Set((existingEwc || []).map((r) => `${r.employee_id}|${r.work_center_id}`));
  const hasPrimarySet = new Set((existingEwc || []).filter((r) => r.is_primary).map((r) => r.employee_id));
  const ewcToInsert = [];
  for (const [empId, wcMap] of wcPairs.entries()) {
    const sorted = [...wcMap.entries()].sort((a, b) => b[1] - a[1]);
    sorted.forEach(([wcId], idx) => {
      const key = `${empId}|${wcId}`;
      if (!existingEwcSet.has(key)) {
        ewcToInsert.push({
          employee_id: empId,
          work_center_id: wcId,
          is_primary: idx === 0 && !hasPrimarySet.has(empId),
        });
      }
    });
  }
  if (ewcToInsert.length) {
    const { error: ewcErr } = await db.from('employee_work_centers').insert(ewcToInsert);
    if (ewcErr) throw new Error(`Failed assigning employee_work_centers: ${ewcErr.message}`);
  }

  // 9. Re-sync RM inventory_stock from inventory_ledger
  const rmSynced = await syncStockFromLedger('raw_material', rmEdge.child_element_id, null);

  // 10. Spot-verify SHA-256 signature chains on migrated lots
  let verifiedChains = 0;
  let brokenChains = 0;
  for (const [code] of lotEventsMeta.entries()) {
    const lot = createdLotByCode.get(code);
    const check = await verifyLotSignatureChain(lot.id);
    if (check.ok) verifiedChains++;
    else brokenChains++;
  }

  console.log('\n=== Migration Complete ===');
  console.log(`Lots created:              ${lotEventsMeta.size} (skipped existing: ${skippedExisting}, skipped 0-qty: ${skippedZeroQty})`);
  console.log(`DIVIDE split links:        ${splitLinks}`);
  console.log(`Op/Inspection completions: ${opCompletionsCount}`);
  console.log(`Lot card signatures:       ${signaturesCount} (verified chains: ${verifiedChains}, broken: ${brokenChains})`);
  console.log(`RM backflush entries:      ${backflushCount} (-${backflushTotalKg} kgs of ${rmEdge.child_label})`);
  console.log(`RM current_stock now:      ${rmSynced?.current_stock} kgs`);
  console.log(`FG ready_for_dispatch:     ${fgReceiveCount} lots (+${fgReceiveTotalQty} pcs)`);
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
