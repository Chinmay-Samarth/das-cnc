import { useNavigate } from 'react-router-dom';
import { EmptyState } from '../../components/mes';
import { formatDisplayDateTime } from '../../utils/dateFormat';

export default function LateOperationsPanel({ lateOperations }) {
  const navigate = useNavigate();
  const items = lateOperations?.items || [];

  if (!items.length) {
    return (
      <EmptyState
        title="No late operations"
        description="Every lot is within its step's lead days."
      />
    );
  }

  function open(row) {
    navigate(`/masters/component/records/${row.master_record_id}?view=stock`);
  }

  return (
    <div className="late-ops">
      {lateOperations.count > items.length ? (
        <p className="late-ops-more">
          Showing {items.length} of {lateOperations.count}, most late first
        </p>
      ) : null}
      <div className="late-ops-scroll">
        <table className="late-ops-table">
          <thead>
            <tr>
              <th>Lot</th>
              <th>Component</th>
              <th>Step</th>
              <th>Work center / Supplier</th>
              <th>Due</th>
              <th className="late-ops-num">Late by</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr
                key={`${row.lot_id}-${row.node_id}`}
                tabIndex={0}
                onClick={() => open(row)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') open(row);
                }}
              >
                <td className="late-ops-lot">{row.lot_number || '—'}</td>
                <td>{row.component_name || '—'}</td>
                <td>
                  <div className="late-ops-step-cell">
                    {row.step_no ? <span className="late-ops-step">{row.step_no}</span> : null}
                    <span>{row.step_label}</span>
                  </div>
                </td>
                <td>{row.resource_label || '—'}</td>
                <td className="late-ops-due">{formatDisplayDateTime(row.due_at)}</td>
                <td className="late-ops-num late-ops-late">{row.late_label}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
