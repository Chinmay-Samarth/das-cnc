import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ImagePlus, Pencil, Plus, Trash2, X } from 'lucide-react';
import api from '../api/client';
import { appConfirm } from '../components/dialog';
import ImageLightbox from '../components/shared/ImageLightBox';
import InvoicePdfViewer from '../components/Invoices/InvoicePdfViewer';
import { SkeletonList, StatusBadge } from '../components/mes';
import MasterItemSelect from '../girn/MasterItemSelect';
import { useSocket } from '../socket/socketContext';
import { mediaUrl } from '../utils/mediaUrl';
import { formatDisplayDate } from '../utils/dateFormat';

const CHILD_TYPE_OPTIONS = [
  { value: 'raw-material', label: 'Raw Material', masterSlug: 'raw-material', category: 'raw_material' },
  { value: 'component', label: 'Component', masterSlug: 'component', category: 'component' },
  { value: 'tool', label: 'Tool', masterSlug: 'tool', category: 'tool' },
];

const TYPE_LABELS = {
  'raw-material': 'Raw Material',
  component: 'Component',
  tool: 'Tool',
};

/** Depth-first list of every BOM line, sub-assembly lines indented under their parent. */
export function flattenBomTree(tree, depth = 0, out = []) {
  for (const node of tree || []) {
    if (node.cyclic) continue;
    out.push({ node, depth });
    if (node.children?.length) flattenBomTree(node.children, depth + 1, out);
  }
  return out;
}

