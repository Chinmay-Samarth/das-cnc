const { getDb } = require('../lib/db');
const {
  GIRN_CATEGORIES,
  CLASSIFY_SLUGS,
  categoryFromMasterSlug,
  getCategoryConfig,
} = require('../config/girnCategoryConfig');

const { lookupSupplierItemAlias } = require('./invoiceAliasEngine');

const supabase = getDb();

function inferItemCode(description = '') {
  const trimmed = String(description || '').trim();
  const codeMatch = trimmed.match(/\b[A-Z]{0,3}[-_]?\d{2,}[A-Z0-9-]*\b/i);
  if (codeMatch) return codeMatch[0];
  const numMatch = trimmed.match(/\b\d{3,}\b/);
  return numMatch ? numMatch[0] : trimmed.slice(0, 40);
}

function scoreMatch(row, searchTerms) {
  const label = String(row.label || '').toLowerCase();
  let score = 0;

  for (const term of searchTerms) {
    const t = String(term || '').trim().toLowerCase();
    if (!t) continue;
    if (label === t) score += 100;
    else if (label.includes(t)) score += 50;
    else if (t.includes(label) && label.length > 2) score += 30;
  }

  const category = categoryFromMasterSlug(row.master_slug);
  if (category) {
    score += 10 - (getCategoryConfig(category).classifyPriority || 10);
  }

  return score;
}

async function searchMasterLookup(searchTerms) {
  const terms = searchTerms.filter((t) => String(t || '').trim());
  if (!terms.length) return [];

  const results = [];

  for (const slug of CLASSIFY_SLUGS) {
    for (const term of terms) {
      const pattern = `%${String(term).trim()}%`;
      const { data, error } = await supabase
        .from('v_master_lookup')
        .select('record_id, label, master_slug')
        .eq('master_slug', slug)
        .ilike('label', pattern)
        .limit(10);

      if (error) throw error;
      results.push(...(data || []));
    }
  }

  return results;
}

async function classifyLineItem(lineItem = {}, options = {}) {
  const supplierId = options.supplierId || null;
  const description = lineItem.description || lineItem.rm_code || lineItem.item_description || '';

  if (supplierId) {
    const aliasHit = await lookupSupplierItemAlias(supplierId, description);
    if (aliasHit) return aliasHit;
  }

  // Grade + size (or RM id) on the line → map to raw material.
  try {
    const { loadRmCatalog, matchDescriptionToRm } = require('./rmLineMapper');
    const catalog = await loadRmCatalog();
    const rmHit = matchDescriptionToRm(description, catalog);
    if (rmHit?.master_record_id) {
      const cfg = getCategoryConfig('raw_material');
      return {
        item_category: 'raw_material',
        master_record_id: rmHit.master_record_id,
        master_record_label: rmHit.master_record_label || '',
        master_slug: rmHit.master_slug || 'raw-material',
        item_code: lineItem.item_code || inferItemCode(description),
        item_description: description,
        quantity_type: cfg.quantityType,
        match_confidence: 'high',
        match_source: rmHit.match_source || 'rm_grade_size',
      };
    }
  } catch (rmErr) {
    console.error('RM grade/size classify failed:', rmErr.message || rmErr);
  }

  const itemCode = lineItem.item_code || inferItemCode(description);
  const searchTerms = [itemCode, description].filter(Boolean);

  const matches = await searchMasterLookup(searchTerms);

  let best = null;
  let bestScore = 0;

  for (const row of matches) {
    const score = scoreMatch(row, searchTerms);
    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }

  if (best) {
    const itemCategory = categoryFromMasterSlug(best.master_slug) || 'other';
    const cfg = getCategoryConfig(itemCategory);

    return {
      item_category: itemCategory,
      master_record_id: best.record_id,
      master_record_label: best.label,
      master_slug: best.master_slug || cfg.masterSlug,
      item_code: itemCode,
      item_description: description,
      quantity_type: cfg.quantityType,
      match_confidence: bestScore >= 100 ? 'high' : bestScore >= 50 ? 'medium' : 'low',
      match_source: 'lookup',
    };
  }

  return {
    item_category: 'other',
    master_record_id: null,
    master_record_label: '',
    item_code: itemCode,
    item_description: description,
    quantity_type: getCategoryConfig('other').quantityType,
    match_confidence: 'none',
  };
}

async function classifyLineItems(lineItems = [], options = {}) {
  const classified = [];
  for (const item of lineItems) {
    classified.push(await classifyLineItem(item, options));
  }
  return classified;
}

module.exports = {
  inferItemCode,
  classifyLineItem,
  classifyLineItems,
};
