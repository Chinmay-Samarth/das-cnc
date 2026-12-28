/**
 * Rebuild employee efficiency (worker_efficiency_entries) from measured lot card
 * kiosk and manual entries already on lot_card_signatures.
 *
 *   node scripts/backfillKioskEfficiency.js --dry-run
 *   node scripts/backfillKioskEfficiency.js [--from 2026-12-01] [--to 2026-12-31]
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('dotenv').config();

const { backfillKioskEfficiency } = require('../services/kioskEfficiencySync');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] || null : null;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const result = await backfillKioskEfficiency({ from: arg('--from'), to: arg('--to'), dryRun });
  console.log(`${dryRun ? 'Dry-run: would update' : 'Updated'} ${result.days} employee work day(s)`);
  for (const r of result.results) {
    console.log(`  ${r.workDate}  employee ${r.employeeId}  wc ${r.workCenterId}${dryRun ? '' : `  ${r.efficiency_pct ?? '—'}%`}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
