import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import api from '../api/client';
import { useSocket } from '../socket/socketContext';
import { formatDisplayDateTime } from '../utils/dateFormat';
import { PageHeader, AlertBanner, SkeletonDetail } from '../components/mes';

const fmt = (val) =>
  val == null || isNaN(Number(val)) ? '—' : Number(val).toLocaleString('en-IN');

function formatDate(iso) {
  return formatDisplayDateTime(iso);
}

export default function StockDetailPage() {
  const { id } = useParams();
  const { subscribe } = useSocket();
  const [stock, setStock] = useState(null);
  const [ledger, setLedger] = useState([]);
  const [toolInstances, setToolInstances] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      const { data } = await api.get(`/inventory/stock/${id}`);
      setStock(data.stock);
      setLedger(data.ledger || []);
      if (data.stock?.item_category === 'tool' && data.stock?.master_record_id) {
        const ti = await api.get('/tool-instances', {
          params: { master_record_id: data.stock.master_record_id },
        });
        setToolInstances(ti.data.tool_instances || []);
      } else {
        setToolInstances([]);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load stock detail.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    return subscribe('inventory:updated', (payload) => {
      if (
        !payload?.stockId ||
        payload.stockId === id ||
        (stock?.master_record_id && payload.masterRecordId === stock.master_record_id)
      ) {
        load({ silent: true });
      }
    });
  }, [subscribe, load, id, stock?.master_record_id]);

  const masterLink = stock?.master_slug && stock?.master_record_id
    ? `/masters/${stock.master_slug}/records/${stock.master_record_id}`
    : null;

  return (
    <main className="mes-shell">
      <PageHeader
        eyebrow="Inventory"
        title={stock?.item_label || 'Stock detail'}
        subtitle={stock ? `${stock.category_label || stock.item_category}${stock.lot_number ? ` · Lot ${stock.lot_number}` : ''}` : ''}
      />

      <section className="mes-card form-card">
        {loading ? (
          <SkeletonDetail showHeader={false} showTabs={false} showMetrics={false} />
        ) : error ? (
          <AlertBanner tone="danger">{error}</AlertBanner>
        ) : !stock ? (
          <p className="muted">Stock not found.</p>
        ) : (
          <>
            <div className="employee-detail-grid" style={{ marginBottom: 24, borderBottom: '' }}>
              <div>
                <p className="employee-detail-label">Category</p>
                <p className="employee-detail-value">{stock.category_label}</p>
              </div>
              <div>
                <p className="employee-detail-label">Current stock</p>
                <p className="employee-detail-value">{fmt(stock.current_stock)} {stock.unit}</p>
              </div>
              <div>
                <p className="employee-detail-label">Lot number</p>
                <p className="employee-detail-value">{stock.lot_number || '—'}</p>
              </div>
              <div>
                <p className="employee-detail-label">Master record</p>
                <p className="employee-detail-value">
                  {masterLink ? (
                    <Link to={masterLink}>{stock.item_label}</Link>
                  ) : (
                    stock.item_label
                  )}
                </p>
              </div>
            </div>


            <h2 className='card-header'>Movement history</h2>
            <div className="attendance-table-wrap">
              <table className="app-table">
                <thead>
                  <tr>
                    <th className="col-sno">#</th>
                    <th>Date</th>
                    <th>Change</th>
                    <th>Balance after</th>
                    <th>Reason</th>
                    <th>Reference</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((entry, index) => (
                    <tr key={entry.id}>
                      <td className="col-sno">{index + 1}</td>
                      <td>{formatDate(entry.created_at)}</td>
                      <td style={{ color: Number(entry.change_qty) >= 0 ? '#166534' : '#991b1b', fontWeight: 600 }}>
                        {Number(entry.change_qty) >= 0 ? '+' : ''}{fmt(entry.change_qty)}
                      </td>
                      <td>{fmt(entry.balance_after)}</td>
                      <td>{entry.reason === 'opening_stock'
                        ? (entry.item_category === 'raw_material' ? 'Opening stock' : 'Initial setup')
                        : entry.reason}</td>
                      <td className='neutral-button' style={{color: ' blue'}}>
                        {entry.reason === 'girn' && entry.reference_id ? (
                          <Link to={`/girn/${entry.reference_id}`}>
                            {entry.girn_number || entry.reference_id.slice(0, 8)}
                          </Link>
                        ) : entry.reason === 'backflush' && entry.production_lot_number ? (
                          <Link to={`/production/lots/${entry.reference_id}`}>
                            Lot {entry.production_lot_number}
                          </Link>
                        ) : entry.reason === 'backflush' ? (
                          <Link to={`/production/cards/${entry.reference_id}`}>
                          {entry.production_card_number || entry.note || 'Backflush'}
                          </Link>
                        ) : (
                          entry.note || '—'
                        )}
                      </td>
                    </tr>
                  ))}
                  {ledger.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="muted">No ledger entries yet.</td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>

            {stock?.item_category === 'tool' && toolInstances.length > 0 ? (
              <div style={{ marginTop: 24 }}>
                <h3>Tool instances</h3>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th className="col-sno">#</th>
                      <th>Serial</th>
                      <th>Life remaining</th>
                      <th>Life total</th>
                      <th>Status</th>
                      <th>Received</th>
                    </tr>
                  </thead>
                  <tbody>
                    {toolInstances.map((ti, index) => (
                      <tr key={ti.id}>
                        <td className="col-sno">{index + 1}</td>
                        <td>{ti.serial_number}</td>
                        <td>{fmt(ti.life_remaining)}</td>
                        <td>{fmt(ti.life_total)}</td>
                        <td>{ti.status}</td>
                        <td>{formatDate(ti.received_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </>
        )}
      </section>
    </main>
  );
}
