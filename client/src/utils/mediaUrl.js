/**
 * Uploaded files stored on our own server are saved as `/api/media/file/{bucket}/{path}`
 * and only served to logged-in users. <img>, <a> and <iframe> cannot send the
 * Authorization header, so the token travels as `access_token` in the query.
 * Any other URL (legacy Supabase links, blob:, data:) is returned unchanged.
 */

const MEDIA_FILE_PREFIX = '/api/media/file/';

function apiOrigin() {
  const base = import.meta.env.VITE_API_URL;
  if (base && /^https?:\/\//i.test(base)) {
    try {
      return new URL(base).origin;
    } catch {
      return '';
    }
  }
  return '';
}

function currentToken() {
  try {
    return JSON.parse(localStorage.getItem('dascnc_user') || 'null')?.token || '';
  } catch {
    return '';
  }
}

export function isStoredMediaUrl(url) {
  return typeof url === 'string' && url.startsWith(MEDIA_FILE_PREFIX);
}

export function mediaUrl(url) {
  if (!isStoredMediaUrl(url) || /[?&]access_token=/.test(url)) return url;
  const full = `${apiOrigin()}${url}`;
  const token = currentToken();
  if (!token) return full;
  return `${full}${full.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
}

/** Multi-file entries are either plain URL strings or `{ url, name, size }`. */
export function mediaFileEntry(entry) {
  if (typeof entry === 'string') return mediaUrl(entry);
  if (entry && typeof entry === 'object' && entry.url) return { ...entry, url: mediaUrl(entry.url) };
  return entry;
}
