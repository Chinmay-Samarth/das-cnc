const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { getDb } = require('../lib/db');
const {
  startInvoiceOCR,
  uploadInvoiceFile,
} = require('./invoiceOcrEngine');

const supabase = getDb();

const SERIAL_RE = /^[A-Za-z]{1,2}\d{2,}$/;
const ALLOWED_EXT = new Set([
  '.pdf',
  '.jpg',
  '.jpeg',
  '.jfif',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
]);

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

let running = false;

function importEnabled() {
  const raw = String(process.env.INVOICE_IMPORT_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function importRoot() {
  return String(process.env.INVOICE_IMPORT_ROOT || '').trim();
}

/**
 * Exact stem must be the series (e.g. V01.pdf → V01, AA12.pdf → AA12).
 * @returns {{ ok: true, serial: string } | { ok: false, reason: string }}
 */
function parseRegisterSerialFromFilename(filename) {
  const base = path.basename(String(filename || ''));
  const extRaw = path.extname(base);
  const ext = extRaw.toLowerCase();
  // Don't use path.basename(base, ext) — extension match is case-sensitive (v12.JPG).
  const stem = base.slice(0, Math.max(0, base.length - extRaw.length)).trim();
  if (!stem) return { ok: false, reason: 'empty_filename' };
  if (!ALLOWED_EXT.has(ext)) return { ok: false, reason: 'unsupported_extension' };
  if (!SERIAL_RE.test(stem)) {
    return { ok: false, reason: 'unparsed_series' };
  }
  return { ok: true, serial: stem.toUpperCase(), ext };
}

async function ensureDir(dirPath, label) {
  let st;
  try {
    st = await fsp.stat(dirPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      try {
        await fsp.mkdir(dirPath, { recursive: true });
        return;
      } catch (mkdirErr) {
        const code = mkdirErr && mkdirErr.code ? ` (${mkdirErr.code})` : '';
        throw new Error(
          `Cannot create "${label}" folder at ${dirPath}${code}. ` +
            'Create incoming, processing, and processed under INVOICE_IMPORT_ROOT as an admin, ' +
            'then grant the server account Modify (Change) on those three folders — Full Control is not required.'
        );
      }
    }
    throw err;
  }
  if (!st.isDirectory()) {
    throw new Error(`Import path "${label}" exists but is not a folder: ${dirPath}`);
  }
}

async function ensureImportDirs(root) {
  const incoming = path.join(root, 'incoming');
  const processing = path.join(root, 'processing');
  const processed = path.join(root, 'processed');
  // Prefer pre-created folders on locked-down shares (no Create on parent).
  await ensureDir(incoming, 'incoming');
  await ensureDir(processing, 'processing');
  await ensureDir(processed, 'processed');
  return { incoming, processing, processed };
}

async function listIncomingFiles(incomingDir) {
  const names = await fsp.readdir(incomingDir);
  const files = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = path.join(incomingDir, name);
    let st;
    try {
      st = await fsp.stat(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) continue;
    files.push({ name, full, mtimeMs: st.mtimeMs });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  return files;
}

async function moveFile(fromPath, toDir, preferredName) {
  // Do not mkdir here — dirs are ensured once per tick; avoids EPERM on locked shares.
  let destName = preferredName || path.basename(fromPath);
  let dest = path.join(toDir, destName);
  if (fs.existsSync(dest)) {
    const ext = path.extname(destName);
    const stem = path.basename(destName, ext);
    destName = `${stem}_${Date.now()}${ext}`;
    dest = path.join(toDir, destName);
  }
  await fsp.rename(fromPath, dest);
  return dest;
}

async function findActiveRegisterSerial(serial) {
  const key = String(serial || '').trim().toUpperCase();
  if (!key) return null;
  const { data, error } = await supabase
    .from('invoices')
    .select('id, register_serial, status, review_status')
    .eq('register_serial', key)
    .neq('status', 'cancelled')
    .limit(20);

  if (error) throw error;
  const rows = (data || []).filter((row) => {
    const review = String(row.review_status || '').toLowerCase();
    return review !== 'superseded';
  });
  return rows[0] || null;
}

function fileObjectFromDisk(filePath, originalName) {
  const buffer = fs.readFileSync(filePath);
  const ext = path.extname(originalName || filePath).toLowerCase();
  return {
    buffer,
    originalname: originalName || path.basename(filePath),
    mimetype: MIME_BY_EXT[ext] || 'application/octet-stream',
    size: buffer.length,
  };
}

/**
 * Process one claimed file in processing/. Always creates an invoice row when possible.
 */
async function processClaimedFile(claimedPath, originalName, dirs) {
  const parsed = parseRegisterSerialFromFilename(originalName);
  const file = fileObjectFromDisk(claimedPath, originalName);

  if (!parsed.ok) {
    const { invoice } = await uploadInvoiceFile(file, null, {
      importSource: 'folder',
      importFilename: originalName,
      importPath: claimedPath,
      initialStatus: 'error',
      importError: `Invalid filename for series import (${parsed.reason}). Use V01.pdf or AA12.pdf style names.`,
    });
    await moveFile(claimedPath, dirs.processed, originalName);
    return { invoiceId: invoice.id, status: 'error', reason: parsed.reason };
  }

  const serial = parsed.serial;
  const dup = await findActiveRegisterSerial(serial);
  if (dup) {
    const { invoice } = await uploadInvoiceFile(file, null, {
      preferredRegisterSerial: serial,
      importSource: 'folder',
      importFilename: originalName,
      importPath: claimedPath,
      initialStatus: 'error',
      importError: `duplicate_register_serial: ${serial} already used by invoice ${dup.id}`,
    });
    await moveFile(claimedPath, dirs.processed, originalName);
    return { invoiceId: invoice.id, status: 'error', reason: 'duplicate_register_serial' };
  }

  const { invoice, processing } = await startInvoiceOCR(file, null, {
    preferredRegisterSerial: serial,
    importSource: 'folder',
    importFilename: originalName,
    importPath: claimedPath,
  });

  try {
    await processing;
  } catch (err) {
    // startInvoiceOCR already marks error + import_error
    console.error('[invoice-import] OCR failed for', originalName, err.message || err);
  }

  await moveFile(claimedPath, dirs.processed, originalName);
  return { invoiceId: invoice.id, status: 'imported', serial };
}

async function runInvoiceFolderImportTick() {
  if (!importEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  const root = importRoot();
  if (!root) {
    console.warn('[invoice-import] INVOICE_IMPORT_ENABLED but INVOICE_IMPORT_ROOT is empty');
    return { skipped: true, reason: 'no_root' };
  }
  if (running) {
    return { skipped: true, reason: 'busy' };
  }

  running = true;
  const summary = { processed: 0, errors: 0, files: [] };
  try {
    const dirs = await ensureImportDirs(root);
    const incoming = await listIncomingFiles(dirs.incoming);

    for (const item of incoming) {
      let claimedPath;
      try {
        claimedPath = await moveFile(item.full, dirs.processing, item.name);
      } catch (claimErr) {
        console.error('[invoice-import] claim failed', item.name, claimErr.message || claimErr);
        summary.errors += 1;
        continue;
      }

      try {
        const result = await processClaimedFile(claimedPath, item.name, dirs);
        summary.processed += 1;
        if (result.status === 'error') summary.errors += 1;
        summary.files.push(result);
      } catch (err) {
        summary.errors += 1;
        console.error('[invoice-import] failed', item.name, err.message || err);
        try {
          if (fs.existsSync(claimedPath)) {
            // Last resort: still try to create an error invoice if we have the file
            const file = fileObjectFromDisk(claimedPath, item.name);
            const { invoice } = await uploadInvoiceFile(file, null, {
              importSource: 'folder',
              importFilename: item.name,
              importPath: claimedPath,
              initialStatus: 'error',
              importError: (err.message || String(err)).slice(0, 2000),
            });
            summary.files.push({ invoiceId: invoice.id, status: 'error', reason: 'exception' });
            await moveFile(claimedPath, dirs.processed, item.name);
          }
        } catch (fallbackErr) {
          console.error('[invoice-import] fallback error row failed', fallbackErr.message || fallbackErr);
          try {
            if (fs.existsSync(claimedPath)) {
              await moveFile(claimedPath, dirs.processed, item.name);
            }
          } catch (_) {
            /* ignore */
          }
        }
      }
    }

    return summary;
  } finally {
    running = false;
  }
}

module.exports = {
  parseRegisterSerialFromFilename,
  runInvoiceFolderImportTick,
  importEnabled,
  importRoot,
  SERIAL_RE,
  ALLOWED_EXT,
};
