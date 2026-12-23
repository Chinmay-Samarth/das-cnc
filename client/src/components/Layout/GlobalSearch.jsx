import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, Search, X } from 'lucide-react';
import api, { DATA_CHANGED_EVENT } from '../../api/client';
import { useAuth } from '../../auth/authContext';
import { buildPageCatalog, searchPages } from '../../auth/searchablePages';
import { useNavTabs } from './navTabs';

const MIN_CHARS = 2;
const DEBOUNCE_MS = 180;
const CACHE_TTL_MS = 20_000;
const CACHE_MAX = 80;

/** Shared across mounts so navigating between pages keeps warm results. */
const entityCache = new Map();

function cacheGet(key) {
  const hit = entityCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    entityCache.delete(key);
    return null;
  }
  return hit.results;
}

function cacheSet(key, results) {
  entityCache.delete(key);
  entityCache.set(key, { at: Date.now(), results });
  if (entityCache.size > CACHE_MAX) {
    entityCache.delete(entityCache.keys().next().value);
  }
}

/**
 * Substring search: if a shorter query already found nothing, any longer
 * query that contains it can't find anything either — skip the request.
 */
function knownEmpty(key) {
  for (const [k, v] of entityCache) {
    if (!v.results.length && key.includes(k) && Date.now() - v.at <= CACHE_TTL_MS) return true;
  }
  return false;
}

function Highlight({ text, query }) {
  const value = String(text || '');
  const q = query.trim();
  if (!q) return value;
  const idx = value.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return value;
  return (
    <>
      {value.slice(0, idx)}
      <mark className="global-search-mark">{value.slice(idx, idx + q.length)}</mark>
      {value.slice(idx + q.length)}
    </>
  );
}

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || '');

