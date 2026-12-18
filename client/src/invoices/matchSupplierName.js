/**
 * Match OCR supplier text against ledger names (substring / regex).
 * Keep original OCR / gibberish when there is no unique hit.
 */

function compactNameKey(name) {
  let key = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (key.startsWith('ms') && key.length > 4) key = key.slice(2);
  return key;
}

const GENERIC_NAME_TOKENS = new Set([
  'invoice',
  'invoiceno',
  'tax',
  'gst',
  'gstin',
  'pvt',
  'ltd',
  'limited',
  'private',
  'llp',
  'llc',
  'inc',
  'co',
  'company',
  'enterprises',
  'enterprise',
  'works',
  'industries',
  'industry',
  'the',
  'and',
  'of',
  'india',
  'services',
  'service',
  'trading',
  'traders',
  'agency',
  'agencies',
  'metal',
  'metals',
  'finishers',
  'finisher',
  'products',
  'product',
  'packing',
  'packages',
  'packaging',
  'corp',
  'corporation',
  'associates',
  'solutions',
  'systems',
]);

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function peelInvoiceNoise(name) {
  return String(name || '')
    .replace(/\binvoices?\s*no\.?\s*[:.#-]?\s*\S+/gi, ' ')
    .replace(/invoiceno\s*[:.#-]?\s*\S*/gi, ' ')
    .replace(/\binv\.?\s*no\.?\s*[:.#-]?\s*\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isWeakNameKey(key) {
  const k = String(key || '');
  if (!k || k.length < 6) return true;
  return GENERIC_NAME_TOKENS.has(k);
}

function distinctiveTokens(name) {
  return String(name || '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => {
      if (w.length < 4) return false;
      if (/^\d+$/.test(w)) return false;
      if (GENERIC_NAME_TOKENS.has(w.toLowerCase())) return false;
      if (/^invoice/i.test(w)) return false;
      return true;
    });
}

function scoreNamePair(ocrName, ledgerName) {
  const ocr = compactNameKey(ocrName);
  const led = compactNameKey(ledgerName);
  if (!ocr || !led) return 0;
  if (ocr === led) return 1000 + led.length;

  if (!isWeakNameKey(led) && led.length >= 6 && ocr.includes(led)) {
    return 800 + led.length;
  }
  if (!isWeakNameKey(ocr) && ocr.length >= 8 && led.includes(ocr)) {
    return 700 + ocr.length;
  }

  const ocrToks = distinctiveTokens(ocrName);
  const ledToks = distinctiveTokens(ledgerName);
  if (!ocrToks.length || !ledToks.length) return 0;
  const ledSet = new Set(ledToks.map((t) => t.toLowerCase()));
  const hits = ocrToks.filter((t) => {
    const tl = t.toLowerCase();
    if (ledSet.has(tl)) return true;
    try {
      return new RegExp(`\\b${escapeRegExp(t)}\\b`, 'i').test(String(ledgerName || ''));
    } catch {
      return false;
    }
  });
  if (!hits.length) return 0;
  if (hits.length === ocrToks.length && hits.some((h) => h.length >= 5)) {
    return 500 + hits.join('').length;
  }
  if (hits.length >= 2) return 400 + hits.join('').length;
  if (hits.length === 1 && hits[0].length >= 6) return 300 + hits[0].length;
  return 0;
}

export function resolveSupplierFromKnown(ocrName, known = []) {
  const raw = String(ocrName || '').trim();
  const want = peelInvoiceNoise(raw) || raw;
  if (!want) return null;

  const rows = (known || [])
    .map((row) => (typeof row === 'string' ? { name: row } : row))
    .filter((row) => row && String(row.name || row.label || '').trim())
    .map((row) => ({
      ...row,
      name: row.name || row.label,
      id: row.id || row.value,
    }));
  if (!rows.length) return null;

  const wantKey = compactNameKey(want);
  const exact = rows.filter((row) => compactNameKey(row.name) === wantKey);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const ids = new Set(exact.map((row) => String(row.id || row.name)));
    if (ids.size === 1) return exact[0];
  }

  let bestScore = 0;
  let best = [];
  for (const row of rows) {
    const score = scoreNamePair(want, row.name);
    if (score <= 0) continue;
    if (score > bestScore) {
      bestScore = score;
      best = [row];
    } else if (score === bestScore) {
      best.push(row);
    }
  }
  if (!best.length) return null;
  const ids = new Set(best.map((row) => String(row.id || row.name)));
  if (ids.size === 1) return best[0];
  return null;
}
