const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const { getDb } = require('../lib/db');
const { uploadFile: storeFile } = require('../lib/storage');

const router = express.Router();
const supabase = getDb();
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function clean(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }

    const token = authHeader.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}
function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);
}

async function getMaster(slug) {
  const { data, error } = await supabase
    .from('masters')
    .select('*')
    .eq('slug', slug)
    .eq('is_active', true)
    .single()
  if (error || !data) throw { status: 404, message: `Master '${slug}' not found` }
  return data
}
 
// Fetch full schema for a dynamic master (sections + fields)
async function getMasterSchema(masterId) {
  const { data, error } = await supabase
    .from('v_master_schema')
    .select('*')
    .eq('master_id', masterId)
 
  if (error) throw { status: 500, message: error.message }
 
  // Group into sections → fields tree
  const sectionsMap = {}
  for (const row of data) {
    if (!sectionsMap[row.section_id]) {
      sectionsMap[row.section_id] = {
        id:            row.section_id,
        name:          row.section_name,
        slug:          row.section_slug,
        is_repeatable: row.is_repeatable,
        order:         row.section_order,
        fields:        []
      }
    }
    sectionsMap[row.section_id].fields.push({
      id:                   row.field_id,
      label:                row.field_label,
      slug:                 row.field_slug,
      field_type:           row.field_type,
      options:              row.options,
      related_master_id:    row.related_master_id,
      related_master_name:  row.related_master_name,
      related_master_slug:  row.related_master_slug,
      placeholder:          row.placeholder,
      is_required:          row.is_required,
      order:                row.field_order
    })
  }
 
  return Object.values(sectionsMap).sort((a, b) => a.order - b.order)
}

function listableColumns(sections) {
  const columns = []
  for (const section of sections || []) {
    for (const field of section.fields || []) {
      columns.push({
        id: field.id,
        label: field.label,
        field_type: field.field_type,
        section: section.name,
        repeatable: Boolean(section.is_repeatable),
        related_master_slug: field.related_master_slug || null,
      })
    }
  }
  return columns
}

function fileLabel(url) {
  const text = String(url || '').trim()
  if (!text) return ''
  const name = text.split('?')[0].split('/').pop()
  return name || 'File'
}

function relationId(row, field) {
  if (field?.field_type !== 'relation') return null
  if (row.linked_record_id) return row.linked_record_id
  const raw = row.value == null ? '' : String(row.value).trim()
  return isValidUUID(raw) ? raw : null
}

function cellText(row, labelById, field) {
  const urls = Array.isArray(row.file_urls) ? row.file_urls.filter(Boolean) : []
  if (urls.length > 1) return `${urls.length} files`
  if (urls.length === 1) return fileLabel(urls[0])
  if (row.file_url) return fileLabel(row.file_url)
  const related = relationId(row, field)
  if (related && labelById[related]) return labelById[related]
  if (row.linked_record_id && labelById[row.linked_record_id]) return labelById[row.linked_record_id]
  return row.value == null ? '' : String(row.value)
}

async function fetchRecordFieldValues(recordIds, fieldIds) {
  const rows = []
  const chunkSize = Math.max(1, Math.floor(800 / fieldIds.length))
  for (let i = 0; i < recordIds.length; i += chunkSize) {
    const chunk = recordIds.slice(i, i + chunkSize)
    const { data, error } = await supabase
      .from('record_values')
      .select('record_id, field_id, value, file_url, file_urls, linked_record_id')
      .in('record_id', chunk)
      .in('field_id', fieldIds)
    if (error) throw { status: 500, message: error.message }
    rows.push(...(data || []))
  }
  return rows
}

async function lookupRecordLabels(recordIds) {
  const unique = [...new Set(recordIds)]
  const labelById = {}
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200)
    const { data, error } = await supabase
      .from('v_master_lookup')
      .select('record_id, label')
      .in('record_id', chunk)
    if (error) throw { status: 500, message: error.message }
    for (const row of data || []) labelById[row.record_id] = row.label
  }
  return labelById
}

async function fetchRepeatableFieldValues(recordIds, fieldIds) {
  const wanted = new Set(fieldIds)
  const rows = []
  for (let i = 0; i < recordIds.length; i += 100) {
    const chunk = recordIds.slice(i, i + 100)
    const { data, error } = await supabase
      .from('record_section_rows')
      .select('record_id, row_order, record_section_values(field_id, value, file_url, file_urls, linked_record_id)')
      .in('record_id', chunk)
      .order('row_order', { ascending: true })
    if (error) throw { status: 500, message: error.message }
    for (const row of data || []) {
      for (const cell of row.record_section_values || []) {
        if (!wanted.has(cell.field_id)) continue
        rows.push({
          record_id: row.record_id,
          row_order: row.row_order ?? 0,
          ...cell,
        })
      }
    }
  }
  return rows
}

async function relatedMasterSourceTypes(fields) {
  const ids = [...new Set((fields || []).map((f) => f.related_master_id).filter(Boolean))]
  if (!ids.length) return {}
  const { data, error } = await supabase
    .from('masters')
    .select('id, source_type')
    .in('id', ids)
  if (error) throw { status: 500, message: error.message }
  return Object.fromEntries((data || []).map((m) => [m.id, m.source_type]))
}

function assignRelationValue(target, field, value, sourceTypeByMasterId) {
  const raw = value || null
  const isLegacy = sourceTypeByMasterId[field.related_master_id] === 'legacy'
  if (isLegacy) {
    target.value = raw
    target.linked_record_id = null
  } else {
    target.linked_record_id = raw
    target.value = null
  }
}
 
// Upload a file to Supabase Storage, return public URL
async function uploadFile(file, masterSlug) {
  const ext      = file.originalname.split('.').pop()
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
  const path     = `masters/${masterSlug}/${filename}`
 
  let url
  try {
    url = await storeFile('master-images', path, file.buffer, { contentType: file.mimetype })
  } catch (error) {
    throw { status: 500, message: `File upload failed: ${error.message}` }
  }
 
  return { url, name: file.originalname, size: file.size }
}

// Multi-file entries are plain URL strings or legacy `{ url, name, size }` objects
function storedFileUrl(entry) {
  if (!entry) return null
  return typeof entry === 'string' ? entry : entry.url || null
}

