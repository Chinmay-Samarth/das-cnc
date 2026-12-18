/**
 * Case-insensitive key with spaces / punctuation removed.
 * "Electro Coats" === "electrocoats" === "ELECTRO-COATS"
 * Leading M/s is ignored so "M/s Foo" matches "Foo".
 */
function compactNameKey(name) {
  let key = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (key.startsWith('ms') && key.length > 4) key = key.slice(2);
  return key;
}

/** Words that appear on many ledgers — never enough to pick a supplier alone. */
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

/**
 * Drop glued invoice-number OCR ("INVOICEno12321", "Invoice No: 445")
 * so the trading name can still match the ledger.
 */
function peelInvoiceNoise(name) {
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

/**
 * Unique substring / regex match of an OCR name against known suppliers.
 * Returns the ledger row when exactly one supplier wins; otherwise null
 * (caller should keep the original OCR / gibberish text).
 */
function resolveSupplierFromKnown(ocrName, known = []) {
  const raw = String(ocrName || '').trim();
  const want = peelInvoiceNoise(raw) || raw;
  if (!want) return null;

  const rows = (known || [])
    .map((row) => (typeof row === 'string' ? { name: row } : row))
    .filter((row) => row && String(row.name || '').trim());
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

/**
 * Pick the best display name from compact-matching candidates.
 * Prefers spaced names without an M/s prefix.
 */
function pickCanonicalName(names = []) {
  const list = [...new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))];
  if (!list.length) return '';
  const hasMsPrefix = (name) => /^m\s*\/?\s*s\.?\s*/i.test(String(name || '').trim());
  const hasSpaces = (name) => /\s/.test(String(name || ''));
  list.sort((a, b) => {
    const aMs = hasMsPrefix(a) ? 1 : 0;
    const bMs = hasMsPrefix(b) ? 1 : 0;
    if (aMs !== bMs) return aMs - bMs;
    const aSp = hasSpaces(a) ? 1 : 0;
    const bSp = hasSpaces(b) ? 1 : 0;
    if (bSp !== aSp) return bSp - aSp;
    return b.length - a.length || a.localeCompare(b);
  });
  return list[0];
}

/**
 * Resolve `desired` against a list of known names using compact matching.
 * Returns the existing list entry when unique (or best canonical), else desired trimmed.
 */
function resolveCompactName(desired, knownNames = []) {
  const want = String(desired || '').trim();
  if (!want) return '';
  const key = compactNameKey(want);
  if (!key) return want;

  const exact = knownNames.find((n) => String(n).trim().toLowerCase() === want.toLowerCase());
  if (exact) return String(exact).trim();

  const matches = knownNames
    .map((n) => String(n || '').trim())
    .filter((n) => n && compactNameKey(n) === key);
  if (!matches.length) return want;
  if (matches.length === 1) return matches[0];
  return pickCanonicalName(matches);
}

module.exports = {
  compactNameKey,
  pickCanonicalName,
  resolveCompactName,
  peelInvoiceNoise,
  distinctiveTokens,
  scoreNamePair,
  resolveSupplierFromKnown,
};
