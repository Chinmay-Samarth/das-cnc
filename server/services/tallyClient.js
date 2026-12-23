const axios = require('axios');

function isTallyEnabled() {
  const raw = String(process.env.TALLY_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** TALLY_URL from .env, used as written. */
function tallyUrl() {
  return String(process.env.TALLY_URL || 'http://127.0.0.1:9000')
    .trim()
    .replace(/\/$/, '');
}

/** Tally's HTTP server is IPv4-only, but Node may resolve "localhost" to ::1 and get refused. */
function ipv4Fallback(url) {
  return /^(https?:\/\/)localhost(?=[:/]|$)/i.test(url)
    ? url.replace(/^(https?:\/\/)localhost/i, '$1127.0.0.1')
    : null;
}

function tallyCompany() {
  return String(process.env.TALLY_COMPANY || '').trim();
}

/** Convert an invoice or voucher date to Tally YYYYMMDD. Returns null when absent. */
function toTallyDate(value) {
  if (value == null || value === '') return null;

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${y}${m}${day}`;
  }

  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{8}$/.test(raw)) return raw;

  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}${iso[2]}${iso[3]}`;

  const dmy = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}${dmy[2].padStart(2, '0')}${dmy[1].padStart(2, '0')}`;
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return toTallyDate(parsed);
  }
  return null;
}

/**
 * POST XML to Tally HTTP server. Parses created / error markers from the response body.
 */
async function postTallyXml(xml, { requireMutation = true } = {}) {
  const url = tallyUrl();
  const timeout = Number(process.env.TALLY_TIMEOUT_MS) || 30000;

  const post = (target) =>
    axios.post(target, xml, {
      headers: { 'Content-Type': 'text/xml;charset=utf-8' },
      timeout,
      responseType: 'text',
      transformResponse: [(data) => data],
      validateStatus: () => true,
    });

  let response;
  try {
    try {
      response = await post(url);
    } catch (err) {
      const fallback = err.code === 'ECONNREFUSED' ? ipv4Fallback(url) : null;
      if (!fallback) throw err;
      response = await post(fallback);
    }
  } catch (err) {
    const message =
      err.code === 'ECONNREFUSED'
        ? `Tally not reachable at ${url} — open TallyPrime with the company loaded and enable ` +
          'F1 > Settings > Connectivity > "TallyPrime acts as: Both", port ' +
          (new URL(url).port || '9000')
        : err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
          ? `Tally at ${url} did not respond in time — check Tally isn't stuck on a dialog`
          : err.message || 'Tally request failed';
    const error = new Error(message);
    error.code = 'TALLY_UNREACHABLE';
    throw error;
  }

  const body = String(response.data || '');
  const lineError = extractTag(body, 'LINEERROR') || extractTag(body, 'ERROR');
  const exceptions = extractTag(body, 'EXCEPTIONS');
  const created = Number(extractTag(body, 'CREATED') || 0);
  const altered = Number(extractTag(body, 'ALTERED') || 0);
  const errors = Number(extractTag(body, 'ERRORS') || 0);
  const exceptionsCount = Number(exceptions || 0);

  if (response.status >= 400) {
    const error = new Error(`Tally HTTP ${response.status}: ${lineError || body.slice(0, 240)}`);
    error.code = 'TALLY_HTTP';
    error.responseBody = body;
    throw error;
  }

  if (lineError || errors > 0 || exceptionsCount > 0) {
    const error = new Error(lineError || `Tally reported ${errors || exceptionsCount} error(s)`);
    error.code = 'TALLY_REJECT';
    error.responseBody = body;
    throw error;
  }

  if (requireMutation && created < 1 && altered < 1) {
    // Some Tally builds omit counters but still succeed; treat empty success carefully
    if (/<RESPONSE>/i.test(body) && !/<CREATED>/i.test(body)) {
      return { ok: true, created: 0, altered: 0, body };
    }
  }

  return { ok: true, created, altered, body };
}

/** Export / collection requests — do not require CREATED/ALTERED. */
async function exportTallyXml(xml) {
  return postTallyXml(xml, { requireMutation: false });
}

function extractTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const match = String(xml || '').match(re);
  return match ? String(match[1]).trim() : null;
}

module.exports = {
  isTallyEnabled,
  tallyUrl,
  tallyCompany,
  toTallyDate,
  postTallyXml,
  exportTallyXml,
};