function urlSet(list) {
  return new Set((Array.isArray(list) ? list : []).map(storedFileUrl).filter(Boolean))
}

// Append an uploaded URL to the one multi_file cell for this field
function addMultiFileCell(cells, rowId, fieldId, url) {
  const existing = cells.find((c) => c.field_id === fieldId)
  if (existing) existing.file_urls.push(url)
  else cells.push({ row_id: rowId, field_id: fieldId, file_urls: [url] })
}

// Files already stored per field in one repeatable section: { field_id: Map(url -> entry) }
async function loadSectionFiles(recordId, section) {
  const byField = {}
  if (!section.fields.some((f) => f.field_type === 'file' || f.field_type === 'multi_file')) return byField
  const { data, error } = await supabase
    .from('record_section_rows')
    .select('id, record_section_values(field_id, file_url, file_urls)')
    .eq('record_id', recordId)
    .eq('section_id', section.id)
  if (error) throw { status: 500, message: error.message }
  for (const row of data || []) {
    for (const cell of row.record_section_values || []) {
      const entries = [cell.file_url, ...(Array.isArray(cell.file_urls) ? cell.file_urls : [])]
      for (const entry of entries) {
        const url = storedFileUrl(entry)
        if (!url) continue
        if (!byField[cell.field_id]) byField[cell.field_id] = new Map()
        byField[cell.field_id].set(url, entry)
      }
    }
  }
  return byField
}

const RECORD_IMAGE_FIELD = 'record_image'

async function recordImageUpdate(files, body, masterSlug) {
  const file = files.find((f) => f.fieldname === RECORD_IMAGE_FIELD)
  if (file) {
    if (!String(file.mimetype || '').startsWith('image/')) {
      throw { status: 400, message: 'Record image must be an image file' }
    }
    const uploaded = await uploadFile(file, `${masterSlug}/record-images`)
    return { image_url: uploaded.url }
  }
  if (body.remove_image) return { image_url: null }
  return {}
}
 
// Error handler wrapper
function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (err) {
      const status = err.status || 500
      res.status(status).json({ error: err.message || 'Internal server error' })
    }
  }
}
 
// ---------------------------------------------------------------------------
// LEGACY MASTER HELPERS (suppliers / customers)
// ---------------------------------------------------------------------------
 
async function getLegacyRecords(master, { search, page, limit }) {
  const table   = master.source_table
  const labelCol = master.label_column
  const offset  = (page - 1) * limit
 
  let query = supabase.from(table).select('*', { count: 'exact' })
 
  if (search && master.search_columns?.length) {
    const filter = master.search_columns
      .map(col => `${col}.ilike.%${search}%`)
      .join(',')
    query = query.or(filter)
  }
 
  const { data, count, error } = await query
    .order(labelCol, { ascending: true })
    .range(offset, offset + limit - 1)
 
  if (error) throw { status: 500, message: error.message }
  return { records: data, total: count, page, limit }
}
 
async function getLegacyRecord(master, id) {
  const { data, error } = await supabase
    .from(master.source_table)
    .select('*')
    .eq('id', id)
    .single()
  if (error || !data) throw { status: 404, message: 'Record not found' }
  return data
}
 
// ---------------------------------------------------------------------------
// ROUTES
// ---------------------------------------------------------------------------
 
// GET /api/masters
// List all active masters (for sidebar / nav)
router.get('/', wrap(async (req, res) => {
  const { data, error } = await supabase
    .from('masters')
    .select('id, name, slug, description, icon, source_type')
    .eq('is_active', true)
    .order('name')
 
  if (error) throw { status: 500, message: error.message }
  res.json(data)
}))

router.get('/sidebar', wrap(async (req, res) => {
  const { data, error } = await supabase
    .from('masters')
    .select('id, name, slug, description, icon, source_type')
    .eq('is_active', true)
    .eq("source_type","dynamic")
    .order('name')
 
  if (error) throw { status: 500, message: error.message }
  res.json(data)
}))
 
// GET /api/masters/:slug/schema
// Returns sections + fields config for a dynamic master
// Frontend uses this to render the form
router.get('/:slug/schema', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
 
  if (master.source_type === 'legacy') {
    return res.json({
      source_type: 'legacy',
      source_table: master.source_table,
      message: 'Legacy master — use its own dedicated routes'
    })
  }
 
  const sections = await getMasterSchema(master.id)
  res.json({ master, sections })
}))
 
// GET /api/masters/:slug/records
// List records for any master (dynamic or legacy)
router.get('/:slug/records', wrap(async (req, res) => {
  const master  = await getMaster(req.params.slug)
  const page    = parseInt(req.query.page)  || 1
  const limit   = parseInt(req.query.limit) || 20
  const search  = req.query.search || ''
 
  // ── Legacy master ──────────────────────────────────────────────────────────
  if (master.source_type === 'legacy') {
    const result = await getLegacyRecords(master, { search, page, limit })
    return res.json(result)
  }
 
  // ── Dynamic master ─────────────────────────────────────────────────────────
  // Fetch the first required text field per master to use as display label
  const { data: labelField } = await supabase
    .from('v_master_schema')
    .select('field_id, field_label, field_slug')
    .eq('master_id', master.id)
    .eq('is_required', true)
    .order('section_order')
    .order('field_order')
    .limit(1)
    .single()
 
  const offset = (page - 1) * limit
 
  let recordsQuery = supabase
    .from('master_records')
    .select('id, created_at', { count: 'exact' })
    .eq('master_id', master.id)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1)

 
  const { data: records, count, error } = await recordsQuery

  if (error) throw { status: 500, message: error.message }
 
  if (!records.length) return res.json({ records: [], total: 0, page, limit })
 
  // Attach label values (first required text field) for list display
  const recordIds = records.map(r => r.id)
  const { data: labelValues } = await supabase
    .from('record_values')
    .select('record_id, value, field_id(label)')
    .in('record_id', recordIds)
    .eq('field_id', labelField?.field_id)

  const labelMap = {}
  for (const lv of labelValues || []) labelMap[lv.record_id] = lv.value

  // Apply search filter in JS (for simplicity; move to DB FTS later if needed)
  let result = records.map(r => ({
    id:         r.id,
    created_at: r.created_at,
    label:      labelMap[r.id] || '(unnamed)',
    field:      labelField.field_label
  }))
 
  if (search) {
    result = result.filter(r =>
      r.label.toLowerCase().includes(search.toLowerCase())
    )
  }
 
  res.json({ records: result, total: count, page, limit })
}))
 
