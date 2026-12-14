/**
 * Reset register_serial on all invoices and recalibrate from original filename.
 *
 * Sources (first match wins):
 *  1. import_filename (folder / upload metadata)
 *  2. file_url basename with optional leading "{timestamp}_" stripped
 *     e.g. 1797071826002_Y92.jpg → Y92.jpg → Y92
 *
 * Usage (from server/):
 *   node scripts/recalibrateInvoiceSerials.js
 *   node scripts/recalibrateInvoiceSerials.js --dry-run
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('dotenv').config();

const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const {
  parseRegisterSerialFromFilename,
} = require('../services/invoiceFolderImportEngine');

const dryRun = process.argv.includes('--dry-run');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

function originalNameFromFileUrl(fileUrl) {
  if (!fileUrl) return '';
  let base = '';
  try {
    base = path.basename(new URL(fileUrl).pathname);
  } catch {
    base = path.basename(String(fileUrl).split('?')[0]);
  }
  // Storage key: invoices/{timestamp}_{original}
  const decoded = decodeURIComponent(base);
  const stripped = decoded.replace(/^\d+_/, '');
  return stripped || decoded;
}

function resolveOriginalFilename(row) {
  const fromImport = String(row.import_filename || '').trim();
  if (fromImport) return fromImport;
  return originalNameFromFileUrl(row.file_url);
}

async function fetchAllInvoices() {
  const pageSize = 500;
  let from = 0;
  const all = [];
  for (;;) {
    const { data, error } = await supabase
      .from('invoices')
      .select(
        'id, register_serial, import_filename, import_source, file_url, status, review_status'
      )
      .order('created_at', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const batch = data || [];
    all.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing');
  }

  const rows = await fetchAllInvoices();
  console.log(`Loaded ${rows.length} invoices${dryRun ? ' (dry-run)' : ''}`);

  const plan = [];
  const used = new Map(); // serial → invoice id
  let parsed = 0;
  let unparsed = 0;
  let skippedCancelled = 0;

  for (const row of rows) {
    const status = String(row.status || '').toLowerCase();
    const review = String(row.review_status || '').toLowerCase();
    if (status === 'cancelled' || review === 'superseded') {
      skippedCancelled += 1;
      plan.push({
        id: row.id,
        action: 'clear',
        from: row.register_serial,
        to: null,
        reason: 'cancelled_or_superseded',
        filename: resolveOriginalFilename(row),
      });
      continue;
    }

    const filename = resolveOriginalFilename(row);
    const result = parseRegisterSerialFromFilename(filename);
    if (!result.ok) {
      unparsed += 1;
      plan.push({
        id: row.id,
        action: 'clear',
        from: row.register_serial,
        to: null,
        reason: result.reason,
        filename,
      });
      continue;
    }

    parsed += 1;
    const serial = result.serial;
    if (used.has(serial)) {
      plan.push({
        id: row.id,
        action: 'conflict_clear',
        from: row.register_serial,
        to: null,
        reason: `duplicate_of_${used.get(serial)}`,
        filename,
        serial,
      });
      continue;
    }
    used.set(serial, row.id);
    plan.push({
      id: row.id,
      action: 'set',
      from: row.register_serial,
      to: serial,
      reason: 'from_filename',
      filename,
      serial,
    });
  }

  console.log(
    `Plan: set=${plan.filter((p) => p.action === 'set').length} clear=${
      plan.filter((p) => p.action !== 'set').length
    } parsed=${parsed} unparsed=${unparsed} skippedCancelled=${skippedCancelled}`
  );

  // Show a sample of changes
  plan
    .filter((p) => p.action === 'set' && p.from !== p.to)
    .slice(0, 15)
    .forEach((p) => {
      console.log(`  ${p.from || '—'} → ${p.to}  (${p.filename})`);
    });
  const conflicts = plan.filter((p) => p.action === 'conflict_clear');
  if (conflicts.length) {
    console.log(`Conflicts (left cleared): ${conflicts.length}`);
    conflicts.slice(0, 10).forEach((p) => {
      console.log(`  ${p.filename} wanted ${p.serial} but ${p.reason}`);
    });
  }

  if (dryRun) {
    console.log('Dry-run only — no updates written.');
    return;
  }

  // Pass 1: clear every serial to avoid transient collisions while rewriting.
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100).map((r) => r.id);
    const { error } = await supabase
      .from('invoices')
      .update({ register_serial: null })
      .in('id', chunk);
    if (error) throw error;
  }
  console.log('Cleared all register_serial values.');

  // Pass 2: apply new serials + backfill import_filename when missing.
  let updated = 0;
  for (const p of plan) {
    if (p.action !== 'set') continue;
    const patch = { register_serial: p.to };
    const row = rows.find((r) => r.id === p.id);
    if (row && !row.import_filename && p.filename) {
      patch.import_filename = p.filename;
    }
    const { error } = await supabase.from('invoices').update(patch).eq('id', p.id);
    if (error) throw error;
    updated += 1;
  }

  console.log(`Updated ${updated} invoices with filename-based register_serial.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
