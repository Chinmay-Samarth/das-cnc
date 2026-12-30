// =============================================================================
// MasterForm.jsx
// Generic form renderer for all dynamic masters.
// Reads schema from /api/masters/:slug/schema and renders tabs, flat fields,
// and repeatable section tables. Handles all field types including file uploads
// and relation dropdowns.
//
// Usage:
//   <MasterForm slug="raw-material" recordId={id} onSave={handleSave} />
//   recordId = undefined → create mode
//   recordId = uuid      → edit mode
// =============================================================================

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { Plus, X, Check, ImageIcon, UploadCloud, FileText, ExternalLink, Trash2, Undo2 } from 'lucide-react'
import api from '../api/client'   // your existing axios instance
import { mediaUrl } from '../utils/mediaUrl'
import { PageHeader, AlertBanner, SkeletonForm, SlidingPillBar, FilePicker } from '../components/mes'
import StatusBadge from '../components/mes/StatusBadge'
import FormSearchSelect from '../components/shared/FormSearchSelect'
import DateInput from '../components/mes/DateInput';

function RecordImageField({ file, existingUrl, onPick, onRemove, disabled }) {
  const previewUrl = useMemo(() => (file ? URL.createObjectURL(file) : null), [file])
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl) }, [previewUrl])
  const shown = previewUrl || mediaUrl(existingUrl)

  return (
    <div className="mf-record-image">
      <div className="mf-record-image-thumb">
        {shown ? <img src={shown} alt="" /> : <ImageIcon size={28} aria-hidden="true" />}
      </div>
      <div className="mf-record-image-body">
        <span className="mf-record-image-label">Image</span>
        <div className="mf-record-image-actions">
          <FilePicker
            id="record-image"
            accept="image/*"
            disabled={disabled}
            fileName={file?.name}
            label={shown ? 'Replace image' : 'Choose image'}
            onChange={onPick}
          />
          {shown ? (
            <button type="button" className="mes-btn mes-btn-ghost mes-btn-sm is-danger" disabled={disabled} onClick={onRemove}>
              Remove
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

// ─── Constants ───────────────────────────────────────────────────────────────

const FIELD_TYPES_WITH_FULL_WIDTH = ['textarea']

// ─── Utility ─────────────────────────────────────────────────────────────────

function buildEmptyFlat(sections) {
  const flat = {}
  for (const s of sections) {
    if (s.is_repeatable) continue
    flat[s.slug] = {}
    for (const f of s.fields) flat[s.slug][f.slug] = ''
  }
  return flat
}

function buildEmptyRepeatable(sections) {
  const rep = {}
  for (const s of sections) {
    if (!s.is_repeatable) continue
    rep[s.slug] = []
  }
  return rep
}

function buildEmptyRow(fields) {
  const row = {}
  for (const f of fields) row[f.slug] = ''
  return row
}

// ─── Sub-components ──────────────────────────────────────────────────────────

// Relation field — searchable dropdown backed by /api/masters/:slug/lookup
function RelationField({ field, value, onChange, disabled }) {
  const [selectedLabel, setSelectedLabel] = useState('')
  const relatedSlug = field.related_master_slug

  useEffect(() => {
    if (!value || !relatedSlug) { setSelectedLabel(''); return undefined }
    let cancelled = false
    api.get(`/masters/${relatedSlug}/lookup`, { params: { record_id: value } })
      .then((res) => {
        const match = Array.isArray(res.data) ? res.data.find((o) => o.record_id === value) : null
        if (!cancelled && match) setSelectedLabel(match.label)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [value, relatedSlug])

  const fetchOptions = useCallback(async (term) => {
    if (!relatedSlug) return []
    const res = await api.get(`/masters/${relatedSlug}/lookup`, { params: { search: term || '' } })
    return Array.isArray(res.data) ? res.data : []
  }, [relatedSlug])

  return (
    <FormSearchSelect
      value={value || ''}
      selectedLabel={selectedLabel}
      onChange={(next, option) => {
        setSelectedLabel(option?.label || '')
        onChange(next || '')
      }}
      fetchOptions={fetchOptions}
      placeholder={`Select ${field.label.toLowerCase()}`}
      disabled={disabled}
      searchable
    />
  )
}

const MAX_UPLOAD_MB = 10
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i

function storedFileUrl(entry) {
  if (!entry) return null
  return typeof entry === 'string' ? entry : entry.url || null
}

function fileExtLabel(name) {
  const ext = String(name || '').split('?')[0].split('.').pop()
  return ext && ext.length <= 5 ? ext.toUpperCase() : 'FILE'
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function UploadDropzone({ multiple, disabled, compact, onFiles, accept }) {
  const inputRef = useRef(null)
  const [dragging, setDragging] = useState(false)

  function take(list) {
    const files = Array.from(list || [])
    if (files.length) onFiles(multiple ? files : [files[0]])
  }

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      className={`mf-dropzone${compact ? ' is-compact' : ''}${dragging ? ' is-dragging' : ''}${disabled ? ' is-disabled' : ''}`}
      onClick={() => !disabled && inputRef.current?.click()}
      onKeyDown={(e) => {
        if (disabled) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          inputRef.current?.click()
        }
      }}
      onDragOver={(e) => {
        if (disabled) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        if (!disabled) take(e.dataTransfer.files)
      }}
    >
      <span className="mf-dropzone-icon" aria-hidden="true"><UploadCloud size={compact ? 16 : 20} strokeWidth={1.75} /></span>
      <span className="mf-dropzone-text">
        <strong>{multiple ? 'Add files' : 'Upload a file'}</strong>
        <span> or drag and drop</span>
      </span>
      {!compact ? <span className="mf-dropzone-hint">Images, PDF or documents · up to {MAX_UPLOAD_MB} MB</span> : null}
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple={multiple}
        accept={accept}
        disabled={disabled}
        onChange={(e) => {
          take(e.target.files)
          e.target.value = ''
        }}
      />
    </div>
  )
}

function keptFileUrls(existing, removed = []) {
  if (!Array.isArray(existing)) return []
  return existing.map(storedFileUrl).filter((url) => url && !removed.includes(url))
}

function queuedFiles(value) {
  if (value instanceof File) return [value]
  return Array.isArray(value) ? value.filter((f) => f instanceof File) : []
}

// Drop one row from an index-keyed map and shift the later rows up
function shiftOutRow(byRow, rowIdx) {
  if (!byRow) return byRow
  const next = {}
  for (const [key, val] of Object.entries(byRow)) {
    const idx = Number(key)
    if (idx < rowIdx) next[idx] = val
    else if (idx > rowIdx) next[idx - 1] = val
  }
  return next
}

const FILE_STATUS = {
  new: { tone: 'assigned', label: 'Ready to upload' },
  removed: { tone: 'cancelled', label: 'Deletes on save' },
}

function FileRow({ file, url, name, status, onRemove, onUndo, onReplace, disabled }) {
  const previewUrl = useMemo(
    () => (file && String(file.type || '').startsWith('image/') ? URL.createObjectURL(file) : null),
    [file]
  )
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl) }, [previewUrl])
  const href = url ? mediaUrl(url) : null
  const thumb = previewUrl || (href && IMAGE_EXT.test(url) ? href : null)
  const displayName = file?.name || name
  const badge = FILE_STATUS[status]
  const removeLabel = status === 'saved' ? 'Delete' : 'Remove'

  return (
    <div className={`mf-file-row${status === 'removed' ? ' is-removed' : ''}`}>
      <span className="mf-file-row-thumb">
        {thumb ? <img src={thumb} alt="" /> : <FileText size={16} strokeWidth={1.75} aria-hidden="true" />}
      </span>
      <span className="mf-file-row-body">
        <span className="mf-file-row-name" title={displayName}>{displayName}</span>
        <span className="mf-file-row-meta">
          {badge ? <StatusBadge status={badge.tone}>{badge.label}</StatusBadge> : null}
          {file ? <span>{formatBytes(file.size)}</span> : <span>{fileExtLabel(url)}</span>}
        </span>
      </span>
      <span className="mf-file-row-actions">
        {href && !onUndo ? (
          <a
            className="mes-btn mes-btn-ghost mes-btn-icon"
            href={href}
            target="_blank"
            rel="noreferrer"
            title="Open file"
            aria-label={`Open ${displayName}`}
          >
            <ExternalLink size={16} strokeWidth={1.75} aria-hidden="true" />
          </a>
        ) : null}
        {onReplace ? (
          <button type="button" className="mes-btn mes-btn-ghost mes-btn-sm" disabled={disabled} onClick={onReplace}>
            Replace
          </button>
        ) : null}
        {onUndo ? (
          <button
            key="toggle"
            type="button"
            className="mes-btn mes-btn-ghost mes-btn-sm"
            disabled={disabled}
            onClick={onUndo}
            aria-label={`Undo delete ${displayName}`}
          >
            <Undo2 size={16} strokeWidth={1.75} aria-hidden="true" />
            Undo
          </button>
        ) : onRemove ? (
          <button
            key="toggle"
            type="button"
            className="mes-btn mes-btn-ghost mes-btn-icon is-danger"
            disabled={disabled}
            onClick={onRemove}
            title={`${removeLabel} file`}
            aria-label={`${removeLabel} ${displayName}`}
          >
            <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}
      </span>
    </div>
  )
}

// File field — single file with preview, replace and remove
function FileField({ field, value, onChange, disabled, existingUrl }) {
  const replaceRef = useRef(null)
  const savedUrl = storedFileUrl(existingUrl)
  const pickReplace = () => replaceRef.current?.click()

  return (
    <div className="mf-upload">
      {value instanceof File ? (
        <FileRow
          file={value}
          status="new"
          disabled={disabled}
          onReplace={pickReplace}
          onRemove={() => onChange(null)}
        />
      ) : savedUrl ? (
        <FileRow
          url={savedUrl}
          name={field.label}
          status="saved"
          disabled={disabled}
          onReplace={pickReplace}
        />
      ) : (
        <UploadDropzone disabled={disabled} onFiles={([file]) => onChange(file)} />
      )}
      <input
        ref={replaceRef}
        type="file"
        hidden
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.files?.[0] || null)
          e.target.value = ''
        }}
      />
    </div>
  )
}

