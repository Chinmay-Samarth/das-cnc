/**
 * Display names for raw materials: "<grade> <size>" (e.g. "EN1AL 19"), without the RM code.
 */
const { getDb } = require('../lib/db');

const supabase = getDb();

const NAME_FIELD_SLUGS = ['raw_material_grade', 'raw_material_size'];
const IN_CHUNK = 200;

let fieldCache = null;

async function loadNameFields() {
  if (fieldCache) return fieldCache;
  const { data, error } = await supabase
    .from('section_fields')
    .select('id, slug, master_sections!inner(masters!inner(slug))')
    .in('slug', NAME_FIELD_SLUGS)
    .eq('master_sections.masters.slug', 'raw-material');
  if (error) throw error;
  const bySlug = new Map((data || []).map((f) => [f.slug, f.id]));
  fieldCache = {
    gradeId: bySlug.get('raw_material_grade') || null,
    sizeId: bySlug.get('raw_material_size') || null,
  };
  return fieldCache;
}

/** Map of record id -> "grade size" for the given raw material ids (missing when both are blank). */
async function getRawMaterialNames(recordIds) {
  const ids = [...new Set((recordIds || []).filter(Boolean))];
  const names = new Map();
  if (!ids.length) return names;

  const { gradeId, sizeId } = await loadNameFields();
  const fieldIds = [gradeId, sizeId].filter(Boolean);
  if (!fieldIds.length) return names;

  const parts = new Map();
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await supabase
      .from('record_values')
      .select('record_id, field_id, value')
      .in('field_id', fieldIds)
      .in('record_id', ids.slice(i, i + IN_CHUNK));
    if (error) throw error;
    for (const row of data || []) {
      const entry = parts.get(row.record_id) || {};
      if (row.field_id === gradeId) entry.grade = String(row.value || '').trim();
      if (row.field_id === sizeId) entry.size = String(row.value || '').trim();
      parts.set(row.record_id, entry);
    }
  }

  for (const [id, { grade, size }] of parts) {
    const name = [grade, size].filter(Boolean).join(' ');
    if (name) names.set(id, name);
  }
  return names;
}

module.exports = { getRawMaterialNames };
