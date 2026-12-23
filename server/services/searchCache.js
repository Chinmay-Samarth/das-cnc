/** Results aren't per-user (page access is filtered client-side), so a short shared cache is safe. */
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 300;
const resultCache = new Map();

function get(key) {
  const hit = resultCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    resultCache.delete(key);
    return null;
  }
  return hit.results;
}

function set(key, results) {
  resultCache.delete(key);
  resultCache.set(key, { at: Date.now(), results });
  if (resultCache.size > CACHE_MAX) {
    resultCache.delete(resultCache.keys().next().value);
  }
}

function clear() {
  resultCache.clear();
}

/** Any successful write may add or rename something searchable, so drop cached results. */
function clearOnWrite(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) clear();
    });
  }
  next();
}

module.exports = { get, set, clear, clearOnWrite };
