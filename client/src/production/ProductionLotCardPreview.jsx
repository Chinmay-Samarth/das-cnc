import { useEffect, useMemo, useState } from 'react';
import api from '../api/client';
import { LotCardSheet } from '../components/mes/ShopCardPrint';
import { formatDisplayDate } from '../utils/dateFormat';

const CLOSED_LOT_STATUSES = new Set(['dispatched', 'merged', 'cancelled']);

function formatQty(n) {
  if (n == null || n === '') return '';
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n);
  return Number.isInteger(v) ? String(v) : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function byNewest(a, b) {
  return String(b.created_at || '').localeCompare(String(a.created_at || ''));
}

/** Current lot card as printed so far; a blank card until the first lot is minted. */
export default function ProductionLotCardPreview({ card, lots, pointer, refreshKey }) {
  const candidates = useMemo(() => {
    const list = (lots || []).filter((l) => l?.id && l.status !== 'merged');
    const open = list.filter((l) => !CLOSED_LOT_STATUSES.has(String(l.status))).sort(byNewest);
    return open.length ? open : list.sort(byNewest).slice(0, 1);
  }, [lots]);

  const defaultLotId =
    (pointer?.lot_id && candidates.some((l) => l.id === pointer.lot_id) && pointer.lot_id) ||
    candidates[0]?.id ||
    null;
  const [pickedId, setPickedId] = useState(null);
  const lotId = candidates.some((l) => l.id === pickedId) ? pickedId : defaultLotId;
  const lot = candidates.find((l) => l.id === lotId) || null;

  const [lines, setLines] = useState(null);
  const [operations, setOperations] = useState([]);
  const [loadedFor, setLoadedFor] = useState(null);

  useEffect(() => {
    if (!lotId) {
      setLines(null);
      setOperations([]);
      setLoadedFor(null);
      return undefined;
    }
    let cancelled = false;
    api
      .get(`/production/lots/${lotId}`)
      .then(({ data }) => {
        if (cancelled) return;
        setLines(data.card_lines || []);
        setOperations(data.card_operations || []);
        setLoadedFor(lotId);
      })
      .catch(() => {
        if (cancelled) return;
        setLines([]);
        setOperations([]);
        setLoadedFor(lotId);
      });
    return () => {
      cancelled = true;
    };
  }, [lotId, refreshKey]);

  const sheetLines = useMemo(
    () =>
      (lines || []).map((line) => ({
        operation: line.operation,
        date: line.date ? formatDisplayDate(line.date) : '',
        operator: line.operator || '',
        quantity: formatQty(line.quantity),
      })),
    [lines]
  );

  const ready = lot && loadedFor === lotId;

  return (
    <aside className="pc-lot-card-tile">
      <div className="pc-lot-card-head">
        <span className="pc-lot-card-title">Lot card</span>
        {lot ? (
          <span className="pc-lot-card-status">{String(lot.status || '').replace(/_/g, ' ')}</span>
        ) : null}
      </div>

      {candidates.length > 1 ? (
        <div className="pc-lot-card-picker" role="tablist" aria-label="Lots on this card">
          {candidates.map((l) => (
            <button
              key={l.id}
              type="button"
              role="tab"
              aria-selected={l.id === lotId}
              className={`pc-lot-card-chip${l.id === lotId ? ' is-active' : ''}`}
              onClick={() => setPickedId(l.id)}
            >
              {l.lot_number || 'Lot'}
            </button>
          ))}
        </div>
      ) : null}

      <div className={`pc-lot-card-sheet${lot ? '' : ' is-blank'}`}>
        {lot ? (
          <LotCardSheet
            lotNumber={lot.lot_number}
            componentName={card?.component_label}
            operations={operations}
            lines={ready ? sheetLines : []}
          />
        ) : (
          <LotCardSheet lines={[]} />
        )}
      </div>

      <p className="pc-lot-card-note">
        {lot ? 'Rows fill in as each operation is completed.' : 'Lot not generated yet.'}
      </p>
    </aside>
  );
}