export default function GlobalSearch() {
  const navigate = useNavigate();
  const { canAccessPath } = useAuth();
  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const abortRef = useRef(null);

  const [query, setQuery] = useState('');
  const [entityResults, setEntityResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  /** Focus synchronously inside the click/key handler so mobile keyboards open too. */
  const expandAndFocus = useCallback(() => {
    setExpanded(true);
    setOpen(true);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const collapse = useCallback(() => {
    setOpen(false);
    setExpanded(false);
    inputRef.current?.blur();
  }, []);

  const trimmed = query.trim();
  const key = trimmed.toLowerCase();
  const [dataVersion, setDataVersion] = useState(0);

  const { sections, masterItems, showHome } = useNavTabs();
  const pageCatalog = useMemo(
    () =>
      buildPageCatalog([
        ...sections.flatMap((section) =>
          section.items.map((item) => ({
            title: item.label,
            subtitle: section.label,
            path: item.to,
            keywords: [section.label],
          }))
        ),
        ...masterItems.map((item) => ({
          title: item.label,
          subtitle: 'Master',
          path: item.to,
          keywords: ['master', `${item.label} master`],
        })),
      ]).filter((page) => showHome || page.path !== '/home'),
    [sections, masterItems, showHome]
  );

  // Page matches are local — show them on every keystroke without waiting.
  const pageHits = useMemo(
    () => (trimmed.length >= MIN_CHARS ? searchPages(trimmed, canAccessPath, pageCatalog) : []),
    [trimmed, canAccessPath, pageCatalog]
  );

  // Anything saved anywhere in the app may be new or renamed — never serve stale results.
  useEffect(() => {
    function onDataChanged() {
      entityCache.clear();
      setDataVersion((v) => v + 1);
    }
    window.addEventListener(DATA_CHANGED_EVENT, onDataChanged);
    return () => window.removeEventListener(DATA_CHANGED_EVENT, onDataChanged);
  }, []);

  const results = useMemo(() => {
    const visible = entityResults.filter((r) => !r?.path || canAccessPath(r.path));
    return [...pageHits, ...visible];
  }, [pageHits, entityResults, canAccessPath]);

  const fetchEntities = useCallback(async (value) => {
    abortRef.current?.abort();
    const cacheKey = value.toLowerCase();

    const cached = cacheGet(cacheKey);
    if (cached) {
      setEntityResults(cached);
      setLoading(false);
      return;
    }
    if (knownEmpty(cacheKey)) {
      setEntityResults([]);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const { data } = await api.get('/search', {
        params: { q: value, limit: 5 },
        signal: controller.signal,
      });
      const list = data.results || [];
      cacheSet(cacheKey, list);
      if (!controller.signal.aborted) setEntityResults(list);
    } catch (err) {
      if (controller.signal.aborted || err?.code === 'ERR_CANCELED') return;
      console.error('Global search failed', err);
      setEntityResults([]);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    if (trimmed.length < MIN_CHARS) {
      abortRef.current?.abort();
      setEntityResults([]);
      setLoading(false);
      return undefined;
    }
    // Serve cache hits immediately; only debounce real network calls.
    const cached = cacheGet(key);
    if (cached) {
      abortRef.current?.abort();
      setEntityResults(cached);
      setLoading(false);
      return undefined;
    }
    const timer = setTimeout(() => fetchEntities(trimmed), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed, key, open, fetchEntities, dataVersion]);

  useEffect(() => {
    setActiveIndex(0);
  }, [key]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    function handleClickOutside(event) {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false);
        if (!inputRef.current?.value.trim()) setExpanded(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Ctrl/Cmd+K anywhere, or "/" when not typing in a field, focuses search.
  useEffect(() => {
    function onKey(event) {
      const target = event.target;
      const typing =
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        expandAndFocus();
      } else if (event.key === '/' && !typing) {
        event.preventDefault();
        expandAndFocus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [expandAndFocus]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  function selectResult(result) {
    if (!result?.path) return;
    setQuery('');
    setEntityResults([]);
    collapse();
    navigate(result.path);
  }

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      if (query) setQuery('');
      else collapse();
      return;
    }
    if (!open) setOpen(true);
    if (!results.length) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % results.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      selectResult(results[Math.min(activeIndex, results.length - 1)]);
    }
  }

  const showDropdown = expanded && open && trimmed.length >= MIN_CHARS;

  return (
    <div className="global-search">
      <div
        className={`global-search-wrap${expanded ? ' is-expanded' : ''}`}
        ref={containerRef}
      >
        <div className="global-search-inner">
          {!expanded ? (
            <button
              type="button"
              className="global-search-toggle"
              onClick={expandAndFocus}
              aria-label="Open search"
              title={`Search (${isMac ? '⌘K' : 'Ctrl K'})`}
            />
          ) : null}
          {loading ? (
            <Loader2 size={15} className="global-search-icon is-spinning" aria-hidden="true" />
          ) : (
            <Search size={15} className="global-search-icon" aria-hidden="true" />
          )}
          <input
            ref={inputRef}
            type="text"
            className="global-search-input"
            placeholder="Search anything: pages, work centers, POs, lots, invoices…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => {
              setExpanded(true);
              setOpen(true);
            }}
            onKeyDown={handleKeyDown}
            tabIndex={expanded ? 0 : -1}
            aria-label="Global search"
            aria-expanded={showDropdown}
            aria-autocomplete="list"
            aria-controls="global-search-listbox"
            role="combobox"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="global-search-clear"
              onClick={() => {
                setQuery('');
                setEntityResults([]);
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          ) : (
            <kbd className="global-search-kbd" aria-hidden="true">
              {isMac ? '⌘K' : 'Ctrl K'}
            </kbd>
          )}
        </div>

        {showDropdown ? (
          <div
            className="global-search-dropdown"
            role="listbox"
            id="global-search-listbox"
            ref={listRef}
          >
            {results.length === 0 ? (
              <p className="global-search-status">
                {loading ? 'Searching…' : <>No results for &ldquo;{trimmed}&rdquo;</>}
              </p>
            ) : (
              results.map((result, index) => {
                const prev = results[index - 1];
                const groupStart = !prev || prev.typeLabel !== result.typeLabel;
                return (
                  <Fragment key={`${result.type}-${result.id}`}>
                    {groupStart ? (
                      <div className="global-search-group" role="presentation">
                        {result.type === 'page' ? 'Pages' : result.typeLabel}
                      </div>
                    ) : null}
                    <button
                      type="button"
                      role="option"
                      data-index={index}
                      aria-selected={index === activeIndex}
                      className={`global-search-result${index === activeIndex ? ' is-active' : ''}`}
                      onMouseMove={() => setActiveIndex(index)}
                      onClick={() => selectResult(result)}
                    >
                      <span className="global-search-result-title">
                        <Highlight text={result.title} query={trimmed} />
                      </span>
                      {result.subtitle ? (
                        <span className="global-search-result-subtitle">
                          <Highlight text={result.subtitle} query={trimmed} />
                        </span>
                      ) : null}
                    </button>
                  </Fragment>
                );
              })
            )}
            {loading && results.length > 0 ? (
              <p className="global-search-status global-search-status--inline">Searching…</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