// GET /api/masters/:slug/rate-tracking — RM picker list (must stay before /:slug/records/:id)
router.get('/:slug/rate-tracking', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  if (master.slug !== 'raw-material') {
    throw { status: 404, message: 'Rate tracking is only available for raw materials' }
  }
  const { listRawMaterialsForRateTracking } = require('../services/rmCommercialRateEngine')
  const records = await listRawMaterialsForRateTracking({
    search: req.query.search || '',
    limit: req.query.limit,
  })
  res.json({ records })
}))

// GET /api/masters/:slug/records/:id
// Fetch a single record with all its values (flat + repeatable sections)
// GET /api/masters/:slug/records/:id/rate-history
router.get('/:slug/records/:id/rate-history', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  if (master.slug !== 'raw-material') {
    throw { status: 404, message: 'Rate history is only available for raw materials' }
  }
  if (!isValidUUID(req.params.id)) {
    throw { status: 400, message: 'Invalid record id' }
  }

  const { listRateHistoryForRecord, listCurrentCommercialRates } = require('../services/rmCommercialRateEngine')
  const [historyResult, currentResult] = await Promise.allSettled([
    listRateHistoryForRecord(req.params.id, { limit: req.query.limit }),
    listCurrentCommercialRates(req.params.id),
  ])
  if (historyResult.status === 'rejected' && currentResult.status === 'rejected') {
    throw { status: 500, message: historyResult.reason?.message || 'Unable to load rate history' }
  }
  res.json({
    current: currentResult.status === 'fulfilled' ? currentResult.value : [],
    history: historyResult.status === 'fulfilled' ? historyResult.value : [],
  })
}))

router.get('/:slug/records/:id', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  const { id }  = req.params
 
  // ── Legacy ─────────────────────────────────────────────────────────────────
  if (master.source_type === 'legacy') {
    const record = await getLegacyRecord(master, id)
    return res.json(record)
  }
 
  // ── Dynamic ────────────────────────────────────────────────────────────────
  const { data: record, error: recErr } = await supabase
    .from('master_records')
    .select('id, master_id, image_url, created_at, updated_at')
    .eq('id', id)
    .eq('master_id', master.id)
    .single()
 
  if (recErr || !record) throw { status: 404, message: 'Record not found' }
 
  const {data: label, error: labelErr} = await supabase
    .from('v_master_lookup')
    .select('label')
    .eq("record_id", id)
    .single()

  if (labelErr) throw {status: 404, message: "Record not found"}

    // Flat values
  const { data: flatValues } = await supabase
    .from('record_values')
    .select(`
      field_id,
      value,
      file_url,
      file_urls,
      linked_record_id,
      section_fields (
        label, slug, field_type,
        master_sections ( id, slug, is_repeatable )
      )
    `)
    .eq('record_id', id)
 
  // Repeatable section rows + their values
  const { data: sectionRows } = await supabase
    .from('record_section_rows')
    .select(`
      id, section_id, row_order,
      record_section_values (
        field_id, value, file_url, file_urls, linked_record_id,
        section_fields ( label, slug, field_type )
      ),
      master_sections ( slug, name )
    `)
    .eq('record_id', id)
    .order('row_order')
 
  // Shape flat values into { section_slug: { field_slug: value } }
  const flat = {}
  for (const rv of flatValues || []) {
    const sectionSlug = rv.section_fields?.master_sections?.slug
    if (!sectionSlug) continue
    if (!flat[sectionSlug]) flat[sectionSlug] = {}
    flat[sectionSlug][rv.section_fields.slug] = {
      value:            rv.value,
      file_url:         rv.file_url,
      file_urls:        rv.file_urls,
      linked_record_id: rv.linked_record_id,
    }
  }
 
  // Shape repeatable rows into { section_slug: [ { field_slug: value } ] }
  const repeatable = {}
  for (const row of sectionRows || []) {
    const slug = row.master_sections?.slug
    if (!slug) continue
    if (!repeatable[slug]) repeatable[slug] = []
    const cells = {}
    for (const cell of row.record_section_values || []) {
      cells[cell.section_fields.slug] = {
        value:            cell.value,
        file_url:         cell.file_url,
        file_urls:        cell.file_urls,
        linked_record_id: cell.linked_record_id,
      }
    }
    repeatable[slug].push({ row_id: row.id, row_order: row.row_order, ...cells })
  }
 
  res.json({label: label.label, record, flat, repeatable })
}))
 
