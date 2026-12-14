/**
 * Compact (case/space-insensitive) matching for Tally ledger names.
 */
const { isTallyEnabled, tallyCompany, exportTallyXml } = require('./tallyClient');
const { compactNameKey, resolveCompactName, pickCanonicalName } = require('../utils/compactName');
const { getDb } = require('../lib/db');

const supabase = getDb();

const CACHE_TTL_MS = 60_000;
const partyCache = {
  creditors: { at: 0, names: null },
  debtors: { at: 0, names: null },
};

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseLedgerNames(xmlBody) {
  const body = String(xmlBody || '');
  const names = new Set();
  const nameTagRe = /<NAME[^>]*>([^<]+)<\/NAME>/gi;
  let match;
  while ((match = nameTagRe.exec(body))) {
    const name = String(match[1] || '').trim();
    if (name && !/^ERP /i.test(name)) names.add(name);
  }
  const ledgerNameRe = /<LEDGER[^>]*NAME="([^"]+)"/gi;
  while ((match = ledgerNameRe.exec(body))) {
    const name = String(match[1] || '').trim();
    if (name) names.add(name);
  }
  return [...names];
}

function buildPartyLedgerCollectionXml(parentName) {
  const company = tallyCompany();
  const id = `ERP Party Ledgers ${parentName}`;
  return `<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>${escapeXml(id)}</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        ${company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : ''}
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="${escapeXml(id)}" ISMODIFY="No">
            <TYPE>Ledger</TYPE>
            <CHILDOF>${escapeXml(parentName)}</CHILDOF>
            <BELONGSTO>Yes</BELONGSTO>
            <FETCH>Name, Parent</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
}

async function fetchPartyLedgersFromTally(side = 'creditor', { force = false } = {}) {
  if (!isTallyEnabled()) return [];
  const key = side === 'debtor' ? 'debtors' : 'creditors';
  const parent = side === 'debtor' ? 'Sundry Debtors' : 'Sundry Creditors';
  const now = Date.now();
  if (!force && partyCache[key].names && now - partyCache[key].at < CACHE_TTL_MS) {
    return partyCache[key].names;
  }

  try {
    const xml = buildPartyLedgerCollectionXml(parent);
    const result = await exportTallyXml(xml);
    const names = parseLedgerNames(result.body).sort((a, b) => a.localeCompare(b));
    partyCache[key] = { at: Date.now(), names };
    return names;
  } catch (err) {
    if (err.responseBody) {
      const names = parseLedgerNames(err.responseBody).sort((a, b) => a.localeCompare(b));
      if (names.length) {
        partyCache[key] = { at: Date.now(), names };
        return names;
      }
    }
    console.warn('[tally-ledger] party ledger fetch failed:', err.message || err);
    return partyCache[key].names || [];
  }
}

/**
 * Map a desired party ledger name to the exact spelling in Tally when compact-equal.
 */
async function resolvePartyLedgerAgainstTally(desiredName, { side = 'creditor' } = {}) {
  const want = String(desiredName || '').trim();
  if (!want) return null;
  if (!isTallyEnabled()) return want;
  const known = await fetchPartyLedgersFromTally(side);
  if (!known.length) return want;
  return resolveCompactName(want, known);
}

/**
 * Normalize a ledger_name against existing DB values (suppliers + customers).
 * Reuses the canonical spelling already stored so new rows don't create near-dupes.
 */
async function normalizeLedgerNameAgainstDb(desiredName, { excludeSupplierId, excludeCustomerId } = {}) {
  const want = String(desiredName || '').trim();
  if (!want) return null;
  const key = compactNameKey(want);
  if (!key) return want;

  const names = [];
  try {
    let supplierQuery = supabase.from('suppliers').select('id, ledger_name').not('ledger_name', 'is', null);
    const { data: suppliers } = await supplierQuery;
    for (const row of suppliers || []) {
      if (excludeSupplierId && String(row.id) === String(excludeSupplierId)) continue;
      if (row.ledger_name) names.push(row.ledger_name);
    }
  } catch (_) {
    /* ignore */
  }
  try {
    let customerQuery = supabase.from('customers').select('id, ledger_name').not('ledger_name', 'is', null);
    const { data: customers } = await customerQuery;
    for (const row of customers || []) {
      if (excludeCustomerId && String(row.id) === String(excludeCustomerId)) continue;
      if (row.ledger_name) names.push(row.ledger_name);
    }
  } catch (_) {
    /* ignore */
  }

  return resolveCompactName(want, names);
}

/**
 * Collapse near-duplicate ledger_name values on suppliers and customers to one spelling.
 */
async function mergeDuplicateLedgerNames({ dryRun = false } = {}) {
  const summary = { suppliers: [], customers: [] };

  async function mergeTable(table) {
    const { data, error } = await supabase.from(table).select('id, ledger_name');
    if (error) throw error;
    const groups = new Map();
    for (const row of data || []) {
      const name = String(row.ledger_name || '').trim();
      if (!name) continue;
      const key = compactNameKey(name);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const changes = [];
    for (const [, rows] of groups.entries()) {
      const names = rows.map((r) => r.ledger_name);
      const canonical = pickCanonicalName(names);
      if (!canonical) continue;
      const toUpdate = rows.filter(
        (r) => String(r.ledger_name || '').trim() !== canonical
      );
      if (!toUpdate.length) continue;
      changes.push({
        keep: canonical,
        from: [...new Set(toUpdate.map((r) => r.ledger_name))],
        ids: toUpdate.map((r) => r.id),
      });
      if (dryRun) continue;
      for (const row of toUpdate) {
        const { error: updErr } = await supabase
          .from(table)
          .update({ ledger_name: canonical })
          .eq('id', row.id);
        if (updErr) throw updErr;
      }
    }
    return changes;
  }

  summary.suppliers = await mergeTable('suppliers');
  try {
    summary.customers = await mergeTable('customers');
  } catch (err) {
    if (!/does not exist|PGRST|Could not find/i.test(String(err.message || ''))) throw err;
  }

  return {
    dryRun,
    supplierGroups: summary.suppliers.length,
    customerGroups: summary.customers.length,
    suppliers: summary.suppliers,
    customers: summary.customers,
  };
}

module.exports = {
  compactNameKey,
  resolveCompactName,
  resolvePartyLedgerAgainstTally,
  fetchPartyLedgersFromTally,
  normalizeLedgerNameAgainstDb,
  mergeDuplicateLedgerNames,
  parseLedgerNames,
};