/** BOM lines + drawing for one component, kept live over the BOM socket room. */
export function useComponentBom(slug, recordId, enabled = true) {
  const base = `/masters/${slug}/records/${recordId}/bom`;
  const [version, setVersion] = useState(null);
  const [tree, setTree] = useState([]);
  const [hasActive, setHasActive] = useState(false);
  const [image, setImage] = useState(null);
  const [loading, setLoading] = useState(enabled);
  const [saving, setSaving] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const { subscribe, joinBomRoom, leaveBomRoom } = useSocket();

  const applyBom = useCallback((data) => {
    setVersion(data.version || null);
    setTree(data.tree || []);
    if (data.has_active_version != null || data.is_active != null) {
      setHasActive(data.has_active_version === true || data.is_active === true);
    }
  }, []);

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const [bomRes, imageRes] = await Promise.all([
        api.get(base),
        api.get(`${base}/image`).catch(() => ({ data: { image: null } })),
      ]);
      applyBom(bomRes.data);
      setImage(imageRes.data?.image || null);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load BOM.');
    } finally {
      setLoading(false);
    }
  }, [applyBom, base, enabled]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!enabled) return undefined;
    joinBomRoom(recordId);
    const unsubscribe = subscribe('bom:updated', (payload) => {
      if (payload?.recordId === recordId) load();
    });
    return () => {
      unsubscribe?.();
      leaveBomRoom(recordId);
    };
  }, [enabled, recordId, subscribe, joinBomRoom, leaveBomRoom, load]);

  const run = useCallback(
    async (fn, fallbackError) => {
      setSaving(true);
      setError(null);
      setMessage(null);
      try {
        const { data } = await fn();
        applyBom(data);
        setMessage(data.message || null);
        return true;
      } catch (err) {
        setError(err.response?.data?.error || fallbackError);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [applyBom]
  );

  const addLine = useCallback(
    (payload) =>
      run(
        () => api.post(`${base}/edges`, { parent_element_id: recordId, ...payload }),
        'Unable to add BOM line.'
      ),
    [base, recordId, run]
  );

  const updateLine = useCallback(
    (edgeId, payload) => run(() => api.patch(`${base}/edges/${edgeId}`, payload), 'Unable to update BOM line.'),
    [base, run]
  );

  const deleteLine = useCallback(
    (edgeId) => run(() => api.delete(`${base}/edges/${edgeId}`), 'Unable to remove BOM line.'),
    [base, run]
  );

  const activate = useCallback(
    () =>
      run(() => api.post(`${base}/activate`, { version_id: version?.id }), 'Unable to activate BOM.').then(
        (ok) => {
          if (ok) setHasActive(true);
          return ok;
        }
      ),
    [base, run, version?.id]
  );

  const uploadImage = useCallback(
    async (file) => {
      if (!file) return;
      setImageBusy(true);
      setError(null);
      try {
        const form = new FormData();
        form.append('image', file);
        const { data } = await api.post(`${base}/image`, form, { timeout: 180000 });
        setImage(data.image || null);
      } catch (err) {
        const status = err.response?.status;
        setError(
          err.response?.data?.error ||
            (status === 413
              ? 'File is too large to upload.'
              : `Unable to upload BOM drawing${status ? ` (HTTP ${status})` : ` (${err.message})`}.`)
        );
      } finally {
        setImageBusy(false);
      }
    },
    [base]
  );

  const removeImage = useCallback(async () => {
    setImageBusy(true);
    setError(null);
    try {
      await api.delete(`${base}/image`);
      setImage(null);
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to remove BOM drawing.');
    } finally {
      setImageBusy(false);
    }
  }, [base]);

  return {
    enabled,
    loading,
    saving,
    error,
    message,
    version,
    tree,
    lines: flattenBomTree(tree),
    hasActive,
    image,
    imageBusy,
    addLine,
    updateLine,
    deleteLine,
    activate,
    uploadImage,
    removeImage,
    reload: load,
  };
}

function RevTag({ edge, currentRevision }) {
  const added = edge?.added_revision;
  if (added == null) return <span className="af-plan-na">—</span>;
  const changed = edge.changed_revision;
  const title = [
    `Added in rev ${added}${edge.added_on ? ` (${formatDisplayDate(edge.added_on)})` : ''}`,
    changed != null
      ? `Last changed in rev ${changed}${edge.changed_on ? ` (${formatDisplayDate(edge.changed_on)})` : ''}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className="bom-rev-cell" title={title}>
      <span className={`bom-rev-tag${added === currentRevision ? ' bom-rev-tag--current' : ''}`}>R{added}</span>
      {changed != null ? (
        <span
          className={`bom-rev-tag bom-rev-tag--changed${changed === currentRevision ? ' bom-rev-tag--current' : ''}`}
        >
          ✎R{changed}
        </span>
      ) : null}
    </span>
  );
}

const RM_NAME_PARAMS = { display: 'name' };

/** Raw materials are picked by grade + size name; tools are limited to this component. */
function childFilterParams(childType, recordId) {
  if (childType === 'raw-material') return RM_NAME_PARAMS;
  if (childType === 'tool' && recordId) return { for_component: recordId };
  return undefined;
}

function AddLineRow({ recordId, saving, onAdd }) {
  const [childType, setChildType] = useState('raw-material');
  const [childId, setChildId] = useState('');
  const [childLabel, setChildLabel] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [uom, setUom] = useState('pcs');
  const [notes, setNotes] = useState('');
  const typeCfg = CHILD_TYPE_OPTIONS.find((o) => o.value === childType) || CHILD_TYPE_OPTIONS[0];

  async function submit() {
    if (!childId) return;
    const ok = await onAdd({
      child_element_id: childId,
      quantity: parseFloat(quantity) || 1,
      uom: uom.trim() || 'pcs',
      notes: notes.trim() || null,
    });
    if (ok) {
      setChildId('');
      setChildLabel('');
      setQuantity('1');
      setNotes('');
    }
  }

  return (
    <tr className="af-bom-add-row">
      <td className="af-plan-col-no">
        <span className="af-plan-dot" style={{ '--af-node-accent': '#94a3b8' }}>
          <Plus size={13} />
        </span>
      </td>
      <td>
        <select
          value={childType}
          disabled={saving}
          onChange={(e) => {
            setChildType(e.target.value);
            setChildId('');
            setChildLabel('');
          }}
        >
          {CHILD_TYPE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </td>
      <td>
        <MasterItemSelect
          masterSlug={typeCfg.masterSlug}
          category={typeCfg.category}
          value={childId}
          label={childLabel}
          onChange={(sel) => {
            setChildId(sel.master_record_id);
            setChildLabel(sel.master_record_label || '');
            if (sel.unit) setUom(sel.unit);
          }}
          filterParams={childFilterParams(childType, recordId)}
        />
      </td>
      <td>
        <input
          type="number"
          min="0.0001"
          step="any"
          value={quantity}
          disabled={saving}
          onChange={(e) => setQuantity(e.target.value)}
        />
      </td>
      <td>
        <input value={uom} disabled={saving} onChange={(e) => setUom(e.target.value)} />
      </td>
      <td />
      <td>
        <input
          value={notes}
          placeholder="Optional"
          disabled={saving}
          onChange={(e) => setNotes(e.target.value)}
        />
      </td>
      <td className="af-plan-col-actions">
        <button
          type="button"
          className="primary-button af-bom-add-btn"
          onClick={submit}
          disabled={saving || !childId}
        >
          Add
        </button>
      </td>
    </tr>
  );
}

function LineRow({ index, node, depth, currentRevision, readOnly, saving, onUpdate, onDelete }) {
  const { edge, label, slug, source } = node;
  const isLocal = source === 'local' || !source;
  const [editing, setEditing] = useState(false);
  const [quantity, setQuantity] = useState(String(edge?.quantity ?? ''));
  const [uom, setUom] = useState(edge?.uom || 'pcs');
  const [notes, setNotes] = useState(edge?.notes || '');
  const [childId, setChildId] = useState(edge?.child_element_id || '');
  const [childLabel, setChildLabel] = useState(label || '');
  const canEdit = !readOnly && isLocal && edge;
  const canSwap = slug === 'raw-material';

  function startEdit() {
    setQuantity(String(edge?.quantity ?? ''));
    setUom(edge?.uom || 'pcs');
    setNotes(edge?.notes || '');
    setChildId(edge?.child_element_id || '');
    setChildLabel(label || '');
    setEditing(true);
  }

  async function save() {
    const ok = await onUpdate(edge.id, {
      quantity: parseFloat(quantity),
      uom: uom.trim(),
      notes: notes.trim() || null,
      ...(canSwap && childId && childId !== edge.child_element_id ? { child_element_id: childId } : {}),
    });
    if (ok) setEditing(false);
  }

  return (
    <tr className={depth ? 'af-bom-row is-nested' : 'af-bom-row'}>
      <td className="af-plan-col-no">
        {depth ? null : (
          <span className="af-plan-dot" style={{ '--af-node-accent': '#b45309' }}>
            {index}
          </span>
        )}
      </td>
      <td>
        <span className={`af-bom-type af-bom-type--${slug || 'unknown'}`}>{TYPE_LABELS[slug] || slug || '—'}</span>
      </td>
      <td>
        {editing && canSwap ? (
          <MasterItemSelect
            masterSlug="raw-material"
            category="raw_material"
            value={childId}
            label={childLabel}
            filterParams={RM_NAME_PARAMS}
            onChange={(sel) => {
              if (!sel.master_record_id) return;
              setChildId(sel.master_record_id);
              setChildLabel(sel.master_record_label || '');
              if (sel.unit) setUom(sel.unit);
            }}
          />
        ) : (
          <div className="af-bom-item" style={{ paddingLeft: depth * 18 }}>
            {depth ? <span className="af-bom-branch" aria-hidden="true">↳</span> : null}
            <span className="af-bom-item-label">{label}</span>
            {!isLocal ? <span className="af-bom-sub">Sub-assembly BOM</span> : null}
          </div>
        )}
      </td>
      <td>
        {editing ? (
          <input type="number" min="0.0001" step="any" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        ) : (
          <span className="af-bom-cell">{edge?.quantity ?? '—'}</span>
        )}
      </td>
      <td>
        {editing ? (
          <input value={uom} onChange={(e) => setUom(e.target.value)} />
        ) : (
          <span className="af-bom-cell">{edge?.uom || '—'}</span>
        )}
      </td>
      <td>
        {isLocal ? <RevTag edge={edge} currentRevision={currentRevision} /> : <span className="af-plan-na">—</span>}
      </td>
      <td>
        {editing ? (
          <input value={notes} placeholder="Notes" onChange={(e) => setNotes(e.target.value)} />
        ) : (
          <span className={`af-bom-cell${edge?.notes ? '' : ' is-muted'}`} title={edge?.notes || ''}>
            {edge?.notes || '—'}
          </span>
        )}
      </td>
      <td className="af-plan-col-actions">
        {canEdit ? (
          editing ? (
            <>
              <button type="button" className="af-plan-icon" onClick={save} disabled={saving} title="Save" aria-label="Save">
                <Check size={14} />
              </button>
              <button
                type="button"
                className="af-plan-icon"
                onClick={() => setEditing(false)}
                disabled={saving}
                title="Cancel"
                aria-label="Cancel"
              >
                <X size={14} />
              </button>
            </>
          ) : (
            <>
              <button type="button" className="af-plan-icon" onClick={startEdit} disabled={saving} title="Edit" aria-label="Edit">
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="af-plan-icon is-danger"
                onClick={() => onDelete(edge.id, label)}
                disabled={saving}
                title="Remove line"
                aria-label="Remove line"
              >
                <Trash2 size={14} />
              </button>
            </>
          )
        ) : null}
      </td>
    </tr>
  );
}

/** BOM lines in the same table style as the activity plan. */
export function BomTable({ bom, recordId, readOnly = false, embedded = false }) {
  const { version, lines, saving, hasActive, error, message } = bom;
  const isDraft = version?.status === 'draft';
  let topIndex = 0;

  async function handleDelete(edgeId, label) {
    const ok = await appConfirm({
      title: 'Remove BOM line',
      message: `Remove "${label}" and any nested lines from this BOM?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (ok) await bom.deleteLine(edgeId);
  }

  return (
    <section className={`af-bom${embedded ? ' is-embedded' : ''}`}>
      <div className="af-section-head">
        <div className="af-section-title-row">
          <h3 className="af-section-title">Bill of Materials</h3>
          {version ? (
            <StatusBadge status={version.status}>
              {version.status} · rev {version.revision}
            </StatusBadge>
          ) : (
            <span className="af-empty-chip">No BOM yet</span>
          )}
        </div>
        <p className="af-section-hint">
          Raw materials here are counted and backflushed by the Raw Materials card.
          {isDraft && hasActive ? ' Editing a draft revision; activate it to replace the active BOM.' : ''}
        </p>
        {isDraft && !readOnly ? (
          <button
            type="button"
            className="primary-button af-section-action"
            onClick={bom.activate}
            disabled={saving || !lines.length}
          >
            Activate BOM
          </button>
        ) : null}
      </div>

      {error ? <p className="af-section-error">{error}</p> : null}
      {message && !error ? <p className="af-section-ok">{message}</p> : null}

      <table className="af-plan-table af-bom-table">
        <thead>
          <tr>
            <th className="af-plan-col-no">#</th>
            <th>Type</th>
            <th>Item</th>
            <th className="af-bom-col-qty">Qty</th>
            <th className="af-bom-col-uom">UOM</th>
            <th
              className="af-bom-col-rev"
              title="R = revision the line was added in · ✎R = revision it was last changed in"
            >
              Rev
            </th>
            <th>Notes</th>
            <th className="af-plan-col-actions" aria-label="Line actions" />
          </tr>
        </thead>
        <tbody>
          {lines.map(({ node, depth }) => {
            if (!depth) topIndex += 1;
            return (
              <LineRow
                key={`${node.edge?.id || node.recordId}-${depth}`}
                index={topIndex}
                node={node}
                depth={depth}
                currentRevision={version?.revision}
                readOnly={readOnly}
                saving={saving}
                onUpdate={bom.updateLine}
                onDelete={handleDelete}
              />
            );
          })}
          {!lines.length ? (
            <tr>
              <td colSpan={8} className="af-bom-empty">
                No BOM lines yet. Add the raw materials used to make this component.
              </td>
            </tr>
          ) : null}
          {!readOnly ? <AddLineRow recordId={recordId} saving={saving} onAdd={bom.addLine} /> : null}
        </tbody>
      </table>
    </section>
  );
}

/** BOMs tab: just the component's BOM drawing, full width. */
export function BomDrawingTab({ slug, recordId }) {
  const bom = useComponentBom(slug, recordId);
  if (bom.loading) return <SkeletonList embedded showHeader={false} showFilters={false} />;
  return <BomDrawing bom={bom} />;
}

/** Full-width BOM drawing; same upload / replace / preview behaviour as a master image field. */
export function BomDrawing({ bom, readOnly = false }) {
  const inputRef = useRef(null);
  const [lightbox, setLightbox] = useState(false);
  const { image, imageBusy } = bom;
  const src = image?.image_url ? mediaUrl(image.image_url) : null;
  const isPdf = /\.pdf($|\?)/i.test(image?.file_name || '') || /\.pdf($|\?)/i.test(image?.image_url || '');

  async function handleRemove() {
    const ok = await appConfirm({
      title: 'Remove BOM drawing',
      message: 'Remove the BOM drawing from this component?',
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (ok) await bom.removeImage();
  }

  return (
    <section className="af-bom-drawing">
      {bom.error ? <p className="af-section-error">{bom.error}</p> : null}
      <div className="af-section-head">
        <div className="af-section-title-row">
          <h3 className="af-section-title">BOM drawing</h3>
          {image?.updated_at ? (
            <span className="af-section-meta">Updated {formatDisplayDate(image.updated_at)}</span>
          ) : null}
        </div>
        {!readOnly ? (
          <div className="af-section-actions">
            {src ? (
              <button type="button" className="neutral-button" onClick={handleRemove} disabled={imageBusy}>
                Remove
              </button>
            ) : null}
            <button
              type="button"
              className="primary-button"
              onClick={() => inputRef.current?.click()}
              disabled={imageBusy}
            >
              <ImagePlus size={16} />
              {imageBusy ? 'Uploading…' : src ? 'Replace file' : 'Upload image or PDF'}
            </button>
            <input
              ref={inputRef}
              type="file"
              accept="image/*,application/pdf,.pdf"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) bom.uploadImage(file);
              }}
            />
          </div>
        ) : null}
      </div>

      {src && isPdf ? (
        <div className="af-bom-drawing-pdf">
          <InvoicePdfViewer
            file={image.image_url}
            fileName={image.file_name || 'bom.pdf'}
            title={image.file_name || 'BOM drawing'}
            heading=""
          />
        </div>
      ) : src ? (
        <button type="button" className="af-bom-drawing-frame" onClick={() => setLightbox(true)} title="Open full size">
          <img src={src} alt={image.file_name || 'BOM drawing'} className="af-bom-drawing-img" />
        </button>
      ) : (
        <button
          type="button"
          className="af-bom-drawing-empty"
          onClick={() => !readOnly && inputRef.current?.click()}
          disabled={readOnly || imageBusy}
        >
          <ImagePlus size={22} strokeWidth={1.5} />
          <span>{readOnly ? 'No BOM drawing uploaded' : 'Upload the BOM drawing (image or PDF)'}</span>
        </button>
      )}

      {lightbox && src ? (
        <ImageLightbox src={src} alt={image.file_name || 'BOM drawing'} onClose={() => setLightbox(false)} />
      ) : null}
    </section>
  );
}