// POST /api/masters/:slug/records
// Create a new record
// Body: { flat: { section_slug: { field_slug: value } }, repeatable: { section_slug: [ row ] } }
// Files: multipart fields named as "file__<section_slug>__<field_slug>"
//        or "file__<section_slug>__<row_index>__<field_slug>" for repeatable
router.post('/:slug/records', upload.any(), wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)

  if (master.source_type === 'legacy') {
    throw { status: 400, message: 'Legacy masters use their own routes (/api/suppliers or /api/customers)' }
  }
 
  const body       = JSON.parse(req.body.data || '{}')
  const flatData   = body.flat       || {}
  const repeatData = body.repeatable || {}
  const files      = req.files       || []
 
  const sections = await getMasterSchema(master.id)
 
  // Build a lookup: field_slug → field config (for the whole master)
  const fieldMap = {}
  const sectionMap = {}
  for (const section of sections) {
    sectionMap[section.slug] = section
    for (const field of section.fields) {
      fieldMap[`${section.slug}__${field.slug}`] = field
    }
  }
  const sourceTypeByMasterId = await relatedMasterSourceTypes(Object.values(fieldMap))
  const imageUpdate = await recordImageUpdate(files, body, master.slug)
 
  // Create master record
  const { data: record, error: recErr } = await supabase
    .from('master_records')
    .insert({ master_id: master.id, ...imageUpdate })
    .select()
    .single()
 
  if (recErr) throw { status: 500, message: recErr.message }
 
  // ── Insert flat values ─────────────────────────────────────────────────────
  const flatInserts = []
 
  for (const [sectionSlug, fields] of Object.entries(flatData)) {
    for (const [fieldSlug, value] of Object.entries(fields)) {
      const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
      if (!field) continue
 
      const row = { record_id: record.id, field_id: field.id }
 
      if (field.field_type === 'relation') {
        assignRelationValue(row, field, value, sourceTypeByMasterId)
      } else if (field.field_type === 'file' || field.field_type === 'multi_file') {
        // handled via uploaded files below
        continue
      } else {
        row.value = value != null ? String(value) : null
      }
 
      flatInserts.push(row)
    }
  }
 
  // Handle flat file uploads
  for (const file of files) {
    // file fieldname format: "file__<sectionSlug>__<fieldSlug>"
    const parts = file.fieldname.split('__')
    if (parts.length !== 3) continue
    const [, sectionSlug, fieldSlug] = parts
    const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
    if (!field) continue
 
    const uploaded = await uploadFile(file, master.slug)
    const row = { record_id: record.id, field_id: field.id }
 
    if (field.field_type === 'file') {
      row.file_url = uploaded.url
      row.value = uploaded.name || null
    } else {
      // multi_file — collect all files for this field (preserve original filename)
      const entry = { url: uploaded.url, name: uploaded.name, size: uploaded.size }
      const existing = flatInserts.find(r => r.field_id === field.id)
      if (existing) {
        existing.file_urls.push(entry)
      } else {
        row.file_urls = [entry]
        flatInserts.push(row)
      }
    }
  }
 
  if (flatInserts.length) {
    const { error } = await supabase.from('record_values').insert(flatInserts)
    if (error) {
      console.error('Master record_values insert failed:', error.message || error)
      throw { status: 500, message: error.message }
    }
  }
 
  // ── Insert repeatable rows ─────────────────────────────────────────────────
  for (const [sectionSlug, rows] of Object.entries(repeatData)) {
    const section = sectionMap[sectionSlug]
    if (!section || !section.is_repeatable) continue
 
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      const rowData = rows[rowIndex]
 
      const { data: sectionRow, error: rowErr } = await supabase
        .from('record_section_rows')
        .insert({ record_id: record.id, section_id: section.id, row_order: rowIndex })
        .select()
        .single()
 
      if (rowErr) throw { status: 500, message: rowErr.message }
 
      const cellInserts = []
 
      for (const [fieldSlug, value] of Object.entries(rowData)) {
        const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
        if (!field) continue
 
        const cell = { row_id: sectionRow.id, field_id: field.id }
 
        if (field.field_type === 'relation') {
          assignRelationValue(cell, field, value, sourceTypeByMasterId)
        } else if (field.field_type === 'file' || field.field_type === 'multi_file') {
          continue // handled via uploaded files
        } else {
          cell.value = value != null ? String(value) : null
        }
 
        cellInserts.push(cell)
      }
 
      // Handle repeatable file uploads
      // fieldname format: "file__<sectionSlug>__<rowIndex>__<fieldSlug>"
      for (const file of files) {
        const parts = file.fieldname.split('__')
        if (parts.length !== 4) continue
        const [, fSectionSlug, fRowIndex, fFieldSlug] = parts
        if (fSectionSlug !== sectionSlug || parseInt(fRowIndex) !== rowIndex) continue
 
        const field = fieldMap[`${sectionSlug}__${fFieldSlug}`]
        if (!field) continue
 
        const uploaded = await uploadFile(file, master.slug)
        const cell = { row_id: sectionRow.id, field_id: field.id }
 
        if (field.field_type === 'file') {
          cell.file_url = uploaded.url
          cellInserts.push(cell)
        } else {
          addMultiFileCell(cellInserts, sectionRow.id, field.id, uploaded.url)
        }
      }
 
      if (cellInserts.length) {
        const { error } = await supabase.from('record_section_values').insert(cellInserts)
        if (error) throw { status: 500, message: error.message }
      }
    }
  }
 
  res.status(201).json({ id: record.id })
}))
 
