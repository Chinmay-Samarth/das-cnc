/**
 * Shared database client for the whole server.
 *
 * DB_MODE=supabase (default)  hosted Supabase project via SUPABASE_URL + SUPABASE_SERVICE_KEY
 * DB_MODE=local               local PostgreSQL through PostgREST (PGRST_URL + PGRST_JWT_SECRET)
 *
 * Both expose the same `.from()` query builder, so call sites do not change.
 * Flip DB_MODE in server/.env and restart to cut over or roll back.
 */

const jwt = require('jsonwebtoken');

const LOCAL_ROLE = 'dascnc_app';
const TOKEN_TTL_SECONDS = 24 * 60 * 60;
const TOKEN_REFRESH_MS = 12 * 60 * 60 * 1000;

let client = null;

function dbMode() {
  const mode = String(process.env.DB_MODE || 'supabase').trim().toLowerCase();
  if (mode !== 'supabase' && mode !== 'local') {
    throw new Error(`DB_MODE must be "supabase" or "local" (got "${mode}")`);
  }
  return mode;
}

function isLocalDb() {
  return dbMode() === 'local';
}

function createSupabaseDb() {
  const { createClient } = require('@supabase/supabase-js');
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
}

function createLocalDb() {
  const { PostgrestClient } = require('@supabase/postgrest-js');
  const url = String(process.env.PGRST_URL || 'http://127.0.0.1:3010').replace(/\/+$/, '');
  const secret = process.env.PGRST_JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('PGRST_JWT_SECRET must be set (same value as jwt-secret in postgrest.conf)');
  }

  let token = null;
  let signedAt = 0;
  function currentToken() {
    const now = Date.now();
    if (!token || now - signedAt > TOKEN_REFRESH_MS) {
      token = jwt.sign({ role: LOCAL_ROLE }, secret, { expiresIn: TOKEN_TTL_SECONDS });
      signedAt = now;
    }
    return token;
  }

  const authedFetch = (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${currentToken()}`);
    return fetch(input, { ...init, headers });
  };

  return new PostgrestClient(url, { fetch: authedFetch });
}

function getDb() {
  if (!client) {
    client = isLocalDb() ? createLocalDb() : createSupabaseDb();
  }
  return client;
}

/** Ping the active database; used by /health. */
async function checkDb() {
  const started = Date.now();
  const { error } = await getDb().from('sync_state').select('key').limit(1);
  return {
    mode: dbMode(),
    ok: !error,
    error: error ? error.message : null,
    ms: Date.now() - started,
  };
}

module.exports = {
  getDb,
  dbMode,
  isLocalDb,
  checkDb,
  createSupabaseDb,
  createLocalDb,
};
