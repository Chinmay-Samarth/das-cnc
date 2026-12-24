import { useNavigate } from 'react-router-dom';
import { EmptyState } from '../../components/mes';
import DelayedProductionTable from '../../notifications/DelayedProductionTable';

export default function DelayedOperationsPanel({ lateOperations }) {
  const navigate = useNavigate();
  const items = lateOperations?.items || [];
  const total = lateOperations?.count ?? items.length;

  if (!items.length) {
    return (
      <EmptyState
        title="No delayed operations"
        description="Every lot is within its step's lead days."
      />
    );
  }

  const rows = items.map((r) => ({
    n: { id: `${r.lot_id}-${r.node_id}`, status: 'read' },
    p: {
      lot_id: r.lot_id,
      lot_number: r.lot_number,
      master_record_id: r.master_record_id,
      component: r.component_name,
      step_no: r.step_no,
      step_label: r.step_label,
      resource_label: r.resource_label,
      qty: r.qty,
      due_at: r.due_at,
    },
    hours: Number(r.late_hours) || 0,
  }));

  function open(n) {
    const row = rows.find((x) => x.n.id === n.id);
    const id = row?.p.master_record_id;
    navigate(id ? `/masters/component/records/${id}?view=stock` : '/notifications?view=delayed');
  }

  return (
    <>
      {total > items.length ? (
        <p className="notif-delay-more">
          Showing {items.length} of {total}, most late first
        </p>
      ) : null}
      <DelayedProductionTable rows={rows} onOpen={open} embedded />
    </>
  );
}