// PUT /api/masters/:slug/records/:id
// Full update — replaces all values for the record
// Same body/file format as POST
router.put('/:slug/records/:id', upload.any(), wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  if (master.source_type === 'legacy') {
    throw { status: 400, message: 'Use legacy routes for this master' }
  }

  const { id } = req.params

  // Verify record exists
  const { data: existing, error: chkErr } = await supabase
    .from('master_records')
    .select('id')
    .eq('id', id)
    .eq('master_id', master.id)
    .single()

  if (chkErr || !existing) throw { status: 404, message: 'Record not found' }

  // Parse body
  const body       = JSON.parse(req.body.data || '{}')
  const flatData   = body.flat       || {}
  const repeatData = body.repeatable || {}
  const files      = req.files       || []

  // Build schema maps
  const sections   = await getMasterSchema(master.id)
  const fieldMap   = {}
  const sectionMap = {}
  for (const section of sections) {
    sectionMap[section.slug] = section
    for (const field of section.fields) fieldMap[`${section.slug}__${field.slug}`] = field
  }
  const sourceTypeByMasterId = await relatedMasterSourceTypes(Object.values(fieldMap))

  // ── Flat values — upsert only what's sent, don't touch the rest ──────────
  const flatUpserts = []

  for (const [sectionSlug, fields] of Object.entries(flatData)) {
    for (const [fieldSlug, value] of Object.entries(fields)) {
      const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
      if (!field) continue
      const row = { record_id: id, field_id: field.id }
      if (field.field_type === 'relation')                              assignRelationValue(row, field, value, sourceTypeByMasterId)
      else if (field.field_type === 'file' || field.field_type === 'multi_file') continue // handled below
      else                                                               row.value = value != null ? String(value) : null
      flatUpserts.push(row)
    }
  }

// Group all uploaded files by field_id first
const filesByField = {}
for (const file of files) {
  const parts = file.fieldname.split('__')
  if (parts.length !== 3) continue
  const [, sectionSlug, fieldSlug] = parts
  const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
  if (!field) continue
  const uploaded = await uploadFile(file, master.slug)
  if (!filesByField[field.id]) filesByField[field.id] = { field, entries: [] }
  filesByField[field.id].entries.push({ url: uploaded.url, name: uploaded.name, size: uploaded.size })
}

// removed_files: { section_slug: { field_slug: [url, ...] } } for flat multi_file fields
for (const [sectionSlug, fields] of Object.entries(body.removed_files || {})) {
  for (const [fieldSlug, list] of Object.entries(fields || {})) {
    const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
    if (field?.field_type !== 'multi_file') continue
    const removed = urlSet(list)
    if (!removed.size) continue
    if (!filesByField[field.id]) filesByField[field.id] = { field, entries: [] }
    filesByField[field.id].removed = removed
  }
}

// Now one upsert row per field
for (const [fieldId, { field, entries, removed }] of Object.entries(filesByField)) {
  const row = { record_id: id, field_id: fieldId }
  if (field.field_type === 'file') {
    // single file — last upload wins
    const last = entries[entries.length - 1]
    row.file_url = last.url
    row.value = last.name || null
  } else {
    // multi_file — fetch once, drop removed files, append all new entries together
    const { data: existingVal, error: existingErr } = await supabase
      .from('record_values')
      .select('file_urls')
      .eq('record_id', id)
      .eq('field_id', fieldId)
      .maybeSingle()
    if (existingErr) throw { status: 500, message: existingErr.message }
    const preserved = (existingVal?.file_urls || []).filter((entry) => !removed?.has(storedFileUrl(entry)))
    row.file_urls = [...preserved, ...entries]
  }
  flatUpserts.push(row)
}

  if (flatUpserts.length) {
    const { error } = await supabase
      .from('record_values')
      .upsert(flatUpserts, { onConflict: 'record_id,field_id' })
    if (error) throw { status: 500, message: error.message }
  }

  // ── Repeatable rows — wipe only sections being sent, reinsert ────────────
  // kept_row_files: { section_slug: { row_index: { field_slug: [url, ...] } } }
  const keptRowFiles = body.kept_row_files || {}
  const storedRowFiles = {}
  for (const sectionSlug of Object.keys(repeatData)) {
    const section = sectionMap[sectionSlug]
    if (!section?.is_repeatable || !keptRowFiles[sectionSlug]) continue
    storedRowFiles[sectionSlug] = await loadSectionFiles(id, section)
  }

  for (const sectionSlug of Object.keys(repeatData)) {
    const section = sectionMap[sectionSlug]
    if (!section?.is_repeatable) continue

    // Only delete rows for this specific section, not everything
    const { error: delErr } = await supabase
      .from('record_section_rows')
      .delete()
      .eq('record_id', id)
      .eq('section_id', section.id)
    if (delErr) throw { status: 500, message: delErr.message }
  }

  for (const [sectionSlug, rows] of Object.entries(repeatData)) {
    const section = sectionMap[sectionSlug]
    if (!section?.is_repeatable) continue

    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      const { data: sectionRow, error: sectionError } = await supabase
        .from('record_section_rows')
        .insert({ record_id: id, section_id: section.id, row_order: rowIndex })
        .select()
        .single()

      if (sectionError) throw { status: 500, message: sectionError.message }

      const cellInserts = []

      for (const [fieldSlug, value] of Object.entries(rows[rowIndex])) {
        const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
        if (!field) continue
        const cell = { row_id: sectionRow.id, field_id: field.id }
        if (field.field_type === 'relation')                              assignRelationValue(cell, field, value, sourceTypeByMasterId)
        else if (field.field_type === 'file' || field.field_type === 'multi_file') continue
        else                                                               cell.value = value != null ? String(value) : null
        cellInserts.push(cell)
      }

      // Carry over saved files; only URLs this record already held are accepted
      for (const [fieldSlug, list] of Object.entries(keptRowFiles[sectionSlug]?.[rowIndex] || {})) {
        const field = fieldMap[`${sectionSlug}__${fieldSlug}`]
        const stored = field && storedRowFiles[sectionSlug]?.[field.id]
        if (!stored) continue
        const kept = [...urlSet(list)].filter((url) => stored.has(url))
        if (!kept.length) continue
        if (field.field_type === 'file') {
          cellInserts.push({ row_id: sectionRow.id, field_id: field.id, file_url: kept[0] })
        } else if (field.field_type === 'multi_file') {
          cellInserts.push({ row_id: sectionRow.id, field_id: field.id, file_urls: kept.map((url) => stored.get(url)) })
        }
      }

      for (const file of files) {
        const parts = file.fieldname.split('__')
        if (parts.length !== 4) continue
        const [, fS, fR, fF] = parts
        if (fS !== sectionSlug || parseInt(fR) !== rowIndex) continue
        const field = fieldMap[`${sectionSlug}__${fF}`]
        if (!field) continue
        const uploaded = await uploadFile(file, master.slug)
        if (field.field_type === 'file') {
          const kept = cellInserts.find((c) => c.field_id === field.id)
          if (kept) kept.file_url = uploaded.url
          else cellInserts.push({ row_id: sectionRow.id, field_id: field.id, file_url: uploaded.url })
        } else {
          addMultiFileCell(cellInserts, sectionRow.id, field.id, uploaded.url)
        }
      }

      if (cellInserts.length) {
        const { error } = await supabase.from('record_section_values').insert(cellInserts)
        if (error) throw { status: 500, message: error.message }
      }
    }
  }

  const imageUpdate = await recordImageUpdate(files, body, master.slug)

  // Update timestamp last
  const { error: touchErr } = await supabase
    .from('master_records')
    .update({ updated_at: new Date().toISOString(), ...imageUpdate })
    .eq('id', id)
  if (touchErr) throw { status: 500, message: touchErr.message }

  return res.status(200).json({ id })
}))
 
