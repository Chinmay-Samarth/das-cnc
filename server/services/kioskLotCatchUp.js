const { getDb } = require('../lib/db');
const { loadBomEdges, enrichEdges } = require('./bomEngine');
const { syncStockFromLedger } = require('./backflushEngine');
const { emitInventoryUpdated } = require('../socket/emitter');
const { triggerReorderAlertEvaluation } = require('./reorderAlertEngine');
const { backfillKioskEfficiency } = require('./kioskEfficiencySync');

const supabase = getDb();

const CHUNK = 200;
const EFFICIENCY_BACKFILL_KEY = 'kiosk_efficiency_backfill_v1';

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function roundQty(value) {
  return Math.round(toNumber(value) * 10000) / 10000;
}

async function selectIn(table, columns, column, values, extra = (q) => q) {
  const out = [];
  const ids = [...new Set(values.filter(Boolean))];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await extra(supabase.from(table).select(columns).in(column, ids.slice(i, i + CHUNK)));
    if (error) throw error;
    out.push(...(data || []));
  }
  return out;
}

/** Lots minted by the kiosk or manual entry (first op, no production card), oldest first. */
async function loadKioskMintedLots() {
  const sigs = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase
      .from('lot_card_signatures')
      .select('production_lot_id, lot_number, good_qty, component_record_id, signed_at')
      .eq('entry_kind', 'first_op')
      .is('production_card_id', null)
      .is('voided_at', null)
      .order('signed_at', { ascending: true })
      .range(offset, offset + 999);
    if (error) throw error;
    sigs.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const lots = await selectIn('production_lots', 'id, lot_number, master_record_id', 'id', sigs.map((s) => s.production_lot_id));
  const lotById = Object.fromEntries(lots.map((l) => [l.id, l]));
  return sigs
    .filter((s) => lotById[s.production_lot_id] && toNumber(s.good_qty) > 0)
    .map((s) => ({
      lot_id: s.production_lot_id,
      lot_number: lotById[s.production_lot_id].lot_number || s.lot_number,
      component_id: s.component_record_id || lotById[s.production_lot_id].master_record_id,
      good: toNumber(s.good_qty),
      signed_at: s.signed_at,
    }));
}

async function activeBomVersionIds(componentIds) {
  const rows = await selectIn('bom_versions', 'id, master_record_id', 'master_record_id', componentIds, (q) =>
    q.eq('status', 'active')
  );
  return Object.fromEntries(rows.map((r) => [r.master_record_id, r.id]));
}

async function rmEdgesFor(bomVersionId, componentId) {
  const edges = await enrichEdges(await loadBomEdges(bomVersionId));
  return (edges || []).filter((e) => e.child_slug === 'raw-material' && e.parent_element_id === componentId);
}

async function unlottedBalance(rmId) {
  const { data, error } = await supabase
    .from('inventory_ledger')
    .select('change_qty')
    .eq('item_category', 'raw_material')
    .eq('master_record_id', rmId)
    .is('lot_number', null);
  if (error) throw error;
  return roundQty((data || []).reduce((s, e) => s + toNumber(e.change_qty), 0));
}

/** Latest raw material opening stock count per item. */
async function latestOpeningAt(rmIds) {
  const rows = await selectIn('inventory_ledger', 'master_record_id, created_at', 'master_record_id', rmIds, (q) =>
    q.eq('item_category', 'raw_material').eq('reason', 'opening_stock').is('lot_number', null)
  );
  const out = {};
  for (const r of rows) {
    const t = new Date(r.created_at).getTime();
    if (!(out[r.master_record_id] >= t)) out[r.master_record_id] = t;
  }
  return out;
}

/**
 * Post the raw material backflush that kiosk / manual lots made before backflush existed never got.
 * Idempotent per (lot, raw material). A raw material whose opening stock was counted after the
 * lot was made is skipped: the count already reflects that consumption.
 * Entries that would take stock below zero are left for a later run.
 */
