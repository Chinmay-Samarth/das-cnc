/**
 * Collapse near-duplicate Tally ledger_name values on suppliers/customers
 * (case / spaces / punctuation ignored).
 *
 *   node scripts/mergeDuplicateLedgerNames.js --dry-run
 *   node scripts/mergeDuplicateLedgerNames.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('dotenv').config();

const { mergeDuplicateLedgerNames } = require('../services/tallyLedgerMatch');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const result = await mergeDuplicateLedgerNames({ dryRun });
  console.log(
    dryRun
      ? `Dry-run: ${result.supplierGroups} supplier ledger group(s), ${result.customerGroups} customer ledger group(s)`
      : `Updated ledger names: ${result.supplierGroups} supplier group(s), ${result.customerGroups} customer group(s)`
  );
  for (const group of result.suppliers || []) {
    console.log(`  [supplier] keep "${group.keep}" ← ${group.from.map((n) => `"${n}"`).join(', ')}`);
  }
  for (const group of result.customers || []) {
    console.log(`  [customer] keep "${group.keep}" ← ${group.from.map((n) => `"${n}"`).join(', ')}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
