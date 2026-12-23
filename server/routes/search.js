const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../lib/db');
const SEARCH_SOURCES = require('../config/searchRegistry');
const searchCache = require('../services/searchCache');

const router = express.Router();
const supabase = getDb();
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }

    const token = authHeader.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/** Escapes ILIKE wildcards plus the characters PostgREST's or() filter treats as syntax. */
function escapePattern(value) {
  return String(value)
    .replace(/[%_\\]/g, '\\$&')
    .replace(/[,()"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Exact match first, then prefix, then anywhere. */
function rank(result, needle) {
  const title = String(result.title || '').toLowerCase();
  if (title === needle) return 0;
  if (title.startsWith(needle)) return 1;
  if (title.includes(needle)) return 2;
  return 3;
}

async function searchSource(source, pattern, needle, perType) {
  let query = supabase.from(source.table).select(source.select);
  if (source.filter) query = source.filter(query);
  query = query
    .or(source.search.map((col) => `${col}.ilike.${pattern}`).join(','))
    .order(source.order.column, { ascending: source.order.ascending })
    .limit(perType * 2);

  const { data, error } = await query;
  if (error) {
    console.error(`Global search ${source.type} query failed:`, error.message);
    return { failed: true, results: [] };
  }

  const results = (data || []).map((row) => {
    const id = source.id ? source.id(row) : row.id;
    return {
      type: source.type,
      typeLabel: source.groupLabel ? source.groupLabel(row) || source.label : source.label,
      id,
      title: source.title(row) || source.label,
      subtitle: (source.subtitle && source.subtitle(row)) || '',
      path: source.path(row),
    };
  });
  results.sort((a, b) => rank(a, needle) - rank(b, needle));
  return { failed: false, results: results.slice(0, perType) };
}

router.get('/', verifyEmployeeAuth, async (req, res) => {
  try {
    const raw = (req.query.q || '').trim();
    const perType = Math.min(parseInt(req.query.limit, 10) || 5, 10);

    if (!raw || raw.length < 2) {
      return res.json({ results: [] });
    }

    const cacheKey = `${raw.toLowerCase()}|${perType}`;
    const cached = searchCache.get(cacheKey);
    if (cached) return res.json({ results: cached });

    const term = escapePattern(raw);
    if (!term) return res.json({ results: [] });
    const pattern = `%${term}%`;
    const needle = raw.toLowerCase();

    const outcomes = await Promise.all(
      SEARCH_SOURCES.map((source) => searchSource(source, pattern, needle, perType))
    );

    // Groups with a closer title match come first.
    const groups = outcomes
      .map((o, index) => ({ ...o, index, best: o.results.length ? rank(o.results[0], needle) : 9 }))
      .filter((o) => o.results.length)
      .sort((a, b) => a.best - b.best || a.index - b.index);

    const results = [];
    for (const group of groups) {
      // Master results can span several masters; keep each master's rows together.
      const byLabel = new Map();
      for (const r of group.results) {
        if (!byLabel.has(r.typeLabel)) byLabel.set(r.typeLabel, []);
        byLabel.get(r.typeLabel).push(r);
      }
      for (const rows of byLabel.values()) results.push(...rows);
    }

    if (!outcomes.some((o) => o.failed)) searchCache.set(cacheKey, results);
    res.json({ results });
  } catch (err) {
    console.error('Global search failed:', err);
    res.status(500).json({ error: err.message || 'Search failed' });
  }
});

module.exports = router;