// PATCH /api/masters/:slug/records/:id/rename-file
// Rename display filename for a single-file or multi-file attachment on a master record
router.patch('/:slug/records/:id/rename-file', wrap(async (req, res) => {
  const { id } = req.params
  const rawUrl = String(req.body?.file_url || '').trim()
  const rawName = String(req.body?.new_name || '').trim().replace(/[\\/]+/g, ' ').trim()

  if (!rawUrl || !rawName) {
    return res.status(400).json({ error: 'file_url and new_name are required' })
  }

  // Strip query string (?access_token=...) and local origin prefix to match stored URL
  const normalizeUrl = (u) => {
    const clean = String(u || '').split(/[?#]/)[0]
    const mediaIdx = clean.indexOf('/api/media/file/')
    return mediaIdx >= 0 ? clean.slice(mediaIdx) : clean
  }
  const targetNorm = normalizeUrl(rawUrl)

  const extMatch = targetNorm.match(/(\.[a-z0-9]{1,8})$/i)
  const origExt = extMatch ? extMatch[1] : ''
  const finalName =
    origExt && !rawName.toLowerCase().endsWith(origExt.toLowerCase())
      ? `${rawName}${origExt}`
      : rawName

  // 1. Check flat record_values
  const { data: flatRows, error: flatErr } = await supabase
    .from('record_values')
    .select('id, field_id, file_url, file_urls')
    .eq('record_id', id)
  if (flatErr) throw { status: 500, message: flatErr.message }

  for (const row of flatRows || []) {
    if (row.file_url && normalizeUrl(row.file_url) === targetNorm) {
      const { error: updErr } = await supabase
        .from('record_values')
        .update({ value: finalName })
        .eq('id', row.id)
      if (updErr) throw { status: 500, message: updErr.message }
      return res.json({ ok: true, name: finalName, file_url: row.file_url })
    }
    if (Array.isArray(row.file_urls) && row.file_urls.length) {
      let matchedUrl = null
      const nextList = row.file_urls.map((entry) => {
        const u = storedFileUrl(entry)
        if (u && normalizeUrl(u) === targetNorm) {
          matchedUrl = u
          const size = typeof entry === 'object' && entry?.size ? entry.size : undefined
          return size ? { url: u, name: finalName, size } : { url: u, name: finalName }
        }
        return entry
      })
      if (matchedUrl) {
        const { error: updErr } = await supabase
          .from('record_values')
          .update({ file_urls: nextList })
          .eq('id', row.id)
        if (updErr) throw { status: 500, message: updErr.message }
        return res.json({ ok: true, name: finalName, file_url: matchedUrl })
      }
    }
  }

  // 2. Check repeatable record_section_values
  const { data: secRows, error: secErr } = await supabase
    .from('record_section_rows')
    .select('id, record_section_values(id, file_url, file_urls)')
    .eq('record_id', id)
  if (secErr) throw { status: 500, message: secErr.message }

  for (const sRow of secRows || []) {
    for (const cell of sRow.record_section_values || []) {
      if (cell.file_url && normalizeUrl(cell.file_url) === targetNorm) {
        const { error: updErr } = await supabase
          .from('record_section_values')
          .update({ value: finalName })
          .eq('id', cell.id)
        if (updErr) throw { status: 500, message: updErr.message }
        return res.json({ ok: true, name: finalName, file_url: cell.file_url })
      }
      if (Array.isArray(cell.file_urls) && cell.file_urls.length) {
        let matchedUrl = null
        const nextList = cell.file_urls.map((entry) => {
          const u = storedFileUrl(entry)
          if (u && normalizeUrl(u) === targetNorm) {
            matchedUrl = u
            const size = typeof entry === 'object' && entry?.size ? entry.size : undefined
            return size ? { url: u, name: finalName, size } : { url: u, name: finalName }
          }
          return entry
        })
        if (matchedUrl) {
          const { error: updErr } = await supabase
            .from('record_section_values')
            .update({ file_urls: nextList })
            .eq('id', cell.id)
          if (updErr) throw { status: 500, message: updErr.message }
          return res.json({ ok: true, name: finalName, file_url: matchedUrl })
        }
      }
    }
  }

  return res.status(404).json({ error: 'Attachment not found on this record' })
}))

// DELETE /api/masters/:slug/records/:id
router.delete('/:slug/records/:id', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  if (master.source_type === 'legacy') {
    throw { status: 400, message: 'Use legacy routes for this master' }
  }
 
  const { error } = await supabase
    .from('master_records')
    .delete()
    .eq('id', req.params.id)
    .eq('master_id', master.id)
 
  if (error) throw { status: 500, message: error.message }
  res.json({ success: true })
}))
 
// GET /api/masters/:slug/lookup
// Used by relation field dropdowns — returns id + label pairs
// Works for both dynamic and legacy masters
router.get('/:slug/lookup', wrap(async (req, res) => {
  const master = await getMaster(req.params.slug)
  const search = req.query.search || ''
  const forComponent = req.query.for_component || ''
  const recordId = req.query.record_id || ''

  if (recordId) {
    const { data, error } = await supabase
      .from('v_master_lookup')
      .select('record_id, label')
      .eq('master_slug', master.slug)
      .eq('record_id', recordId)
      .maybeSingle()
    if (error) throw { status: 500, message: error.message }
    return res.json(data ? [data] : [])
  }

  if (master.slug === 'raw-material' && req.query.display === 'name') {
    const { getRawMaterialNames } = require('../services/rawMaterialName');
    const { data, error } = await supabase
      .from('v_master_lookup')
      .select('record_id, label')
      .eq('master_slug', master.slug)
      .limit(5000)
    if (error) throw { status: 500, message: error.message }
    const names = await getRawMaterialNames((data || []).map((r) => r.record_id))
    const term = String(search).trim().toLowerCase()
    const rows = (data || [])
      .map((r) => ({ record_id: r.record_id, label: names.get(r.record_id) || r.label, code: r.label }))
      .filter((r) => !term || r.label.toLowerCase().includes(term) || r.code.toLowerCase().includes(term))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      .slice(0, 50)
      .map(({ record_id, label }) => ({ record_id, label }))
    return res.json(rows)
  }

  if (master.slug === 'tool' && forComponent) {
    const { loadToolRecordIdsForComponent } = require('../services/masterFieldEngine');
    const allowedIds = await loadToolRecordIdsForComponent(forComponent);
    if (!allowedIds.length) return res.json([]);
    let query = supabase
      .from('v_master_lookup')
      .select('record_id, label')
      .eq('master_slug', master.slug)
      .in('record_id', allowedIds)
      .order('label')
      .limit(50);
    if (search) query = query.ilike('label', `%${search}%`);
    const { data, error } = await query;
    if (error) throw { status: 500, message: error.message };
    return res.json(data);
  }

  let query = supabase
    .from('v_master_lookup')
    .select('record_id, label')
    .eq('master_slug', master.slug)
    .order('label')
    .limit(50)
 
  if (search) {
    query = query.ilike('label', `%${search}%`)
  }
 
  const { data, error } = await query
  if (error) throw { status: 500, message: error.message }
 
  res.json(data)
}))

