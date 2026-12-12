/**
 * Copy every object from every Supabase Storage bucket into STORAGE_ROOT.
 *
 * Resumable and safe to re-run (used again for the delta copy on cutover night):
 * a file is skipped when the local copy has the same size and is not older than
 * the object's updated_at. Writes a manifest with per-bucket counts that
 * verifyMigration.js compares against the disk.
 *
 *   node scripts/migrate/copyStorage.js                 # all buckets
 *   node scripts/migrate/copyStorage.js invoices photos # only these
 *   node scripts/migrate/copyStorage.js --dry-run       # list and size only
 *
 * Needs SUPABASE_URL, SUPABASE_SERVICE_KEY and STORAGE_ROOT in server/.env.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const fsp = require('fs/promises');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { storageRoot, normalizeObjectPath, BUCKETS } = require('../../lib/storage');

const CONCURRENCY = 6;
const PAGE = 1000;
const MAX_ATTEMPTS = 4;
const DRY_RUN = process.argv.includes('--dry-run');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

function diskPath(bucket, objectPath) {
  const bucketDir = path.join(storageRoot(), bucket);
  const full = path.resolve(bucketDir, ...normalizeObjectPath(objectPath).split('/'));
  if (!full.startsWith(bucketDir + path.sep)) throw new Error(`Unsafe object path: ${objectPath}`);
  return full;
}

/** Depth-first listing; Supabase returns folders as entries with id === null. */
async function listAll(bucket, prefix = '') {
  const files = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .list(prefix, { limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw new Error(`list ${bucket}/${prefix}: ${error.message}`);
    for (const entry of data || []) {
      const full = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        files.push(...(await listAll(bucket, full)));
      } else if (entry.name !== '.emptyFolderPlaceholder') {
        files.push({
          path: full,
          size: Number(entry.metadata?.size ?? -1),
          updatedAt: entry.updated_at ? new Date(entry.updated_at) : null,
        });
      }
    }
    if (!data || data.length < PAGE) break;
  }
  return files;
}

async function isUpToDate(target, obj) {
  try {
    const st = await fsp.stat(target);
    if (obj.size >= 0 && st.size !== obj.size) return false;
    if (obj.updatedAt && st.mtime < obj.updatedAt) return false;
    return true;
  } catch {
    return false;
  }
}

async function download(bucket, obj, target) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const { data, error } = await supabase.storage.from(bucket).download(obj.path);
      if (error) throw new Error(error.message || String(error));
      const buffer = Buffer.from(await data.arrayBuffer());
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.part`;
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, target);
      if (obj.updatedAt) await fsp.utimes(target, obj.updatedAt, obj.updatedAt);
      return buffer.length;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastErr;
}

async function runPool(items, worker) {
  let next = 0;
  async function lane() {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, lane));
}

async function copyBucket(bucket) {
  console.log(`\n[${bucket}] listing...`);
  const objects = await listAll(bucket);
  console.log(`[${bucket}] ${objects.length} object(s)`);

  const stats = { bucket, objects: objects.length, downloaded: 0, skipped: 0, failed: [], bytes: 0 };
  if (DRY_RUN) {
    const totalBytes = objects.reduce((sum, o) => sum + Math.max(o.size, 0), 0);
    console.log(`[${bucket}] dry run: ${(totalBytes / 1024 / 1024).toFixed(1)} MB would be copied`);
    return stats;
  }
  let done = 0;
  await runPool(objects, async (obj) => {
    try {
      const target = diskPath(bucket, obj.path);
      if (await isUpToDate(target, obj)) {
        stats.skipped++;
      } else {
        stats.bytes += await download(bucket, obj, target);
        stats.downloaded++;
      }
    } catch (err) {
      stats.failed.push({ path: obj.path, error: err.message });
    }
    done++;
    if (done % 200 === 0 || done === objects.length) {
      console.log(`[${bucket}] ${done}/${objects.length}  new ${stats.downloaded}  skipped ${stats.skipped}  failed ${stats.failed.length}`);
    }
  });
  return stats;
}

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in server/.env');
  }
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) throw new Error(`listBuckets: ${error.message}`);

  const wanted = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const selected = (buckets || [])
    .map((b) => b.name)
    .filter((name) => !wanted.length || wanted.includes(name));

  console.log(`Storage root: ${storageRoot()}`);
  console.log(`Buckets: ${selected.join(', ') || '(none)'}`);

  const unserved = selected.filter((b) => !BUCKETS.has(b));
  if (unserved.length) {
    console.warn(
      `\nNote: ${unserved.join(', ')} not in the served bucket list. ` +
        `Add STORAGE_EXTRA_BUCKETS=${unserved.join(',')} to server/.env so links to them keep working.`,
    );
  }

  const results = [];
  for (const bucket of selected) {
    results.push(await copyBucket(bucket));
  }
  if (DRY_RUN) return;

  const manifestPath = path.join(storageRoot(), '_copy_manifest.json');
  await fsp.mkdir(storageRoot(), { recursive: true });
  await fsp.writeFile(
    manifestPath,
    JSON.stringify(
      {
        finishedAt: new Date().toISOString(),
        buckets: results.map(({ bucket, objects, downloaded, skipped, failed }) => ({
          bucket,
          objects,
          downloaded,
          skipped,
          failed: failed.length,
        })),
      },
      null,
      2,
    ),
  );

  console.log('\nSummary');
  let failedTotal = 0;
  for (const r of results) {
    failedTotal += r.failed.length;
    console.log(
      `  ${r.bucket.padEnd(18)} objects ${String(r.objects).padStart(6)}  new ${String(r.downloaded).padStart(6)}  ` +
        `skipped ${String(r.skipped).padStart(6)}  failed ${String(r.failed.length).padStart(4)}  ` +
        `${(r.bytes / 1024 / 1024).toFixed(1)} MB`,
    );
    for (const f of r.failed.slice(0, 10)) console.log(`      FAILED ${f.path}: ${f.error}`);
  }
  console.log(`Manifest: ${manifestPath}`);
  if (failedTotal) {
    console.log(`\n${failedTotal} file(s) failed. Re-run the script; finished files are skipped.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
