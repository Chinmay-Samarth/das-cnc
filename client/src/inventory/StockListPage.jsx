import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api from '../api/client';
import { GIRN_CATEGORIES } from '../girn/girnCategoryConfig';
import { ListPage, EmptyState, SkeletonList } from '../components/mes';
import { useSocket } from '../socket/socketContext';
import { formatDisplayDateTime } from '../utils/dateFormat';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import FormSearchSelect from '../components/shared/FormSearchSelect';

const fmt = (val) =>
  val == null || isNaN(Number(val)) ? '—' : Number(val).toLocaleString('en-IN');

const CATEGORY_OPTIONS = Object.entries(GIRN_CATEGORIES)
  .filter(([, cfg]) => cfg.updatesStock)
  .map(([value, cfg]) => ({ value, label: cfg.label }));

const CATEGORY_COLORS = {
  raw_material: '#3730a3',
  component: '#166534',
  tool: '#854d0e',
  oil: '#1d4ed8',
  gauge: '#9d174d',
};

function CategoryBadge({ category, label }) {
  const color = CATEGORY_COLORS[category] || '#374151';
  return (
    <span
      style={{
        padding: '2px 10px',
        borderRadius: 99,
        fontSize: 12,
        fontWeight: 600,
        background: `${color}18`,
        color,
        whiteSpace: 'nowrap',
      }}
    >
      {label || category}
    </span>
  );
}

function formatDate(iso) {
  return formatDisplayDateTime(iso);
}

export default function StockListPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { subscribe } = useSocket();
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [sortKey, setSortKey] = useState('current_stock');
  const [sortAsc, setSortAsc] = useState(false);
  const [highlightMasterId, setHighlightMasterId] = useState(null);

  const LIMIT = 50;

  useEffect(() => {
    const category = searchParams.get('category');
    const masterRecordId = searchParams.get('master_record_id');
    if (category) setCategoryFilter(category);
    if (masterRecordId) setHighlightMasterId(masterRecordId);
  }, [searchParams]);

  const loadSummary = useCallback(async () => {
    const { data } = await api.get('/inventory/stock/summary');
    setSummary(data.summary || []);
  }, []);

  const loadStock = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      const params = {
        page,
        limit: LIMIT,
        sort: sortKey,
        order: sortAsc ? 'asc' : 'desc',
      };
      if (categoryFilter !== 'all') params.category = categoryFilter;
      if (search.trim()) params.search = search.trim();
      if (highlightMasterId) params.master_record_id = highlightMasterId;

      const { data } = await api.get('/inventory/stock', { params });
      setRows(data.rows || []);
      setTotal(data.total || 0);
    } catch (err) {
      console.error('Stock load error:', err);
      setError(err.response?.data?.error || 'Unable to load stock.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [page, categoryFilter, search, sortKey, sortAsc, highlightMasterId]);

  useEffect(() => { loadSummary(); }, [loadSummary]);
  useEffect(() => { loadStock(); }, [loadStock]);
  useEffect(() => { setPage(1); }, [categoryFilter, search, sortKey, sortAsc]);

  useEffect(() => {
    return subscribe('inventory:updated', () => {
      loadSummary();
      loadStock({ silent: true });
    });
  }, [subscribe, loadSummary, loadStock]);

  const handleSort = (key) => {
    if (sortKey === key) setSortAsc((v) => !v);
    else { setSortKey(key); setSortAsc(false); }
  };

  const openRow = (row) => {
    if (row.item_category === 'component' && row.master_record_id) {
      navigate(`/masters/component/records/${row.master_record_id}?view=stock`);
    } else {
      navigate(`/stock/${row.id}`);
    }
  };

  const sortArrow = (key) => (sortKey === key ? (sortAsc ? ' ▲' : ' ▼') : '');

  const summaryByCategory = Object.fromEntries(summary.map((s) => [s.category, s]));
  const totalPages = Math.max(1, Math.ceil(total / LIMIT));

  return (
    <ListPage
      eyebrow="Inventory"
      title="Stock"
      subtitle="Current balances by item and lot. Click a component to see stock at each workflow step."
      error={error}
    >
      <section className="stock-category-section" aria-label="Stock by category">
        <div className="inventory-metrics-grid">
          {CATEGORY_OPTIONS.map(({ value, label }) => {
            const entry = summaryByCategory[value] || { total_rows: 0, total_qty: 0 };
            const active = categoryFilter === value;
            return (
              <button
                key={value}
                type="button"
                className={`stock-category-tile${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => setCategoryFilter(active ? 'all' : value)}
              >
                <span className="stock-category-tile-label">{label}</span>
                <span className="stock-category-tile-value">{fmt(entry.total_qty)}</span>
                <span className="stock-category-tile-meta">
                  {entry.total_rows} lot{entry.total_rows === 1 ? '' : 's'}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <div className="list-page-filters">
        <div className="employees-actions">
          <input
            type="search"
            placeholder="Search items..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="search-input"
            aria-label="Search stock"
          />
          <div className="list-filter-select">
            <FormSearchSelect
              value={categoryFilter === 'all' ? '' : categoryFilter}
              onChange={(value) => setCategoryFilter(value || 'all')}
              options={CATEGORY_OPTIONS}
              placeholder="All categories"
              emptyMessage="No categories"
              searchable={CATEGORY_OPTIONS.length > 6}
            />
          </div>
        </div>
      </div>

      {loading ? <SkeletonList embedded showHeader={false} showFilters={false} /> : null}

      {!loading && rows.length === 0 ? (
        <EmptyState title="No stock rows found" description="Try adjusting your search or category filter." />
      ) : !loading ? (
        <>
        <div className="employees-table-wrap">
            <table className="app-table">
              <thead>
                <tr>
                  <th className="col-sno">#</th>
                  <th onClick={() => handleSort('category')}>
                    Category<span className="sort-indicator">{sortArrow('category')}</span>
                  </th>
                  <th onClick={() => handleSort('label')}>
                    Item<span className="sort-indicator">{sortArrow('label')}</span>
                  </th>
                  <th>Lot</th>
                  <th onClick={() => handleSort('current_stock')}>
                    Qty<span className="sort-indicator">{sortArrow('current_stock')}</span>
                  </th>
                  <th>Unit</th>
                  <th className="hide-mobile">Last movement</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr
                    key={row.id}
                    role="button"
                    tabIndex={0}
                    className={`stock-row${
                      highlightMasterId && row.master_record_id === highlightMasterId ? ' is-highlighted' : ''
                    }`}
                    onClick={() => openRow(row)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') openRow(row);
                    }}
                  >
                    <td className="col-sno">{(page - 1) * LIMIT + index + 1}</td>
                    <td>
                      <CategoryBadge category={row.item_category} label={row.category_label} />
                    </td>
                    <td>
                      <strong>{row.item_label}</strong>
                    </td>
                    <td>{row.lot_number || '—'}</td>
                    <td>{fmt(row.current_stock)}</td>
                    <td>{row.unit || '—'}</td>
                    <td className="hide-mobile">{formatDate(row.last_movement_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

        {!loading && totalPages > 1 ? (
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 16 }}>
            <button
              type="button"
              className="neutral-button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              <ChevronLeft size={16} />
              Previous
            </button>
            <span className="muted">Page {page} of {totalPages}</span>
            <button
              type="button"
              className="neutral-button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
              <ChevronRight size={16} />
            </button>
          </div>
        ) : null}
        </>
      ) : null}
    </ListPage>
  );
}
