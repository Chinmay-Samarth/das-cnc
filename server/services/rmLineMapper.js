/**
 * Regex-based mapping of purchase invoice line descriptions → raw-material records.
 */

const { getDb } = require('../lib/db');

const supabase = getDb();

const MASTER_SLUG = 'raw-material';
const FIELD_SLUGS = [
  'raw_material_id',
  'raw_material_size',
  'raw_material_grade',
  'characteristics',
];

let cache = { loadedAt: 0, items: [] };
const CACHE_TTL_MS = 60_000;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[Øø⌀∅φΦ]/g, 'dia ')
    .replace(/\b(?:dia|diameter)\.?\b/g, 'dia ')
    // OCR: ø3.91 → 03.91 / o3.91 / O3.91 before tool words
    .replace(
      /(?<![a-z0-9.])[o0q]\s*(\d+\.\d{1,3})\s*(?=(?:sc\s*)?reamer|drill|end\s*mill|cutter|tap\b|die\b|hss|carbide|insert|mm\b)/g,
      'dia $1 '
    )
    .replace(/\bscreamer\b/g, 'sc reamer')
    .replace(/(\d)(sc\s*reamer)/g, '$1 $2')
    .replace(/[×x]/gi, ' x ')
    .replace(/[^a-z0-9.\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sizeTokenVariants(size) {
  const raw = String(size || '').trim();
  if (!raw) return [];
  const norm = normalizeText(raw);
  const variants = new Set([norm]);

  // "8" and "8.0" / "Ø 8" style
  const num = norm.replace(/^dia\s+/, '').trim();
  if (num) {
    variants.add(num);
    variants.add(`dia ${num}`);
    const asFloat = Number(num);
    if (Number.isFinite(asFloat)) {
      variants.add(String(asFloat));
      variants.add(`dia ${asFloat}`);
    }
  }

  // rectangular "22.5 x 16.5"
  if (/\sx\s/.test(norm)) {
    variants.add(norm.replace(/\s+/g, ' '));
  }

  return [...variants].filter(Boolean);
}

function buildTokenRegex(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  // Word-ish boundaries so "8" does not match "18" / "80"
  const escaped = escapeRegex(t).replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![a-z0-9.])${escaped}(?![a-z0-9.])`, 'i');
}

function labelFor(item) {
  const parts = [item.rmId, item.size, item.grade].filter(Boolean);
  return parts.join(' · ') || item.rmId || item.recordId;
}

async function loadRmCatalog(force = false) {
  const now = Date.now();
  if (!force && cache.items.length && now - cache.loadedAt < CACHE_TTL_MS) {
    return cache.items;
  }

  const { data: master, error: mErr } = await supabase
    .from('masters')
    .select('id')
    .eq('slug', MASTER_SLUG)
    .maybeSingle();
  if (mErr) throw mErr;
  if (!master?.id) {
    cache = { loadedAt: now, items: [] };
    return [];
  }

  const { data: sections, error: sErr } = await supabase
    .from('master_sections')
    .select('id, slug')
    .eq('master_id', master.id);
  if (sErr) throw sErr;
  const general = (sections || []).find((s) => s.slug === 'general');
  if (!general) {
    cache = { loadedAt: now, items: [] };
    return [];
  }

  const { data: fields, error: fErr } = await supabase
    .from('section_fields')
    .select('id, slug')
    .eq('section_id', general.id)
    .in('slug', FIELD_SLUGS);
  if (fErr) throw fErr;

  const fieldBySlug = Object.fromEntries((fields || []).map((f) => [f.slug, f.id]));
  const fieldIds = Object.values(fieldBySlug);
  if (!fieldIds.length) {
    cache = { loadedAt: now, items: [] };
    return [];
  }

  const { data: records, error: rErr } = await supabase
    .from('master_records')
    .select('id')
    .eq('master_id', master.id);
  if (rErr) throw rErr;
  const recordIds = (records || []).map((r) => r.id);
  if (!recordIds.length) {
    cache = { loadedAt: now, items: [] };
    return [];
  }

  const { data: values, error: vErr } = await supabase
    .from('record_values')
    .select('record_id, field_id, value')
    .in('record_id', recordIds)
    .in('field_id', fieldIds);
  if (vErr) throw vErr;

  const byRecord = {};
  for (const row of values || []) {
    if (!byRecord[row.record_id]) byRecord[row.record_id] = {};
    const slug = Object.keys(fieldBySlug).find((s) => fieldBySlug[s] === row.field_id);
    if (slug) byRecord[row.record_id][slug] = row.value || '';
  }

  const items = recordIds.map((id) => {
    const vals = byRecord[id] || {};
    const size = String(vals.raw_material_size || '').trim();
    const grade = String(vals.raw_material_grade || '').trim();
    const rmId = String(vals.raw_material_id || '').trim();
    const characteristics = String(vals.characteristics || '').trim();
    return {
      recordId: id,
      rmId,
      size,
      grade,
      characteristics,
      sizeTokens: sizeTokenVariants(size),
      gradeNorm: normalizeText(grade),
      rmIdNorm: normalizeText(rmId),
      charNorm: normalizeText(characteristics),
      label: labelFor({
        recordId: id,
        rmId,
        size,
        grade,
      }),
    };
  });

  cache = { loadedAt: now, items };
  return items;
}

function scoreItemAgainstDescription(item, descriptionNorm) {
  if (!descriptionNorm) return { score: 0, sizeHit: false, gradeHit: false, idHit: false };

  let score = 0;
  let sizeHit = false;
  let gradeHit = false;
  let idHit = false;

  if (item.rmIdNorm) {
    const re = buildTokenRegex(item.rmIdNorm);
    if (re && re.test(descriptionNorm)) {
      idHit = true;
      score += 120;
    }
  }

  for (const token of item.sizeTokens) {
    const re = buildTokenRegex(token);
    if (re && re.test(descriptionNorm)) {
      sizeHit = true;
      score += 80;
      break;
    }
  }

  if (item.gradeNorm) {
    const re = buildTokenRegex(item.gradeNorm);
    if (re && re.test(descriptionNorm)) {
      gradeHit = true;
      score += 60;
    }
  }

  if (item.charNorm) {
    const re = buildTokenRegex(item.charNorm);
    if (re && re.test(descriptionNorm)) {
      score += 25;
    }
  }

  return { score, sizeHit, gradeHit, idHit };
}

/**
 * Map a single line description to an RM record when confidence is clear.
 * Accept only when RM id matches, or both grade AND size are found on the line.
 */
function matchDescriptionToRm(description, catalog) {
  const descriptionNorm = normalizeText(description);
  if (!descriptionNorm || !catalog?.length) return null;

  const scored = catalog
    .map((item) => ({ item, ...scoreItemAgainstDescription(item, descriptionNorm) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return null;

  // Prefer exact RM-id hits; otherwise require grade + size together.
  const eligible = scored.filter((row) => row.idHit || (row.sizeHit && row.gradeHit));
  if (!eligible.length) return null;

  const top = eligible[0];
  const tied = eligible.filter((r) => r.score === top.score);
  if (tied.length > 1) return null;

  return {
    master_record_id: top.item.recordId,
    master_record_label: top.item.label,
    master_slug: MASTER_SLUG,
    item_category: 'raw_material',
    match_confidence: 'high',
    match_source: top.idHit ? 'rm_id' : 'rm_grade_size',
  };
}

/**
 * Map invoice lines → raw materials.
 * Order: keep existing id → supplier alias memory → grade+size / RM id regex.
 */
async function mapInvoiceLinesToRawMaterials(lines = [], options = {}) {
  const catalog = await loadRmCatalog();
  const supplierId = options.supplierId || null;
  let lookupAlias = null;
  if (supplierId) {
    try {
      ({ lookupSupplierItemAlias: lookupAlias } = require('./invoiceAliasEngine'));
    } catch {
      lookupAlias = null;
    }
  }

  const result = [];
  for (const line of lines || []) {
    const description = line.scanned_description || line.description || '';
    if (line.master_record_id) {
      result.push({ ...line });
      continue;
    }

    if (lookupAlias && description) {
      try {
        const aliasHit = await lookupAlias(supplierId, description);
        if (aliasHit?.master_record_id) {
          result.push({
            ...line,
            item_category: aliasHit.item_category || 'raw_material',
            master_record_id: aliasHit.master_record_id,
            master_record_label: aliasHit.master_record_label || '',
            master_slug: aliasHit.master_slug || MASTER_SLUG,
            match_confidence: aliasHit.match_confidence || 'high',
            match_source: aliasHit.match_source || 'alias',
          });
          continue;
        }
      } catch (aliasErr) {
        console.error('RM alias lookup failed:', aliasErr.message || aliasErr);
      }
    }

    const hit = matchDescriptionToRm(description, catalog);
    if (!hit) {
      result.push({ ...line });
      continue;
    }
    result.push({
      ...line,
      item_category: hit.item_category,
      master_record_id: hit.master_record_id,
      master_record_label: hit.master_record_label,
      master_slug: hit.master_slug,
      match_confidence: hit.match_confidence,
      match_source: hit.match_source,
    });
  }
  return result;
}

function invalidateRmCatalogCache() {
  cache = { loadedAt: 0, items: [] };
}

/**
 * Searchable RM picker rows with material (id/grade) + diameter (size).
 */
async function searchRmCatalog({ search = '', limit = 50 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const items = await loadRmCatalog();
  const term = normalizeText(search);
  const tokens = term ? term.split(' ').filter(Boolean) : [];

  let filtered = items;
  if (tokens.length) {
    filtered = items.filter((item) => {
      const hay = normalizeText(
        [item.rmId, item.size, item.grade, item.characteristics, item.label].join(' ')
      );
      return tokens.every((t) => hay.includes(t));
    });
  }

  return filtered.slice(0, capped).map((item) => {
    const material = [item.grade, item.rmId].filter(Boolean).join(' · ') || item.label;
    const diameter = item.size
      ? /^Ø|dia/i.test(item.size)
        ? item.size
        : `Ø ${item.size}`
      : '';
    return {
      id: item.recordId,
      label: item.label,
      material,
      diameter,
      size: item.size || '',
      grade: item.grade || '',
      rm_id: item.rmId || '',
      characteristics: item.characteristics || '',
      title: material,
      subtitle: [diameter, item.characteristics].filter(Boolean).join(' · '),
    };
  });
}

module.exports = {
  normalizeText,
  matchDescriptionToRm,
  mapInvoiceLinesToRawMaterials,
  loadRmCatalog,
  searchRmCatalog,
  invalidateRmCatalogCache,
};