// Multi-file field — saved files plus new files queued for upload.
// Deleted saved files stay listed with Undo until the form is saved.
function MultiFileField({ field, value = [], onChange, disabled, existingUrls = [], removedUrls = [], onRemovedChange }) {
  const saved = existingUrls.filter((entry) => storedFileUrl(entry))
  const hasAny = saved.length > 0 || value.length > 0

  return (
    <div className="mf-upload">
      {hasAny ? (
        <div className="mf-file-list">
          {saved.map((entry, i) => {
            const url = storedFileUrl(entry)
            const removed = removedUrls.includes(url)
            return (
              <FileRow
                key={`saved-${url}-${i}`}
                url={url}
                name={entry.name || `${field.label} ${i + 1}`}
                status={removed ? 'removed' : 'saved'}
                disabled={disabled}
                onRemove={onRemovedChange ? () => onRemovedChange([...removedUrls, url]) : undefined}
                onUndo={removed ? () => onRemovedChange(removedUrls.filter((u) => u !== url)) : undefined}
              />
            )
          })}
          {value.map((file, i) => (
            <FileRow
              key={`new-${file.name}-${i}`}
              file={file}
              status="new"
              disabled={disabled}
              onRemove={() => onChange(value.filter((_, idx) => idx !== i))}
            />
          ))}
        </div>
      ) : null}
      <UploadDropzone
        multiple
        compact={hasAny}
        disabled={disabled}
        onFiles={(files) => onChange([...value, ...files])}
      />
    </div>
  )
}

