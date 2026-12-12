const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { localFilePath, parseLocalFileUrl, guessContentType } = require('../lib/storage');

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';
const router = express.Router();

/** Bearer header, or `access_token` query for <img>/<iframe> src that cannot send headers. */
function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : String(req.query.access_token || '');
    if (!token) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function sendLocalFile(res, local) {
  let full;
  try {
    full = localFilePath(local.bucket, local.objectPath);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  res.setHeader('Content-Type', guessContentType(full));
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(full, { dotfiles: 'allow', cacheControl: false, headers: { 'Cache-Control': 'private, max-age=300' } }, (err) => {
    if (!err || res.headersSent) return;
    res.removeHeader('Content-Disposition');
    res.type('json');
    if (err.code === 'ENOENT' || err.status === 404) {
      return res.status(404).json({ error: 'File not found' });
    }
    console.error('Media file error:', err.message);
    return res.status(500).json({ error: 'Unable to read file' });
  });
}

/**
 * Locally stored upload (DB_MODE=local), logged-in users only.
 * GET /api/media/file/{bucket}/{path}
 */
router.get('/file/:bucket/*', verifyEmployeeAuth, (req, res) => {
  const local = parseLocalFileUrl(req.originalUrl);
  if (!local) return res.status(404).json({ error: 'File not found' });
  return sendLocalFile(res, local);
});

function isAllowedStorageUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '';
  const isSupabase =
    host.endsWith('.supabase.co') && path.includes('/storage/');
  const isLocal =
    (host === '127.0.0.1' || host === 'localhost') && path.length > 1;
  return isSupabase || isLocal;
}

function guessContentTypeFromUrl(raw) {
  const path = String(raw || '').split('?')[0].toLowerCase();
  if (/\.pdf$/i.test(path)) return 'application/pdf';
  if (/\.jpe?g$/i.test(path) || /\.jfif$/i.test(path)) return 'image/jpeg';
  if (/\.png$/i.test(path)) return 'image/png';
  if (/\.gif$/i.test(path)) return 'image/gif';
  if (/\.webp$/i.test(path)) return 'image/webp';
  if (/\.bmp$/i.test(path)) return 'image/bmp';
  if (/\.svg$/i.test(path)) return 'image/svg+xml';
  if (/\.tiff?$/i.test(path)) return 'image/tiff';
  if (/\.heic$/i.test(path)) return 'image/heic';
  if (/\.heif$/i.test(path)) return 'image/heif';
  return null;
}

/**
 * Same-origin PDF/file proxy so browsers can load Supabase public URLs in
 * react-pdf (direct XHR often fails CORS even when opening the URL in a tab works).
 * GET /api/media/proxy?url=<encoded absolute url>
 */
router.get('/proxy', verifyEmployeeAuth, async (req, res) => {
  const url = String(req.query.url || '').trim();
  const local = parseLocalFileUrl(url);
  if (local) return sendLocalFile(res, local);
  if (!isAllowedStorageUrl(url)) {
    return res.status(400).json({ error: 'URL is not an allowed storage link' });
  }

  try {
    const upstream = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 120000,
      maxContentLength: 40 * 1024 * 1024,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const upstreamType = String(upstream.headers['content-type'] || '').split(';')[0].trim();
    const guessed = guessContentTypeFromUrl(url);
    const contentType =
      (!upstreamType || /^application\/octet-stream$/i.test(upstreamType)) && guessed
        ? guessed
        : upstreamType || guessed || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('Content-Disposition', 'inline');
    return res.status(200).send(Buffer.from(upstream.data));
  } catch (err) {
    const status = err.response?.status || 502;
    console.error('Media proxy error:', err.message);
    return res.status(status >= 400 && status < 600 ? status : 502).json({
      error: err.response?.statusText || err.message || 'Unable to fetch file',
    });
  }
});

module.exports = router;
