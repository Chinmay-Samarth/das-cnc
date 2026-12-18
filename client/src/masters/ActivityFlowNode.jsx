import { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import { getActivityTypeMeta } from './activityFlowTypes';

/** One name + one detail line; the rest lives in the Details panel. */
function ActivityFlowNode({ data, selected }) {
  const meta = getActivityTypeMeta(data.activity_type);
  const label = data.label || meta.label;
  const showType = label.trim().toLowerCase() !== meta.label.toLowerCase();
  const detail =
    data.activity_type === 'outsource' ? data.supplier_name : data.work_center_code;

  return (
    <div
      className={`af-node af-node--${meta.shape || 'card'}${selected ? ' is-selected' : ''}`}
      style={{ '--af-node-accent': meta.color }}
      title={meta.label}
    >
      <Handle type="target" position={Position.Top} className="af-handle" isConnectable={false} />
      <div className="af-node-body">
        {showType ? <span className="af-node-type">{meta.label}</span> : null}
        <div className="af-node-label">{label}</div>
        {detail ? <div className="af-node-meta">{detail}</div> : null}
      </div>
      <Handle type="source" position={Position.Bottom} className="af-handle" isConnectable={false} />
    </div>
  );
}

export default memo(ActivityFlowNode);