router.get('/:slug/record', async(req,res)=>{
  const master= await getMaster(req.params.slug)

    // ── Dynamic master ─────────────────────────────────────────────────────────
  const sections = await getMasterSchema(master.id)
  const columns = listableColumns(sections)

  const { data: records, count, error } = await supabase
    .from('master_records')
    .select('id, image_url, created_at', { count: 'exact' })
    .eq('master_id', master.id)
    .order('created_at', { ascending: false })

  if (error) throw { status: 500, message: error.message }

  if (!records.length) {
    return res.json({
      columns,
      records: [],
      total: 0,
    })
  }

  const recordIds = records.map(r => r.id)
  const fieldById = Object.fromEntries(columns.map((column) => [column.id, column]))
  const flatIds = columns.filter((column) => !column.repeatable).map((column) => column.id)
  const repeatIds = columns.filter((column) => column.repeatable).map((column) => column.id)
  const [flatValues, repeatValues] = await Promise.all([
    flatIds.length ? fetchRecordFieldValues(recordIds, flatIds) : [],
    repeatIds.length ? fetchRepeatableFieldValues(recordIds, repeatIds) : [],
  ])
  const labelById = await lookupRecordLabels(
    [...flatValues, ...repeatValues].map((row) => relationId(row, fieldById[row.field_id])).filter(Boolean)
  )

  const valuesMap = {}
  for (const row of flatValues) {
    if (!valuesMap[row.record_id]) valuesMap[row.record_id] = {}
    valuesMap[row.record_id][row.field_id] = cellText(row, labelById, fieldById[row.field_id])
  }
  const repeatBuckets = {}
  for (const row of repeatValues) {
    const key = `${row.record_id}:${row.field_id}`
    if (!repeatBuckets[key]) repeatBuckets[key] = []
    repeatBuckets[key].push(row)
  }
  for (const bucket of Object.values(repeatBuckets)) {
    bucket.sort((a, b) => a.row_order - b.row_order)
    const text = bucket.map((row) => cellText(row, labelById, fieldById[row.field_id])).filter(Boolean).join(' · ')
    const first = bucket[0]
    if (!valuesMap[first.record_id]) valuesMap[first.record_id] = {}
    valuesMap[first.record_id][first.field_id] = text
  }

  const result = records.map(record => ({
    id: record.id,
    image_url: record.image_url || null,
    created_at: record.created_at,
    values: valuesMap[record.id] || {}
  }))

  res.json({
    columns,
    records: result,
    total: count,
  })
})

router.get('/:id', wrap(async(req,res)=>{
  const {id} = req.params

  const {data: master, error} = await supabase
  .from("masters")
  .select("*")
  .eq('id',id)
  .single()

  if(error || !master){
    throw {status: 404, message: 'Master not found'}
  }

  const sections = await getMasterSchema(id)

  res.json({
    master, 
    sections
  })
}))
 

router.post('/', wrap(async(req,res)=>{
  const {master, sections}= req.body

  const {data: newMaster, error:masterError} = await supabase
  .from('masters')
  .insert({
    name: master.name,
    slug: master.slug,
    description: master.description,
    icon: master.icon,
    source_type: 'dynamic',
    is_active: true
  })
  .select()
  .single()

  if(masterError) throw masterError

  for(let sectionIndex= 0 ; sectionIndex<sections.length; sectionIndex++){
    const section = sections[sectionIndex]

    const {data: newSection, error:sectionErr} = await supabase
    .from("master_sections")
    .insert({
      master_id: newMaster.id,
      name: section.name,
      slug: section.slug,
      is_repeatable: section.is_repeatable,
      display_order: sectionIndex+1
    })
    .select()
    .single()

    if (sectionErr) throw sectionErr

    const fieldRows = section.fields.map((field,fieldIndex)=>({
      section_id: newSection.id,
      label: field.label,
      slug: field.slug,
      field_type: field.field_type,
      options: field.options || null,
      related_master_id: field.related_master_id || null,
      placeholder: field.placeholder || null,
      is_required: field.is_required || false,
      display_order: fieldIndex + 1
    }))

    if (fieldRows.length) {
      const { error: fieldError } = await supabase
        .from('section_fields')
        .insert(fieldRows)
      if (fieldError) throw fieldError
    }
  }

  return res.status(201).json({
    master: newMaster,
    id: newMaster.id,
  })
}))