// Single field renderer — dispatches to the right input type
function FieldInput({ field, value, onChange, disabled, existingFile, removedFiles, onRemovedChange, inputId }) {
  switch (field.field_type) {
    case 'textarea':
      return (
        <textarea
          id={inputId}
          rows={3}
          placeholder={field.placeholder || ''}
          value={value || ''}
          disabled={disabled}
          onChange={e => onChange(e.target.value)}
        />
      )
    case 'number':
      return (
        <input
          id={inputId}
          type="number"
          placeholder={field.placeholder || ''}
          value={value ?? ''}
          disabled={disabled}
          onChange={e => onChange(e.target.value)}
        />
      )
    case 'date':
      return (
        <DateInput
          id={inputId}
         
          value={value || ''}
          disabled={disabled}
          onChange={e => onChange(e.target.value)}
        />
      )
    case 'select': {
      const options = (field.options || []).map((opt) => ({ value: opt, label: opt }))
      return (
        <FormSearchSelect
          value={value || ''}
          onChange={(next) => onChange(next || '')}
          options={options}
          placeholder={field.placeholder || `Select ${field.label.toLowerCase()}`}
          disabled={disabled}
          searchable={options.length > 6}
        />
      )
    }
    case 'relation':
      return (
        <RelationField
          field={field}
          value={value || ''}
          onChange={onChange}
          disabled={disabled}
        />
      )
    case 'file':
      return (
        <FileField
          field={field}
          value={value}
          onChange={onChange}
          disabled={disabled}
          existingUrl={existingFile}
        />
      )
    case 'multi_file':
      return (
        <MultiFileField
          field={field}
          value={Array.isArray(value) ? value : []}
          onChange={onChange}
          disabled={disabled}
          existingUrls={Array.isArray(existingFile) ? existingFile : []}
          removedUrls={removedFiles || []}
          onRemovedChange={onRemovedChange}
        />
      )
    default:
      return (
        <input
          id={inputId}
          type="text"
          placeholder={field.placeholder || ''}
          value={value || ''}
          disabled={disabled}
          onChange={e => onChange(e.target.value)}
        />
      )
  }
}

function FieldLabel({ field, htmlFor }) {
  return (
    <label className="mf-label" htmlFor={htmlFor}>
      {field.label}
      {field.is_required ? <span className="req"> *</span> : null}
    </label>
  )
}

// Flat section — 2-col grid of labelled fields, matching the other add/edit pages
function FlatSection({ section, values, onChange, disabled, existingFiles, removedFiles, onRemovedChange, errors, idPrefix }) {
  return (
    <div className="mf-flat-section">
      {section.fields.map(field => {
        const isFull = FIELD_TYPES_WITH_FULL_WIDTH.includes(field.field_type)
          || field.field_type === 'file'
          || field.field_type === 'multi_file'
        const inputId = `mf-${idPrefix || section.slug}-${field.slug}`
        const error = errors?.[`${section.slug}__${field.slug}`]
        return (
          <div key={field.id} className={`mf-field${isFull ? ' mf-full' : ''}${error ? ' has-error' : ''}`}>
            <FieldLabel field={field} htmlFor={inputId} />
            <FieldInput
              field={field}
              inputId={inputId}
              value={values?.[field.slug]}
              onChange={val => onChange(section.slug, field.slug, val)}
              disabled={disabled}
              existingFile={existingFiles?.[field.slug]}
              removedFiles={removedFiles?.[field.slug]}
              onRemovedChange={(urls) => onRemovedChange(section.slug, field.slug, urls)}
            />
            {error ? <p className="mf-field-error">{error}</p> : null}
          </div>
        )
      })}
    </div>
  )
}

