/**
 * Compare the local database + file store against Supabase after a restore.
 *
 *   node scripts/migrate/verifyMigration.js            # strict: any row-count drift fails
 *   node scripts/migrate/verifyMigration.js --allow-drift
 *
 * --allow-drift is for rehearsals while production is still writing to Supabase.
 * On cutover night the API is stopped, so counts must match exactly.
 *
 * Checks:
 *   1. Exact row count of every table/view, Supabase vs local (via PostgREST)
 *   2. Files per bucket on disk vs the copyStorage.js manifest
 *   3. Every local /api/media/file/ link in the main file columns points at a real file
 *   4. Query features the app relies on: FK-hint embeds, count: 'exact', .range(),
 *      upsert with onConflict, maybeSingle
 *
 * Needs SUPABASE_URL, SUPABASE_SERVICE_KEY, PGRST_URL, PGRST_JWT_SECRET, STORAGE_ROOT.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { createSupabaseDb, createLocalDb } = require('../../lib/db');
const { storageRoot, parseLocalFileUrl, localFilePath } = require('../../lib/storage');

const ALLOW_DRIFT = process.argv.includes('--allow-drift');

const FILE_COLUMNS = [
  ['invoices', 'file_url'],
  ['purchase_orders', 'pdf_url'],
  ['sales_invoices', 'file_url'],
  ['suppliers', 'iso_certificate_url'],
  ['girn_inspection_documents', 'file_url'],
  ['employees', 'img_url'],
];

let failures = 0;
function fail(msg) {
  failures++;
  console.log(`  FAIL  ${msg}`);
}
function ok(msg) {
  console.log(`  ok    ${msg}`);
}

async function localRelations() {
  const base = String(process.env.PGRST_URL || 'http://127.0.0.1:3010').replace(/\/+$/, '');
  const token = jwt.sign({ role: 'dascnc_app' }, process.env.PGRST_JWT_SECRET, { expiresIn: 600 });
  const res = await fetch(`${base}/`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`PostgREST ${base} returned ${res.status}; is DasCncPostgrest running?`);
  const spec = await res.json();
  return Object.keys(spec.definitions || {}).sort();
}

async function countRows(db, table) {
  const { count, error } = await db.from(table).select('*', { count: 'exact', head: true });
  if (error) return { error: error.message };
  return { count };
}

async function checkRowCounts(cloud, local) {
  console.log('\n1. Row counts (Supabase vs local)');
  const relations = await localRelations();
  let drift = 0;
  for (const table of relations) {
    // Local-only bookkeeping written by apply-migrations.ps1; Supabase never had it
    if (table === 'schema_migrations') continue;
    const [a, b] = await Promise.all([countRows(cloud, table), countRows(local, table)]);
    if (a.error || b.error) {
      fail(`${table}: ${a.error ? `supabase: ${a.error}` : ''} ${b.error ? `local: ${b.error}` : ''}`.trim());
      continue;
    }
    if (a.count === b.count) continue;
    drift++;
    const line = `${table}: supabase ${a.count}, local ${b.count}`;
    if (ALLOW_DRIFT) console.log(`  drift ${line}`);
    else fail(line);
  }
  ok(`${relations.length} tables/views compared, ${drift} with different counts`);
}

function countFiles(dir) {
  let n = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) n += countFiles(full);
    else if (!entry.name.endsWith('.part')) n++;
  }
  return n;
}

function checkFiles() {
  console.log('\n2. Files on disk vs copyStorage manifest');
  const manifestPath = path.join(storageRoot(), '_copy_manifest.json');
  if (!fs.existsSync(manifestPath)) {
    fail(`no manifest at ${manifestPath}; run copyStorage.js first`);
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const b of manifest.buckets) {
    const onDisk = countFiles(path.join(storageRoot(), b.bucket));
    if (onDisk >= b.objects && !b.failed) ok(`${b.bucket}: ${onDisk} file(s) on disk, ${b.objects} in Supabase`);
    else fail(`${b.bucket}: ${onDisk} on disk, ${b.objects} in Supabase, ${b.failed} failed downloads`);
  }
}

async function checkLinks(local) {
  console.log('\n3. Stored links resolve to files');
  for (const [table, column] of FILE_COLUMNS) {
    const { data, error } = await local.from(table).select(column).not(column, 'is', null).limit(50000);
    if (error) {
      console.log(`  skip  ${table}.${column}: ${error.message}`);
      continue;
    }
    let localLinks = 0;
    let supabaseLinks = 0;
    const missing = [];
    for (const row of data) {
      const url = row[column];
      if (!url) continue;
      if (/supabase\.co\/storage\//.test(url)) {
        supabaseLinks++;
        continue;
      }
      const parsed = parseLocalFileUrl(url);
      if (!parsed) continue;
      localLinks++;
      let exists = false;
      try {
        exists = fs.existsSync(localFilePath(parsed.bucket, parsed.objectPath));
      } catch {
        exists = false;
      }
      if (!exists) missing.push(url);
    }
    if (supabaseLinks) fail(`${table}.${column}: ${supabaseLinks} link(s) still point at Supabase; run rewriteStorageUrls.sql`);
    if (missing.length) {
      fail(`${table}.${column}: ${missing.length} of ${localLinks} file(s) missing on disk`);
      missing.slice(0, 5).forEach((u) => console.log(`        ${u}`));
    } else {
      ok(`${table}.${column}: ${localLinks} link(s), all present`);
    }
  }
}

async function checkQueryFeatures(local) {
  console.log('\n4. Query features used by the app');

  const embed = await local
    .from('attendance_records')
    .select('id, shift_date, employees!attendance_records_employee_id_fkey(employee_code)')
    .order('shift_date', { ascending: false })
    .limit(5);
  if (embed.error) fail(`FK-hint embed: ${embed.error.message}`);
  else ok(`FK-hint embed attendance_records -> employees (${embed.data.length} rows)`);

  const ranged = await local
    .from('employees')
    .select('id', { count: 'exact' })
    .order('id', { ascending: true })
    .range(0, 9);
  if (ranged.error) fail(`count exact + range: ${ranged.error.message}`);
  else ok(`count exact + range: ${ranged.data.length} rows of ${ranged.count}`);

  const key = '_verify_migration';
  const now = new Date().toISOString();
  const up1 = await local.from('sync_state').upsert({ key, value: now, updated_at: now }, { onConflict: 'key' });
  const up2 = await local.from('sync_state').upsert({ key, value: 'again', updated_at: now }, { onConflict: 'key' });
  const readBack = await local.from('sync_state').select('value').eq('key', key).maybeSingle();
  await local.from('sync_state').delete().eq('key', key);
  if (up1.error || up2.error || readBack.error) {
    fail(`upsert onConflict: ${(up1.error || up2.error || readBack.error).message}`);
  } else if (readBack.data?.value !== 'again') {
    fail(`upsert onConflict: expected "again", got ${JSON.stringify(readBack.data)}`);
  } else {
    ok('upsert onConflict + maybeSingle + delete');
  }
}

async function main() {
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'PGRST_JWT_SECRET']) {
    if (!process.env[name]) throw new Error(`${name} must be set in server/.env`);
  }
  const cloud = createSupabaseDb();
  const local = createLocalDb();

  await checkRowCounts(cloud, local);
  checkFiles();
  await checkLinks(local);
  await checkQueryFeatures(local);

  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
