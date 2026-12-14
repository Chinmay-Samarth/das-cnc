/**
 * Merge suppliers that are the same when spaces / case / punctuation are ignored.
 *
 *   node scripts/mergeDuplicateSuppliers.js --dry-run
 *   node scripts/mergeDuplicateSuppliers.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('dotenv').config();

const {
  mergeDuplicateSuppliersByCompactName,
} = require('../services/girnSupplierEngine');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const result = await mergeDuplicateSuppliersByCompactName({ dryRun });
  console.log(
    dryRun
      ? `Dry-run: ${result.groups} duplicate group(s)`
      : `Merged ${result.merged} supplier row(s) across ${result.groups} group(s)`
  );
  for (const group of result.details || result.merges || []) {
    if (group.keep) {
      console.log(
        `  keep "${group.keep.name}" (${group.keep.id}) ← ${(group.merge || [])
          .map((m) => `"${m.name}"`)
          .join(', ')}`
      );
    } else if (group.to) {
      console.log(`  "${group.from.name}" → "${group.to.name}"`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