router.put('/:id', wrap(async (req, res) => {
  const { id } = req.params;
  if (!isValidUUID(id)) return res.status(400).json({ message: 'Invalid master id' });
 
  // Client sends { master, sections } at the top level (not nested under body)
  const master = req.body?.master
  const sections = req.body?.sections

 
  if (!master?.name || !master?.slug) {
    return res.status(400).json({ message: 'master.name and master.slug are required' });
  }
 
  // ── 1. Verify master exists ──────────────────────────────────────────────
  const { data: existing, error: checkErr } = await supabase
    .from('masters')
    .select('id')
    .eq('id', id)
    .single();
 
  if (checkErr || !existing) return res.status(404).json({ message: 'Master not found' });
 
  // ── 2. Update master row ─────────────────────────────────────────────────
  const { data: updatedMaster, error: mErr } = await supabase
    .from('masters')
    .update(clean({
      name:        master.name,
      slug:        master.slug,
      description: master.description ?? null,
      icon:        master.icon        ?? null,
    }))
    .eq('id', id)
    .select()
    .single();
 
  if (mErr) {
    if (mErr.code === '23505') return res.status(409).json({ message: `Slug "${master.slug}" is already used by another master` });
    return res.status(500).json({ message: mErr.message });

  }

  // ── 3. Sync sections ─────────────────────────────────────────────────────
  //
  // Strategy: compare incoming section ids against existing db rows.
  //   • ids present in DB but NOT in payload  → delete (cascades to fields via FK)
  //   • ids present in payload with valid uuid → upsert
  //   • ids absent / null in payload           → insert as new
  //
  const incomingSectionIds = (sections || [])
    .map((s) => s.id)
    .filter(isValidUUID);
 
  // Fetch current section ids for this master
  const { data: existingSections, error: esErr } = await supabase
    .from('master_sections')
    .select('id')
    .eq('master_id', id);
 
  if (esErr) return res.status(500).json({ message: esErr.message });
 
  const existingSectionIds = (existingSections || []).map((s) => s.id);
 
  // Sections to hard-delete (removed from UI)
  const toDeleteSectionIds = existingSectionIds.filter((eid) => !incomingSectionIds.includes(eid));
 
  if (toDeleteSectionIds.length > 0) {
    // Collect all field ids belonging to the sections being deleted
    const { data: fieldsToDelete } = await supabase
      .from('section_fields')
      .select('id')
      .in('section_id', toDeleteSectionIds);

    const fieldIdsToDelete = (fieldsToDelete || []).map((f) => f.id);

    // Cascade-delete record_values and section row values that reference these fields
    if (fieldIdsToDelete.length > 0) {
      await supabase.from('record_section_values').delete().in('field_id', fieldIdsToDelete);
      await supabase.from('record_values').delete().in('field_id', fieldIdsToDelete);
    }

    await supabase.from('section_fields').delete().in('section_id', toDeleteSectionIds);
    const { error: delErr } = await supabase
      .from('master_sections')
      .delete()
      .in('id', toDeleteSectionIds);
    if (delErr) return res.status(500).json({ message: delErr.message });
  }
 
  // ── 4. Upsert remaining sections + their fields ──────────────────────────
  
  const syncedSections = await upsertSectionsAndFields(id, sections || []);
 
  return res.json({ master: updatedMaster, sections: syncedSections });
}));
 
/* ─── Shared helper: upsert sections + fields for a master ───────────────── */
async function upsertSectionsAndFields(masterId, sections) {
  const results = [];
 
  for (const [sIdx, section] of sections.entries()) {
    const syncedFields = [];
    const sectionPayload = clean({
      master_id:     masterId,
      name:          section.name,
      slug:          section.slug,
      is_repeatable: section.is_repeatable ?? false,
      display_order: sIdx + 1,
    });
 
    let sectionRow;
 
    if (section.id && isValidUUID(section.id)) {
      // Update existing section
      const { data, error } = await supabase
        .from('master_sections')
        .update(sectionPayload)
        .eq('id', section.id)
        .eq('master_id', masterId)   // safety: don't update sections belonging to other masters
        .select()
        .single();
 
      if (error) throw new Error(`Section update failed: ${error.message}`);
      sectionRow = data;
    } else {
      // Insert new section
      const { data, error } = await supabase
        .from('master_sections')
        .insert(sectionPayload)
        .select()
        .single();
 
      if (error) throw new Error(`Section insert failed: ${error.message}`);
      sectionRow = data;
    }
 
    // ── Sync fields for this section ───────────────────────────────────────
    const incomingFieldIds = (section.fields || [])
      .map((f) => f.id)
      .filter(isValidUUID);
 
    // Delete fields that were removed in the UI
    const { data: existingFields } = await supabase
      .from('section_fields')
      .select('id')
      .eq('section_id', sectionRow.id);
 
    const existingFieldIds = (existingFields || []).map((f) => f.id);
    const toDeleteFieldIds = existingFieldIds.filter((eid) => !incomingFieldIds.includes(eid));
 
    if (toDeleteFieldIds.length > 0) {
      // Cascade-delete record data referencing these fields before removing the field definitions
      await supabase.from('record_section_values').delete().in('field_id', toDeleteFieldIds);
      await supabase.from('record_values').delete().in('field_id', toDeleteFieldIds);
      await supabase.from('section_fields').delete().in('id', toDeleteFieldIds);
    }
 
    // Upsert each field
    for (const [fIdx, field] of (section.fields || []).entries()) {
      const fieldPayload = clean({
        section_id:        sectionRow.id,
        label:             field.label,
        slug:              field.slug,
        field_type:        field.field_type,
        options:           field.options?.length ? field.options : null,
        related_master_id: field.related_master_id && isValidUUID(field.related_master_id)
                             ? field.related_master_id
                             : null,
        is_required:       field.is_required ?? false,
        display_order:     fIdx + 1,
      });
 
      let fieldRow;
 
      if (field.id && isValidUUID(field.id)) {
        const { data, error } = await supabase
          .from('section_fields')
          .update(fieldPayload)
          .eq('id', field.id)
          .eq('section_id', sectionRow.id)
          .select()
          .single();
 
        if (error) throw new Error(`Field update failed: ${error.message}`);
        fieldRow = data;
      } else {
        const { data, error } = await supabase
          .from('section_fields')
          .insert(fieldPayload)
          .select()
          .single();
 
        if (error) throw new Error(`Field insert failed: ${error.message}`);
        fieldRow = data;
      }
 
      syncedFields.push(fieldRow);
    }
 
    results.push({ ...sectionRow, fields: syncedFields });
  }
 
  return results;
}


router.delete('/:id', wrap(async (req, res) => {
  const { id } = req.params

  const { data: sections } = await supabase
    .from('master_sections')
    .select('id')
    .eq('master_id', id)

  const sectionIds = sections?.map(s => s.id) || []

  if (sectionIds.length) {
    await supabase
      .from('section_fields')
      .delete()
      .in('section_id', sectionIds)

    await supabase
      .from('master_sections')
      .delete()
      .eq('master_id', id)
  }

  await supabase
    .from('masters')
    .delete()
    .eq('id', id)

  res.json({
    success: true
  })
}))


module.exports = router