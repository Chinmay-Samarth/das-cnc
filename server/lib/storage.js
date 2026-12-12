/**
 * File storage for uploads (employee docs, supplier certificates, master files,
 * inspection docs, invoice/PO/sales PDFs).
 *
 * DB_MODE=supabase  Supabase Storage public buckets (legacy, until cutover)
 * DB_MODE=local     files on disk under STORAGE_ROOT, served by
 *                   GET /api/media/file/{bucket}/{path} to logged-in users only
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { getDb, isLocalDb } = require('./db');

const BUCKETS = new Set([
  'employee-images',
  'photos',
  'master-images',
  'invoices',
  'drawings',
  'category-images',
  // Any other bucket copied over from Supabase (comma separated) so old links keep working
  ...String(process.env.STORAGE_EXTRA_BUCKETS || '')
    .split(',')
    .map((b) => b.trim())
    .filter((b) => /^[a-z0-9][a-z0-9._-]*$/i.test(b)),
]);
const LOCAL_URL_PREFIX = '/api/media/file/';

function storageRoot() {
  return path.resolve(process.env.STORAGE_ROOT || 'C:\\apps\\das-cnc-data\\storage');
}

function assertBucket(bucket) {
  if (!BUCKETS.has(bucket)) {
    const err = new Error(`Unknown storage bucket: ${bucket}`);
    err.status = 400;
    throw err;
  }
}

/** Windows cannot store <>:"|?* or control chars, nor names ending in dot/space. */
function sanitizeSegment(segment) {
  return segment.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, (m) => '_'.repeat(m.length));
}

function normalizeObjectPath(objectPath) {
  const clean = String(objectPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const parts = clean.split('/');
  if (!clean || parts.some((p) => p === '' || p === '.' || p === '..')) {
    const err = new Error('Invalid storage path');
    err.status = 400;
    throw err;
  }
  return parts.map(sanitizeSegment).join('/');
}

/** Absolute disk path for a bucket object; refuses anything outside the bucket folder. */
function localFilePath(bucket, objectPath) {
  assertBucket(bucket);
  const rel = normalizeObjectPath(objectPath);
  const bucketDir = path.join(storageRoot(), bucket);
  const full = path.resolve(bucketDir, ...rel.split('/'));
  if (!full.startsWith(bucketDir + path.sep)) {
    const err = new Error('Invalid storage path');
    err.status = 400;
    throw err;
  }
  return full;
}

function encodeObjectPath(objectPath) {
  return normalizeObjectPath(objectPath)
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
}

/** URL saved in the database for a stored object. */
function fileUrl(bucket, objectPath) {
  assertBucket(bucket);
  if (!isLocalDb()) {
    const { data } = getDb().storage.from(bucket).getPublicUrl(objectPath);
    return data?.publicUrl || null;
  }
  return `${LOCAL_URL_PREFIX}${bucket}/${encodeObjectPath(objectPath)}`;
}

/**
 * Store a file and return its URL.
 * Mirrors Supabase: without `upsert`, an existing object is an error.
 */
async function uploadFile(bucket, objectPath, buffer, { contentType, upsert = false } = {}) {
  assertBucket(bucket);
  if (!isLocalDb()) {
    const { error } = await getDb()
      .storage.from(bucket)
      .upload(objectPath, buffer, { contentType, upsert });
    if (error) throw error;
    return fileUrl(bucket, objectPath);
  }

  const full = localFilePath(bucket, objectPath);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  try {
    await fsp.writeFile(full, buffer, { flag: upsert ? 'w' : 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') {
      const dup = new Error('The resource already exists');
      dup.status = 409;
      throw dup;
    }
    throw err;
  }
  return fileUrl(bucket, objectPath);
}

/** Parse a local media URL (relative or absolute) into { bucket, objectPath }; null if not local. */
function parseLocalFileUrl(url) {
  let pathname;
  try {
    pathname = new URL(String(url || ''), 'http://local').pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith(LOCAL_URL_PREFIX)) return null;
  const rest = pathname.slice(LOCAL_URL_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const bucket = rest.slice(0, slash);
  if (!BUCKETS.has(bucket)) return null;
  try {
    const objectPath = rest
      .slice(slash + 1)
      .split('/')
      .map((p) => decodeURIComponent(p))
      .join('/');
    return { bucket, objectPath };
  } catch {
    return null;
  }
}

/** Read a stored file by its saved URL (local path or legacy Supabase public URL). */
async function readFileByUrl(url) {
  const local = parseLocalFileUrl(url);
  if (local) {
    const full = localFilePath(local.bucket, local.objectPath);
    const buffer = await fsp.readFile(full);
    return { buffer, contentType: guessContentType(full) };
  }
  const axios = require('axios');
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 120000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  });
  return {
    buffer: Buffer.from(res.data),
    contentType: String(res.headers['content-type'] || '').split(';')[0].trim() || guessContentType(url),
  };
}

const CONTENT_TYPES = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
};

function guessContentType(p) {
  const ext = path.extname(String(p || '').split('?')[0]).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

function fileExists(bucket, objectPath) {
  try {
    return fs.existsSync(localFilePath(bucket, objectPath));
  } catch {
    return false;
  }
}

module.exports = {
  BUCKETS,
  LOCAL_URL_PREFIX,
  storageRoot,
  normalizeObjectPath,
  localFilePath,
  fileUrl,
  uploadFile,
  parseLocalFileUrl,
  readFileByUrl,
  guessContentType,
  fileExists,
};
