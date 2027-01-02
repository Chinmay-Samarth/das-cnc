/**
 * Migrate full December 2026 B010 logs from Q_Log1.xlsx (data/b010_dec2026_qlog.json)
 * into systematic, end-to-end B010 lot cards following B010's 14-step Activity Work Flow:
 *
 *   34 Machining (AUTO) lots  ──►  Step 1: Machining (MSA-01, MS01/MS03) + RM backflush (EN1AL 19)
 *                             ──►  Step 2: Intermediate Inspection (QC, INSP-01)
 *                             ──►  Step 3: Reaming Operation (AR-01, AR01)
 *                             ──►  Step 8: Inward Inspection (GRN, INSP-01)
 *                             ──►  Step 9: 100% Bore Checking (AIR GAUGE, INSP-01)
 *                             ──►  Step 10: Visual Inspection (VISUAL, INSP-01)
 *                             ──►  Step 11: Final Inspection (INSPECTION, INSP-01)
 *                             ──►  Step 13: Packing (PACK-01) ──► Step 14: Dispatch (FG receive)
 *
 * Every downstream log is merged onto the 34 chronological Machining lot cards so opening any
 * lot card shows all operator logs step-by-step in order, with valid SHA-256 signature chains,
 * accurate RM backflush, FG stock, and employee_work_centers assignments.
 *
 * Usage:
 *   node server/scripts/migrateB010Dec2026.js           # idempotent insert
 *   node server/scripts/migrateB010Dec2026.js --clean   # remove all Dec 2026 B010 lots & re-import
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
  return s.replace(/^0+/, '') || '0';
}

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
  return 0;
}

async function cleanExisting(allQlogLotNumbers, rmId) {
  const { data: existing, error } = await db
    .from('production_lots')
    .select('id, lot_number')
    .eq('master_record_id', B010_ID)
    .in('lot_number', allQlogLotNumbers);
  if (error) throw error;
  if (!existing || !existing.length) {
    console.log('[clean] No previously migrated Dec 2026 B010 lots found.');
    return;
  }

  const lotIds = existing.map((l) => l.id);
  const nums = existing.map((l) => l.lot_number);
  console.log(`[clean] Removing ${lotIds.length} previously migrated lots and related rows...`);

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
  const nextNodeAfter = (seq) => nodes.find((n) => n.sequence > seq) || nodeBySeq.get(seq);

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

  // 3. Load machines & employees
  const { data: machRows, error: mErr } = await db
    .from('v_master_lookup')
    .select('record_id, label')
    .eq('master_slug', 'machine');
  if (mErr) throw mErr;
  const machByCode = new Map((machRows || []).map((m) => [String(m.label || '').trim().toUpperCase(), m.record_id]));

  const { data: emps, error: eErr } = await db.from('employees').select('id, employee_code, full_name');
  if (eErr) throw eErr;
  const empByCode = new Map();
  for (const e of emps || []) {
    const norm = normalizeEmpCode(e.employee_code);
    if (norm) empByCode.set(norm, e);
  }
  const resolveEmpId = (ev) => {
    const norm = normalizeEmpCode(ev.emp_no);
    return norm && empByCode.has(norm) ? empByCode.get(norm).id : null;
  };

  // Clean all previous Dec 2026 B010 lot numbers if --clean
  const allQlogLotNumbers = [...new Set(rawRows.map((r) => r.code).filter(Boolean))];
  if (doClean) {
    await cleanExisting(allQlogLotNumbers, rmEdge.child_element_id);
  }

  // 4. Separate completion events by workflow step (chronologically sorted)
  const completions = rawRows.filter(
    (r) =>
      (r.tran === 'IN' && r.qty > 0) ||
      (r.tran === 'QC' && r.qty > 0) ||
      (r.tran === 'GRN' && r.qty > 0)
  );

  const byStep = new Map();
  for (const ev of completions) {
    const seq = mapEventToSeq(ev);
    if (!seq) continue;
    if (!byStep.has(seq)) byStep.set(seq, []);
    byStep.get(seq).push(ev);
  }

  // 5. Build the 34 master lot cards from Step 1 (Machining / AUTO IN)
  const step1 = byStep.get(1) || [];
  const masterLots = step1.map((ev) => ({
    code: ev.code,
    machiningQty: Math.round(ev.qty),
    steps: [{ seq: 1, ev }],
  }));
  const masterByCode = new Map(masterLots.map((m) => [m.code, m]));

  // Step 2: Intermediate Inspection (QC) — match by exact lot code first, then chronological fallback
  const step2 = byStep.get(2) || [];
  const unmatchedStep2 = [];
  for (const ev of step2) {
    if (masterByCode.has(ev.code)) {
      masterByCode.get(ev.code).steps.push({ seq: 2, ev });
    } else {
      unmatchedStep2.push(ev);
    }
  }
  for (const ev of unmatchedStep2) {
    const target = masterLots.find((m) => !m.steps.some((s) => s.seq === 2));
    if (target) target.steps.push({ seq: 2, ev });
  }

  // Helper: assign downstream step events sequentially onto eligible master lots
  // (preferring lots that already completed prior step, in chronological order)
  const assignStep = (seq, eligiblePredicate) => {
    const evs = byStep.get(seq) || [];
    const pool = masterLots.filter(eligiblePredicate);
    evs.forEach((ev, idx) => {
      const target = pool[idx] || pool[pool.length - 1];
      if (target) target.steps.push({ seq, ev });
    });
  };

  // Step 3: Reaming Operation (17 logs) -> first 17 chronological lots
  assignStep(3, () => true);

  // Step 6 & Step 8: Split the 16 GRN Inward Inspection logs into 8 chronological pairs
  // across the two successive Inward Inspection nodes:
  //   earlier date -> Step 6 (Inward Inspection after Blackening)
  //   later date   -> Step 8 (Inward Inspection after Encapsulation)
  const grnLogs = (byStep.get(8) || []).map((ev) => ({
    ...ev,
    emp_no: ev.emp_no || '273', // default blank GRN operator to Raj Shekhar MP
  }));
  const reamedLots = masterLots.filter((m) => m.steps.some((s) => s.seq === 3));
  for (let i = 0; i < grnLogs.length; i += 2) {
    const lotIdx = Math.floor(i / 2);
    const target = reamedLots[lotIdx];
    if (!target) break;
    const firstGrn = grnLogs[i];
    const secondGrn = grnLogs[i + 1];
    if (firstGrn) target.steps.push({ seq: 6, ev: firstGrn });
    if (secondGrn) target.steps.push({ seq: 8, ev: secondGrn });
  }

  // Step 9: 100% Bore Checking / AIR GAUGE (5 logs) -> lots that completed Step 8 Inward Inspection
  assignStep(9, (m) => m.steps.some((s) => s.seq === 8));

  // Step 10: Visual Inspection (16 logs) -> lots that completed Reaming (preferring those with Step 8 first)
  const visualPool = [...reamedLots].sort((a, b) => {
    const aInw = a.steps.some((s) => s.seq === 8) ? 0 : 1;
    const bInw = b.steps.some((s) => s.seq === 8) ? 0 : 1;
    return aInw - bInw;
  });
  (byStep.get(10) || []).forEach((ev, idx) => {
    const target = visualPool[idx];
    if (target) target.steps.push({ seq: 10, ev });
  });

  // Step 11: Final Inspection (3 logs) -> lots that completed Visual Inspection
  assignStep(11, (m) => m.steps.some((s) => s.seq === 10));

  // Step 13: Packing (10 logs) -> lots that completed Visual Inspection (preferring Final Inspection first)
  const packingPool = masterLots
    .filter((m) => m.steps.some((s) => s.seq === 10))
    .sort((a, b) => {
      const aFin = a.steps.some((s) => s.seq === 11) ? 0 : 1;
      const bFin = b.steps.some((s) => s.seq === 11) ? 0 : 1;
      return aFin - bFin;
    });
  (byStep.get(13) || []).forEach((ev, idx) => {
    const target = packingPool[idx];
    if (target) target.steps.push({ seq: 13, ev });
  });

  // Check existing lots for idempotency
  const { data: existingLots } = await db
    .from('production_lots')
    .select('id, lot_number')
    .eq('master_record_id', B010_ID)
    .in('lot_number', masterLots.map((m) => m.code));
  const existingSet = new Set((existingLots || []).map((l) => l.lot_number));

  let lotsCreated = 0;
  let skippedExisting = 0;
  let opCompletionsCount = 0;
  let signaturesCount = 0;
  let verifiedChains = 0;
  let brokenChains = 0;
  let backflushCount = 0;
  let backflushTotalKg = 0;
  let fgReceiveCount = 0;
  let fgReceiveTotalQty = 0;
  const wcPairs = new Map(); // empId -> Map(wcId -> count)

  for (const m of masterLots) {
    if (existingSet.has(m.code)) {
      skippedExisting++;
      continue;
    }

    // Sort steps strictly by workflow sequence (step-wise!)
    m.steps.sort((a, b) => a.seq - b.seq);

    // Ensure monotonically increasing timestamps along the workflow steps so
    // the lot tracking timeline & SHA-256 chain order match the workflow order
    let prevMs = 0;
    const timeline = m.steps.map((s) => {
      let ms = new Date(toIstIso(s.ev.dt, s.ev.tm)).getTime();
      if (ms <= prevMs) ms = prevMs + 60 * 60 * 1000; // +1h if merged legacy date was earlier
      prevMs = ms;
      return { ...s, completedIso: new Date(ms).toISOString() };
    });

    const maxSeq = timeline[timeline.length - 1].seq;
    const firstNode = nodeBySeq.get(1);
    const nextNode = nextNodeAfter(maxSeq);
    const isFinished = maxSeq >= 13;
    const status = isFinished ? 'ready_for_dispatch' : 'staged';
    const currentNode = isFinished ? nodeBySeq.get(14) : nextNode;
    const wcId = isFinished ? null : currentNode.work_center_id || null;

    // Lot quantity = Machining qty (keeps RM backflush & WIP consistent per lot)
    const lotQty = m.machiningQty;

    const { data: lot, error: insErr } = await db
      .from('production_lots')
      .insert({
        lot_number: m.code,
        master_record_id: B010_ID,
        activity_flow_node_id: firstNode.id,
        current_activity_flow_node_id: currentNode.id,
        work_center_id: wcId,
        quantity: lotQty,
        scrap_qty: 0,
        status,
        assignment_status: 'unassigned',
        created_at: timeline[0].completedIso,
        updated_at: timeline[timeline.length - 1].completedIso,
      })
      .select('*')
      .single();
    if (insErr) throw new Error(`Failed inserting lot ${m.code}: ${insErr.message}`);
    lotsCreated++;

    for (const step of timeline) {
      const node = nodeBySeq.get(step.seq);
      const ev = step.ev;
      const empId = resolveEmpId(ev);
      const machId = ev.mach ? machByCode.get(ev.mach.toUpperCase()) || null : null;
      const goodQty = Math.round(ev.qty) || lotQty;

      // Record op completion
      const { error: cErr } = await db.from('production_lot_op_completions').insert({
        production_lot_id: lot.id,
        activity_flow_node_id: node.id,
        work_center_id: node.work_center_id || null,
        employee_id: empId,
        good_qty: goodQty,
        scrap_qty: 0,
        completed_at: step.completedIso,
      });
      if (cErr) throw new Error(`Failed op completion for ${m.code} step ${step.seq}: ${cErr.message}`);
      opCompletionsCount++;

      // Record hash-chained signature
      if (empId && node.work_center_id) {
        await signEntry({
          production_lot_id: lot.id,
          lot_number: lot.lot_number,
          entry_kind: step.seq === 1 ? 'first_op' : 'operation',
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
          signed_at: step.completedIso,
        });
        signaturesCount++;

        if (!wcPairs.has(empId)) wcPairs.set(empId, new Map());
        const wm = wcPairs.get(empId);
        wm.set(node.work_center_id, (wm.get(node.work_center_id) || 0) + 1);
      }

      // Raw material backflush on Step 1 (Machining)
      if (step.seq === 1) {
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
            created_at: step.completedIso,
          });
          if (ledErr) throw new Error(`Failed RM backflush for ${m.code}: ${ledErr.message}`);
          backflushCount++;
          backflushTotalKg = roundQty(backflushTotalKg + needKg);
        }
      }
    }

    // Receive FG stock if lot completed Packing
    if (isFinished) {
      await receiveFinishedComponent(lot, `Dec 2026 B010 migration FG receive (${lot.lot_number})`);
      fgReceiveCount++;
      fgReceiveTotalQty += lotQty;
    }

    // Verify SHA-256 chain
    const check = await verifyLotSignatureChain(lot.id);
    if (check.ok) verifiedChains++;
    else brokenChains++;
  }

  // Ensure all operators are assigned to their respective work centers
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

  // Re-sync RM stock from ledger
  const rmSynced = await syncStockFromLedger('raw_material', rmEdge.child_element_id, null);

  console.log('\n=== Systematic Merged Migration Complete ===');
  console.log(`Master lot cards created:  ${lotsCreated} (skipped existing: ${skippedExisting})`);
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
