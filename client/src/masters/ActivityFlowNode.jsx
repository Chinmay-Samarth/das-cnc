import { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import { getActivityTypeMeta } from './activityFlowTypes';

/** One name + one detail line; the rest lives in the Details panel. */
function ActivityFlowNode({ data, selected }) {
  const meta = getActivityTypeMeta(data.activity_type);
  const label = data.label || meta.label;
  const showType = label.trim().toLowerCase() !== meta.label.toLowerCase();
  const detail =
    data.detail_text ??
    (data.activity_type === 'outsource' ? data.supplier_name : data.work_center_code);

  const trackClass = data.track_status ? ` is-track-${data.track_status}` : '';

  return (
    <div
      className={`af-node af-node--${meta.shape || 'card'}${selected ? ' is-selected' : ''}${trackClass}`}
      style={{ '--af-node-accent': meta.color }}
      title={meta.label}
    >
      <Handle type="target" position={Position.Top} className="af-handle" isConnectable={false} />
      <div className="af-node-body">
        {showType ? <span className="af-node-type">{meta.label}</span> : null}
        <div className="af-node-label">{label}</div>
        {detail ? <div className="af-node-meta">{detail}</div> : null}
        {data.bom_items?.length ? (
          <ul className="af-node-bom">
            {data.bom_items.map((item) => (
              <li key={item.key}>
                <span className="af-node-bom-name">{item.label}</span>
                <span className="af-node-bom-qty">{item.qty}</span>
              </li>
            ))}
            {data.bom_more ? <li className="af-node-bom-more">+{data.bom_more} more</li> : null}
          </ul>
        ) : null}
        {data.status_text ? (
          <div className={`af-node-status is-${data.track_status || 'pending'}`}>
            <span className="af-node-status-dot" aria-hidden="true" />
            {data.status_text}
          </div>
        ) : null}
      </div>
      <Handle type="source" position={Position.Bottom} className="af-handle" isConnectable={false} />
    </div>
  );
}

export default memo(ActivityFlowNode);
