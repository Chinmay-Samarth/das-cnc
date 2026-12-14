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
};
