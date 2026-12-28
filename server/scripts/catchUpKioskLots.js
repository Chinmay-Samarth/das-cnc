/**
 * Catch up lots made from the lot card kiosk / manual entry before backflush and
 * efficiency sync existed: posts the missing raw material backflush and rebuilds
 * employee efficiency (worker_efficiency_entries). The API also does this on start.
 *
 *   node scripts/catchUpKioskLots.js --dry-run
 *   node scripts/catchUpKioskLots.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('dotenv').config();

const { catchUpKioskBackflush } = require('../services/kioskLotCatchUp');
const { backfillKioskEfficiency } = require('../services/kioskEfficiencySync');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const bf = await catchUpKioskBackflush({ dryRun });
  console.log(`Kiosk / manual lots: ${bf.lots} (${bf.no_bom} without an active BOM)`);
  console.log(`${dryRun ? 'Would backflush' : 'Backflushed'} ${bf.posted.length} raw material line(s)`);
  for (const p of bf.posted) console.log(`  ${p.lot_number}  ${p.raw_material}  -${p.qty}`);
  if (bf.counted) console.log(`Skipped ${bf.counted} line(s) made before the month of the latest opening stock count`);
  if (bf.insufficient.length) {
    console.log(`Not enough stock for ${bf.insufficient.length} line(s):`);
    for (const p of bf.insufficient) console.log(`  ${p.lot_number}  ${p.raw_material}  need ${p.qty}, have ${p.available}`);
  }

  const eff = await backfillKioskEfficiency({ dryRun });
  console.log(`${dryRun ? 'Would update' : 'Updated'} efficiency for ${eff.days} employee work day(s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