async function catchUpKioskBackflush({ dryRun = false } = {}) {
  const lots = await loadKioskMintedLots();
  if (!lots.length) return { lots: 0, posted: [], counted: 0, insufficient: [], no_bom: 0 };

  const done = new Set(
    (
      await selectIn('inventory_ledger', 'reference_id, master_record_id', 'reference_id', lots.map((l) => l.lot_id), (q) =>
        q.eq('reason', 'backflush')
      )
    ).map((r) => `${r.reference_id}|${r.master_record_id}`)
  );

  const bomByComponent = await activeBomVersionIds(lots.map((l) => l.component_id));
  const edgeCache = {};
  const plan = [];
  let noBom = 0;
  for (const lot of lots) {
    const bomId = bomByComponent[lot.component_id];
    if (!bomId) {
      noBom += 1;
      continue;
    }
    const key = `${bomId}|${lot.component_id}`;
    edgeCache[key] = edgeCache[key] || (await rmEdgesFor(bomId, lot.component_id));
    for (const edge of edgeCache[key]) {
      const need = roundQty(toNumber(edge.quantity) * lot.good);
      if (need <= 0 || done.has(`${lot.lot_id}|${edge.child_element_id}`)) continue;
      plan.push({ lot, rm_id: edge.child_element_id, rm_label: edge.child_label || null, need });
    }
  }

  const openingAt = await latestOpeningAt(plan.map((p) => p.rm_id));
  const balance = {};
  const posted = [];
  const insufficient = [];
  let counted = 0;
  for (const p of plan) {
    if (openingAt[p.rm_id] >= new Date(p.lot.signed_at).getTime()) {
      counted += 1;
      continue;
    }
    if (balance[p.rm_id] == null) balance[p.rm_id] = await unlottedBalance(p.rm_id);
    const line = { lot_number: p.lot.lot_number, raw_material: p.rm_label || p.rm_id, qty: p.need };
    if (balance[p.rm_id] < p.need) {
      insufficient.push({ ...line, available: balance[p.rm_id] });
      continue;
    }
    if (!dryRun) {
      const { error } = await supabase.from('inventory_ledger').insert({
        item_category: 'raw_material',
        master_record_id: p.rm_id,
        lot_number: null,
        change_qty: -p.need,
        reason: 'backflush',
        reference_id: p.lot.lot_id,
        note: `Backflush lot ${p.lot.lot_number}`,
        created_at: p.lot.signed_at,
      });
      if (error) throw error;
    }
    balance[p.rm_id] = roundQty(balance[p.rm_id] - p.need);
    posted.push({ ...line, rm_id: p.rm_id });
  }

  if (!dryRun && posted.length) {
    for (const rmId of new Set(posted.map((p) => p.rm_id))) {
      const synced = await syncStockFromLedger('raw_material', rmId, null);
      try {
        emitInventoryUpdated({
          action: 'backflush',
          stockId: synced?.id || null,
          itemCategory: 'raw_material',
          masterRecordId: rmId,
          item_category: 'raw_material',
          master_record_id: rmId,
          lot_number: null,
        });
      } catch {
        /* socket optional */
      }
    }
    triggerReorderAlertEvaluation();
  }

  return { lots: lots.length, posted, counted, insufficient, no_bom: noBom };
}

async function efficiencyBackfillDone() {
  const { data, error } = await supabase.from('sync_state').select('value').eq('key', EFFICIENCY_BACKFILL_KEY).maybeSingle();
  if (error) throw error;
  return Boolean(data?.value);
}

/** Startup catch-up: missing backflush every run; efficiency history once. */
async function runKioskCatchUp() {
  const backflush = await catchUpKioskBackflush();
  if (backflush.posted.length || backflush.insufficient.length) {
    console.log(
      `[kiosk-catchup] backflushed ${backflush.posted.length} line(s); ${backflush.insufficient.length} waiting on raw material stock`
    );
  }
  if (!(await efficiencyBackfillDone())) {
    const eff = await backfillKioskEfficiency();
    const now = new Date().toISOString();
    const { error } = await supabase
      .from('sync_state')
      .upsert({ key: EFFICIENCY_BACKFILL_KEY, value: now, updated_at: now }, { onConflict: 'key' });
    if (error) throw error;
    console.log(`[kiosk-catchup] efficiency rebuilt for ${eff.days} employee work day(s)`);
  }
}

module.exports = {
  catchUpKioskBackflush,
  runKioskCatchUp,
};