function isCompactCommercialSection(section) {
  const slug = String(section?.slug || '')
  if (slug !== 'commercials' && slug !== 'sources') return false
  const fieldSlugs = (section.fields || []).map((f) => f.slug)
  return fieldSlugs.includes('source') || fieldSlugs.includes('rate') || fieldSlugs.includes('tax_gst')
}

// Repeatable section — compact table for commercials, cards otherwise
function RepeatableSection({ section, rows, onRowChange, onAddRow, onRemoveRow, disabled, existingFiles, removedFiles, onRemovedChange }) {
  const singular = section.name.replace(/s$/i, '') || section.name
  const compact = isCompactCommercialSection(section)

  return (
    <div className={`mf-repeat-section${compact ? ' is-compact' : ''}`}>
      {rows.length === 0 ? (
        <div className="mf-repeat-empty">
          <p className="mf-repeat-empty-title">No {section.name.toLowerCase()} yet</p>
        </div>
      ) : compact ? (
        <div className="mf-commercial-table-wrap">
          <table className="app-table mf-commercial-table">
            <thead>
              <tr>
                <th className="col-sno">#</th>
                {section.fields.map((field) => (
                  <th key={field.id}>{field.label}</th>
                ))}
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  <td className="col-sno">{rowIdx + 1}</td>
                  {section.fields.map((field) => (
                    <td key={field.id}>
                      <FieldInput
                        field={field}
                        value={row[field.slug]}
                        onChange={(val) => onRowChange(section.slug, rowIdx, field.slug, val)}
                        disabled={disabled}
                        existingFile={existingFiles?.[rowIdx]?.[field.slug]}
                        removedFiles={removedFiles?.[rowIdx]?.[field.slug]}
                        onRemovedChange={(urls) => onRemovedChange(section.slug, rowIdx, field.slug, urls)}
                      />
                    </td>
                  ))}
                  <td>
                    <button
                      type="button"
                      className="mf-icon-btn mf-danger"
                      disabled={disabled}
                      onClick={() => onRemoveRow(section.slug, rowIdx)}
                      title={`Remove ${singular.toLowerCase()}`}
                    >
                      <X size={16} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mf-repeat-cards">
          {rows.map((row, rowIdx) => (
            <article key={rowIdx} className="mf-repeat-card">
              <header className="mf-repeat-card-head">
                <div>
                  <p className="mf-repeat-card-kicker">{singular}</p>
                  <h3 className="mf-repeat-card-title">
                    {singular} {rowIdx + 1}
                  </h3>
                </div>
                <button
                  type="button"
                  className="mf-icon-btn mf-danger"
                  disabled={disabled}
                  onClick={() => onRemoveRow(section.slug, rowIdx)}
                  title={`Remove ${singular.toLowerCase()}`}
                >
                  <X size={16} />
                </button>
              </header>
              <FlatSection
                section={section}
                values={row}
                idPrefix={`${section.slug}-${rowIdx}`}
                onChange={(_sSlug, fieldSlug, val) => onRowChange(section.slug, rowIdx, fieldSlug, val)}
                disabled={disabled}
                existingFiles={existingFiles?.[rowIdx]}
                removedFiles={removedFiles?.[rowIdx]}
                onRemovedChange={(_sSlug, fieldSlug, urls) => onRemovedChange(section.slug, rowIdx, fieldSlug, urls)}
              />
            </article>
          ))}
        </div>
      )}

      <button
        type="button"
        className="mf-add-row-btn"
        disabled={disabled}
        onClick={() => onAddRow(section.slug, section.fields)}
      >
        <Plus size={16} />
        Add {singular}
      </button>
    </div>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────

function formatReviewValue(field, value, existingUrl, removed = []) {
  if (field.field_type === 'multi_file') {
    const total = keptFileUrls(existingUrl, removed).length + queuedFiles(value).length
    const summary = total ? `${total} file${total === 1 ? '' : 's'}` : '—'
    return removed.length ? `${total ? summary : 'No files'} (${removed.length} deleted)` : summary
  }
  if (value instanceof File) return value.name
  if (field.field_type === 'file' || field.field_type === 'multi_file') {
    if (existingUrl) {
      if (Array.isArray(existingUrl)) return `${existingUrl.length} existing file(s)`
      return 'Existing file'
    }
    return '—'
  }
  if (value == null || value === '') return '—'
  return String(value)
}

export default function MasterForm({ slug, recordId, onSave, onCancel, variant }) {
  const isEdit = Boolean(recordId)
  const isWizard = variant === 'wizard'

  const [schema, setSchema] = useState(null)   // { master, sections }
  const [activeTab, setActiveTab] = useState(0)
  const [step, setStep] = useState(1)
  const [flat, setFlat] = useState({})     // { section_slug: { field_slug: value } }
  const [repeatable, setRepeatable] = useState({})     // { section_slug: [ rowObj ] }
  const [existingFiles, setExistingFiles] = useState({})
  // Saved multi-file URLs to delete on save, shaped like existingFiles
  const [removedFiles, setRemovedFiles] = useState({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState({})
  const [name, setName] = useState('')
  const [imageFile, setImageFile] = useState(null)
  const [existingImage, setExistingImage] = useState(null)
  const [removeImage, setRemoveImage] = useState(false)

  // ── Load schema ─────────────────────────────────────────────────────────────
  useEffect(() => {
    setLoading(true)
    api.get(`/masters/${slug}/schema`).then(res => {
      const { master, sections } = res.data
      setSchema({ master, sections })
      if (!isEdit) {
        setFlat(buildEmptyFlat(sections))
        setRepeatable(buildEmptyRepeatable(sections))
      }
    }).finally(() => setLoading(false))
  }, [slug])

  // ── Load record for edit ────────────────────────────────────────────────────
  useEffect(() => {
    if (!isEdit || !schema) return
    api.get(`/masters/${slug}/records/${recordId}`).then(res => {
      const { flat: rFlat, repeatable: rRep, label: recordName, record } = res.data
      setExistingImage(record?.image_url || null)
      setRemoveImage(false)

      // Hydrate flat state
      const flatState = buildEmptyFlat(schema.sections)
      const existingF = {}
      for (const [sSlug, fields] of Object.entries(rFlat || {})) {
        if (!flatState[sSlug]) flatState[sSlug] = {}
        for (const [fSlug, v] of Object.entries(fields)) {
          if (v.file_url) {
            flatState[sSlug][fSlug] = null  // file fields start null (user re-uploads or keeps)
            if (!existingF[sSlug]) existingF[sSlug] = {}
            existingF[sSlug][fSlug] = v.file_url
          } else if (v.file_urls) {
            flatState[sSlug][fSlug] = []
            if (!existingF[sSlug]) existingF[sSlug] = {}
            existingF[sSlug][fSlug] = v.file_urls
          } else if (v.linked_record_id) {
            flatState[sSlug][fSlug] = v.linked_record_id
          } else {
            flatState[sSlug][fSlug] = v.value || ''
          }
        }
      }

      // Hydrate repeatable state
      const repState = buildEmptyRepeatable(schema.sections)
      const existingR = {}
      for (const [sSlug, rows] of Object.entries(rRep || {})) {
        repState[sSlug] = rows.map((row, ri) => {
          const out = {}
          for (const [k, v] of Object.entries(row)) {
            if (k === 'row_id' || k === 'row_order') continue
            if (v?.file_url) {
              out[k] = null
              if (!existingR[sSlug]) existingR[sSlug] = {}
              if (!existingR[sSlug][ri]) existingR[sSlug][ri] = {}
              existingR[sSlug][ri][k] = v.file_url
            } else if (v?.file_urls) {
              out[k] = []
              if (!existingR[sSlug]) existingR[sSlug] = {}
              if (!existingR[sSlug][ri]) existingR[sSlug][ri] = {}
              existingR[sSlug][ri][k] = v.file_urls
            } else if (v?.linked_record_id) {
              out[k] = v.linked_record_id
            } else {
              out[k] = v?.value || ''
            }
          }
          return out
        })
      }

      setFlat(flatState)
      setRepeatable(repState)
      setExistingFiles({ ...existingF, ...existingR })
      setRemovedFiles({})
      setName(recordName)
    })
  }, [isEdit, recordId, schema])

  // ── Field change handlers ───────────────────────────────────────────────────
  const handleFlatChange = useCallback((sectionSlug, fieldSlug, value) => {
    setFlat(prev => ({
      ...prev,
      [sectionSlug]: { ...prev[sectionSlug], [fieldSlug]: value }
    }))
  }, [])

  const handleFlatRemoved = useCallback((sectionSlug, fieldSlug, urls) => {
    setRemovedFiles(prev => ({
      ...prev,
      [sectionSlug]: { ...prev[sectionSlug], [fieldSlug]: urls }
    }))
  }, [])

  const handleRowRemoved = useCallback((sectionSlug, rowIdx, fieldSlug, urls) => {
    setRemovedFiles(prev => {
      const sec = prev[sectionSlug] || {}
      return { ...prev, [sectionSlug]: { ...sec, [rowIdx]: { ...sec[rowIdx], [fieldSlug]: urls } } }
    })
  }, [])

  const handleRowChange = useCallback((sectionSlug, rowIdx, fieldSlug, value) => {
    setRepeatable(prev => {
      const rows = [...(prev[sectionSlug] || [])]
      rows[rowIdx] = { ...rows[rowIdx], [fieldSlug]: value }
      return { ...prev, [sectionSlug]: rows }
    })
  }, [])

  const handleAddRow = useCallback((sectionSlug, fields) => {
    setRepeatable(prev => ({
      ...prev,
      [sectionSlug]: [...(prev[sectionSlug] || []), buildEmptyRow(fields)]
    }))
  }, [])

  const handleRemoveRow = useCallback((sectionSlug, rowIdx) => {
    setRepeatable(prev => {
      const rows = [...(prev[sectionSlug] || [])]
      rows.splice(rowIdx, 1)
      return { ...prev, [sectionSlug]: rows }
    })
    const shift = prev => (prev[sectionSlug]
      ? { ...prev, [sectionSlug]: shiftOutRow(prev[sectionSlug], rowIdx) }
      : prev)
    setExistingFiles(shift)
    setRemovedFiles(shift)
  }, [])

  // ── Validation ──────────────────────────────────────────────────────────────
  function validateSection(section) {
    const errs = {}
    if (!section || section.is_repeatable) return errs
    for (const field of section.fields) {
      if (!field.is_required) continue
      const val = flat[section.slug]?.[field.slug]
      if (field.field_type === 'multi_file') {
        const kept = keptFileUrls(existingFiles[section.slug]?.[field.slug], removedFiles[section.slug]?.[field.slug])
        if (!kept.length && !queuedFiles(val).length) {
          errs[`${section.slug}__${field.slug}`] = `${field.label} is required`
        }
        continue
      }
      const hasExisting =
        existingFiles[section.slug]?.[field.slug] != null
      if (field.field_type === 'file') {
        if (!val && !hasExisting) {
          errs[`${section.slug}__${field.slug}`] = `${field.label} is required`
        }
        continue
      }
      if (!val || (typeof val === 'string' && !val.trim())) {
        errs[`${section.slug}__${field.slug}`] = `${field.label} is required`
      }
    }
    return errs
  }

  function validate() {
    const errs = {}
    for (const section of schema.sections) {
      Object.assign(errs, validateSection(section))
    }
    return errs
  }

  function wizardSteps() {
    if (!schema) return []
    const sectionSteps = schema.sections.map((section, idx) => ({
      id: idx + 1,
      title: section.name,
      sectionIndex: idx,
      isReview: false,
    }))
    return [
      ...sectionSteps,
      {
        id: sectionSteps.length + 1,
        title: 'Review',
        sectionIndex: null,
        isReview: true,
      },
    ]
  }

  function canWizardNext() {
    const steps = wizardSteps()
    const current = steps.find((s) => s.id === step)
    if (!current || current.isReview) return true
    const section = schema.sections[current.sectionIndex]
    return Object.keys(validateSection(section)).length === 0
  }

  function goWizardNext() {
    const steps = wizardSteps()
    const current = steps.find((s) => s.id === step)
    if (!current || current.isReview) return
    const section = schema.sections[current.sectionIndex]
    const errs = validateSection(section)
    if (Object.keys(errs).length) {
      setErrors(errs)
      return
    }
    setErrors({})
    setStep((s) => Math.min(steps.length, s + 1))
  }

  // ── Submit ──────────────────────────────────────────────────────────────────
  async function handleSubmit(e) {
    e?.preventDefault?.()
    const errs = validate()
    if (Object.keys(errs).length) {
      setErrors(errs)
      // jump to first tab/step with an error
      const errKey = Object.keys(errs)[0]
      const errSectionSlug = errKey.split('__')[0]
      const tabIdx = schema.sections.findIndex(s => s.slug === errSectionSlug)
      if (tabIdx >= 0) {
        setActiveTab(tabIdx)
        if (isWizard) setStep(tabIdx + 1)
      }
      return
    }
    setErrors({})
    setSaving(true)

    try {
      // Build FormData — JSON payload + files
      const formData = new FormData()

      // Strip File objects from flat before serialising
      const flatPayload = {}
      for (const [sSlug, fields] of Object.entries(flat)) {
        flatPayload[sSlug] = {}
        for (const [fSlug, val] of Object.entries(fields)) {
          if (val instanceof File || (Array.isArray(val) && val[0] instanceof File)) continue
          flatPayload[sSlug][fSlug] = val
        }
      }

      const repPayload = {}
      for (const [sSlug, rows] of Object.entries(repeatable)) {
        repPayload[sSlug] = rows.map(row => {
          const out = {}
          for (const [k, v] of Object.entries(row)) {
            if (v instanceof File || (Array.isArray(v) && v[0] instanceof File)) continue
            out[k] = v
          }
          return out
        })
      }

      // Flat fields list what to delete; repeatable rows are rebuilt, so they list what to keep
      const removedFlat = {}
      const keptRows = {}
      for (const [sSlug, saved] of Object.entries(existingFiles)) {
        const removed = removedFiles[sSlug] || {}
        if (repeatable[sSlug]) {
          keptRows[sSlug] = {}
          for (const [rowIdx, fields] of Object.entries(saved)) {
            keptRows[sSlug][rowIdx] = {}
            for (const [fSlug, entry] of Object.entries(fields)) {
              keptRows[sSlug][rowIdx][fSlug] = keptFileUrls(Array.isArray(entry) ? entry : [entry], removed[rowIdx]?.[fSlug])
            }
          }
        } else if (removedFiles[sSlug]) {
          removedFlat[sSlug] = removed
        }
      }

      formData.append('data', JSON.stringify({
        flat: flatPayload,
        repeatable: repPayload,
        remove_image: removeImage && !imageFile,
        ...(isEdit ? { removed_files: removedFlat, kept_row_files: keptRows } : {}),
      }))
      if (imageFile) formData.append('record_image', imageFile)

      // Attach files — flat: file__sectionSlug__fieldSlug, repeatable: file__sectionSlug__rowIdx__fieldSlug
      for (const [sSlug, fields] of Object.entries(flat)) {
        for (const [fSlug, val] of Object.entries(fields)) {
          queuedFiles(val).forEach(f => formData.append(`file__${sSlug}__${fSlug}`, f))
        }
      }
      for (const [sSlug, rows] of Object.entries(repeatable)) {
        rows.forEach((row, rowIdx) => {
          for (const [fSlug, val] of Object.entries(row)) {
            queuedFiles(val).forEach(f => formData.append(`file__${sSlug}__${rowIdx}__${fSlug}`, f))
          }
        })
      }

      if (isEdit) {
        await api.put(`/masters/${slug}/records/${recordId}`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        })
        onSave?.(recordId)
      } else {
        const { data } = await api.post(`/masters/${slug}/records`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        })
        onSave?.(data?.id)
      }
    } catch (err) {
      console.error(err)
      setErrors({ _form: err?.response?.data?.error || 'Failed to save. Try again.' })
    } finally {
      setSaving(false)
    }
  }

  // ── Render ──────────────────────────────────────────────────────────────────
  if (loading) {
    return <SkeletonForm embedded showHeader={false} />
  }

  if (!schema) return <div className="mf-error">Failed to load form schema.</div>

  const { master, sections } = schema

  const imageField = (
    <RecordImageField
      file={imageFile}
      existingUrl={removeImage ? null : existingImage}
      disabled={saving}
      onPick={(file) => {
        setImageFile(file)
        if (file) setRemoveImage(false)
      }}
      onRemove={() => {
        setImageFile(null)
        setRemoveImage(true)
      }}
    />
  )

  function renderSectionBody(section) {
    if (!section) return null
    if (section.is_repeatable) {
      return (
        <RepeatableSection
          section={section}
          rows={repeatable[section.slug] || []}
          onRowChange={handleRowChange}
          onAddRow={handleAddRow}
          onRemoveRow={handleRemoveRow}
          disabled={saving}
          existingFiles={existingFiles[section.slug]}
          removedFiles={removedFiles[section.slug]}
          onRemovedChange={handleRowRemoved}
        />
      )
    }
    return (
      <>
        <FlatSection
          section={section}
          values={flat[section.slug]}
          onChange={handleFlatChange}
          disabled={saving}
          existingFiles={existingFiles[section.slug]}
          removedFiles={removedFiles[section.slug]}
          onRemovedChange={handleFlatRemoved}
          errors={errors}
        />
      </>
    )
  }

  if (isWizard) {
    const steps = wizardSteps()
    const current = steps.find((s) => s.id === step) || steps[0]
    const currentSection =
      current?.sectionIndex != null ? sections[current.sectionIndex] : null
    const isReview = !!current?.isReview
    const pageTitle = isEdit ? `Edit ${master.name}` : `New ${master.name}`
    const submitLabel = isEdit ? 'Save changes' : `Create ${master.name}`
    const submittingLabel = isEdit ? 'Saving…' : 'Creating…'

    return (
      <main className="mes-shell bpo-setup-page mf-wizard">
        <PageHeader
          title={pageTitle}
          subtitle={isEdit && name ? name : undefined}
        />

        <nav className="bpo-steps" aria-label={isEdit ? 'Edit steps' : 'Create steps'}>
          {steps.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`bpo-step${step === s.id ? ' is-active' : ''}${step > s.id ? ' is-done' : ''}`}
              onClick={() => {
                if (s.id < step) setStep(s.id)
                else if (s.id === step + 1 && canWizardNext()) goWizardNext()
              }}
              disabled={s.id > step + 1 || (s.id > step && !canWizardNext())}
            >
              <span className="bpo-step-num">
                {step > s.id ? <Check size={14} strokeWidth={3} /> : s.id}
              </span>
              <span className="bpo-step-text">
                <strong>{s.title}</strong>
              </span>
            </button>
          ))}
        </nav>

        <section className="card bpo-setup-card">
          {errors._form ? (
            <AlertBanner tone="danger">{errors._form}</AlertBanner>
          ) : null}

          {!isReview && currentSection ? (
            <div className="bpo-panel">
              <h2>{currentSection.name}</h2>
              {current.sectionIndex === 0 ? imageField : null}
              {renderSectionBody(currentSection)}
            </div>
          ) : null}

          {isReview ? (
            <div className="bpo-panel mf-review">
              <h2>Review</h2>
              {imageField}
              {sections.map((section) => (
                <div key={section.id} className="mf-review-block">
                  <h3>{section.name}</h3>
                  {section.is_repeatable ? (
                    (repeatable[section.slug] || []).length === 0 ? (
                      <p className="muted">No rows added</p>
                    ) : (
                      (repeatable[section.slug] || []).map((row, rowIdx) => (
                        <div key={rowIdx} className="mf-review-row">
                          <p className="mf-review-row-title">
                            {section.name.replace(/s$/i, '') || section.name} {rowIdx + 1}
                          </p>
                          <dl className="mf-review-grid">
                            {section.fields.map((field) => (
                              <div key={field.id}>
                                <dt>{field.label}</dt>
                                <dd>
                                  {formatReviewValue(
                                    field,
                                    row[field.slug],
                                    existingFiles[section.slug]?.[rowIdx]?.[field.slug],
                                    removedFiles[section.slug]?.[rowIdx]?.[field.slug]
                                  )}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      ))
                    )
                  ) : (
                    <dl className="mf-review-grid">
                      {section.fields.map((field) => (
                        <div key={field.id}>
                          <dt>{field.label}</dt>
                          <dd>
                            {formatReviewValue(
                              field,
                              flat[section.slug]?.[field.slug],
                              existingFiles[section.slug]?.[field.slug],
                              removedFiles[section.slug]?.[field.slug]
                            )}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          <div className="bpo-footer">
            {step <= 1 ? (
              <button
                type="button"
                className="cancel-button"
                onClick={onCancel}
                disabled={saving}
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                className="neutral-button"
                disabled={saving}
                onClick={() => setStep((s) => Math.max(1, s - 1))}
              >
                Back
              </button>
            )}
            {!isReview ? (
              <button
                type="button"
                className="primary-button"
                disabled={saving || !canWizardNext()}
                onClick={goWizardNext}
              >
                Continue
              </button>
            ) : (
              <button
                type="button"
                className="primary-button"
                disabled={saving}
                onClick={handleSubmit}
              >
                {saving
                  ? <><i className="ti ti-loader-2 mf-spin" /> {submittingLabel}</>
                  : submitLabel
                }
              </button>
            )}
          </div>
        </section>
      </main>
    )
  }

  return (
    <div className="mf-page-root app-shell">

      {/* Header */}
      <div className="mrd-header">
        <div className="mrd-header-left">
          <div className="mrd-title-block">
            {/* <span className="mrd-master-icon">{master.icon || '📦'}</span> */}
            <div>
              <div className="mrd-master-name">
                {isEdit ? `Edit ${master.name}` : `New ${master.name}`}
              </div>
              {isEdit && recordId && (
                <div className="">{name}</div>
              )}
            </div>
          </div>
        </div>

        {errors._form && (
          <div className="mf-form-error">
            <i className="ti ti-alert-circle" /> {errors._form}
          </div>
        )}
      </div>

      {/* Pill tab bar */}
      {sections.length > 1 && (
        <SlidingPillBar variant="brand" className="mrd-tab-bar" role="tablist">
          {sections.map((section, idx) => {
            const hasError = section.fields.some(
              f => errors[`${section.slug}__${f.slug}`]
            )
            return (
              <button
                key={section.id}
                role="tab"
                aria-selected={activeTab === idx}
                className={`mrd-tab${activeTab === idx ? ' is-active' : ''}${hasError ? ' mf-tab-error' : ''}`}
                onClick={() => setActiveTab(idx)}
                type="button"
              >
                {section.name}
                {section.is_repeatable && (
                  <span className="mrd-tab-count">
                    {repeatable[section.slug]?.length || 0}
                  </span>
                )}
                {hasError && <i className="ti ti-alert-circle mf-err-dot" aria-hidden="true" />}
              </button>
            )
          })}
        </SlidingPillBar>
      )}

      {/* Tab content */}
      <form onSubmit={handleSubmit} noValidate>
        <div className="card" style={{ marginTop: 0 }}>
          {imageField}
          <div className="mrd-section-title">
            {sections[activeTab]?.name}
          </div>

          {sections.map((section, idx) => (
            <div key={section.id} role="tabpanel" hidden={activeTab !== idx}>
              {renderSectionBody(section)}
            </div>
          ))}
        </div>

        {/* Footer actions */}
        <div className="mf-footer" style={{ display: 'flex', gap: 4 }}>
          {onCancel && (
            <button
              type="button"
              className="cancel-button"
              onClick={onCancel}
              disabled={saving}
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            className="primary-button"
            disabled={saving}
          >
            {saving
              ? <><i className="ti ti-loader-2 mf-spin" /> Saving…</>
              : isEdit ? 'Save changes' : `Create ${master.name}`
            }
          </button>
        </div>
      </form>
    </div>
  )
}