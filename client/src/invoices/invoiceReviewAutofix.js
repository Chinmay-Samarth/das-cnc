import {
  inferUntaxedLines,
  sumTaxedLineTotal,
  sumUntaxedLineTotal,
} from './invoiceReviewIssues';
import {
  applyFuelUntaxed,
  hasPrintedTax,
  isFuelDocument,
  isGstTaxKind,
  isTaxOptionalDocument,
} from './invoiceFuelLine';

const TAX_KINDS = new Set(['CGST', 'SGST', 'IGST', 'UTGST']);
const COMMON_RATES = [0.1, 0.25, 1, 1.5, 2.5, 3, 5, 6, 7.5, 9, 12, 14, 18, 28];
const FULL_GST_RATES = [5, 12, 18, 28];

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function norm(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? money(n) : null;
}

function kindOf(tax) {
  return String(tax?.kind || '').toUpperCase();
}

function isSgstFamily(kind) {
  return kind === 'SGST' || kind === 'UTGST';
}

function lineText(line) {
  return String(line?.scanned_description || line?.description || line?.item_description || '').trim();
}

function isActiveLine(line) {
  const qty = line?.quantity === '' || line?.quantity == null ? null : Number(line.quantity);
  const rate = line?.unit_price === '' || line?.unit_price == null ? null : Number(line.unit_price);
  return Boolean(lineText(line) || line?.master_record_id || qty != null || rate != null);
}

function taxSum(taxes) {
  return money((Array.isArray(taxes) ? taxes : []).reduce((sum, tax) => sum + (Number(tax?.amount) || 0), 0));
}

/** Grand total = base + untaxed + tax + signed round_off (minus adds a negative). */
function expectedTotal(base, taxes, roundOff, untaxed) {
  const round = Number(roundOff);
  return money(
    money(base) +
      money(untaxed) +
      taxSum(taxes) +
      (Number.isFinite(round) ? round : 0)
  );
}

function scannedTotal(header) {
  const total = Number(header?.total_amount);
  return Number.isFinite(total) ? money(total) : null;
}

function gapToScanned(base, taxes, header, untaxed) {
  const scanned = scannedTotal(header);
  if (scanned == null) return 0;
  return Math.abs(scanned - expectedTotal(base, taxes, header?.round_off, untaxed));
}

function nearRate(rate, choices) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return false;
  return choices.some((choice) => Math.abs(choice - n) < 0.05);
}

function signatureOf(lines, taxes, header) {
  return JSON.stringify({
    lines: (lines || []).map((line) => [
      lineText(line),
      line?.taxable === false ? 0 : 1,
      norm(line?.total),
      norm(line?.quantity),
      norm(line?.unit_price),
    ]),
    taxes: (taxes || []).map((tax) => [kindOf(tax), norm(tax?.rate), norm(tax?.base), norm(tax?.amount)]),
    base: norm(header?.base_amount),
    round: norm(header?.round_off),
    total: norm(header?.total_amount),
    due: header?.due_date || '',
  });
}

function taxableBase(lines, header) {
  const taxed = sumTaxedLineTotal(lines);
  const untaxed = sumUntaxedLineTotal(lines);
  if (taxed > 0.05 || untaxed > 0.05) return money(taxed);
  const headerBase = Number(header?.base_amount);
  return Number.isFinite(headerBase) ? money(headerBase) : 0;
}

function fillEmptyLineTotals(lines) {
  return (Array.isArray(lines) ? lines : []).map((line) => {
    const qty = Number(line?.quantity);
    const rate = Number(line?.unit_price);
    const total = Number(line?.total);
    if (!Number.isFinite(qty) || !Number.isFinite(rate) || qty === 0 || rate === 0) return line;
    if (Number.isFinite(total) && Math.abs(total) > 0.005) return line;
    return { ...line, total: money(qty * rate) };
  });
}

function taxKindFromText(text) {
  const match = String(text || '')
    .trim()
    .toUpperCase()
    .match(/^(CGST|SGST|IGST|UTGST)(?:\s*@?\s*\d+(?:\.\d+)?\s*%?)?$/);
  return match ? match[1] : '';
}

/** Drop item rows that are really a second copy of a tax line already in the tax table. */
function removeTaxLabelLines(lines, taxes) {
  const kinds = new Set((taxes || []).map(kindOf).filter((kind) => TAX_KINDS.has(kind)));
  const list = Array.isArray(lines) ? lines : [];
  const active = list.filter(isActiveLine);
  const taxish = active.filter((line) => {
    if (line?.master_record_id) return false;
    const kind = taxKindFromText(lineText(line));
    return Boolean(kind && kinds.has(kind));
  });
  if (!taxish.length || taxish.length >= active.length) return list;
  const drop = new Set(taxish);
  return list.filter((line) => !drop.has(line));
}

function isRoundOffText(text) {
  return /^(round\s*off|roundoff|r\/?off|rounding(?:\s*adjustment)?|(?:add\/?less\s*)?adjustments?)$/i.test(
    String(text || '').trim()
  );
}

function removeRoundOffLines(lines, header) {
  const list = Array.isArray(lines) ? lines : [];
  const roundLines = list.filter((line) => isActiveLine(line) && isRoundOffText(lineText(line)));
  if (!roundLines.length || roundLines.length === list.filter(isActiveLine).length) {
    return { lines: list, header };
  }
  // Keep the printed sign (OCR minus / credit → negative round off).
  const delta = money(roundLines.reduce((sum, line) => sum + (Number(line.total) || 0), 0));
  if (Math.abs(delta) > 1) return { lines: list, header };
  const nextLines = list.filter((line) => !roundLines.includes(line));
  const current = Number(header?.round_off);
  const currentRound = Number.isFinite(current) ? current : 0;
  if (Math.abs(currentRound) < 0.001 && Math.abs(delta) > 0.005) {
    return { lines: nextLines, header: { ...header, round_off: delta } };
  }
  return { lines: nextLines, header };
}

function inferRates(taxes) {
  return taxes.map((tax) => {
    if (!isGstTaxKind(tax?.kind)) return tax;
    const rate = Number(tax?.rate);
    if (Number.isFinite(rate) && rate > 0) return tax;
    const base = Number(tax?.base);
    const amount = Number(tax?.amount);
    if (!(base > 0) || !(Math.abs(amount) > 0)) return tax;
    const raw = Math.abs(amount / base) * 100;
    let nearest = COMMON_RATES[0];
    for (const choice of COMMON_RATES) {
      if (Math.abs(choice - raw) < Math.abs(nearest - raw)) nearest = choice;
    }
    if (Math.abs(nearest - raw) <= 0.25) return { ...tax, rate: nearest };
    return { ...tax, rate: money(raw) };
  });
}

/** Named bill taxes (e.g. "Electricity Tax") are a printed amount, not base × rate. */
function withBase(tax, base) {
  if (!isGstTaxKind(tax?.kind)) return tax;
  const rate = Number(tax?.rate);
  const next = { ...tax, base: money(base) };
  if (!(Number(base) > 0) || !Number.isFinite(rate) || rate <= 0) return next;
  next.amount = money(Number(base) * (rate / 100));
  return next;
}

function alignTaxes(taxes, base, header, untaxed) {
  const baseNum = Number(base);
  const canUseBase = Number.isFinite(baseNum) && baseNum > 0;
  const asIs = taxes.map((tax) =>
    canUseBase && isGstTaxKind(tax?.kind) ? { ...tax, base: money(baseNum) } : { ...tax }
  );
  if (!canUseBase) return asIs;
  const recalced = taxes.map((tax) => withBase(tax, baseNum));
  const scanned = scannedTotal(header);
  if (scanned == null) {
    return taxes.map((tax) => {
      if (!isGstTaxKind(tax?.kind)) return tax;
      const amount = Number(tax?.amount);
      if (!Number.isFinite(amount) || Math.abs(amount) < 0.005) return withBase(tax, baseNum);
      return { ...tax, base: money(baseNum) };
    });
  }
  const asIsGap = Math.abs(scanned - expectedTotal(baseNum, asIs, header?.round_off, untaxed));
  const recalcGap = Math.abs(scanned - expectedTotal(baseNum, recalced, header?.round_off, untaxed));
  if (recalcGap < asIsGap - 0.02) return recalced;
  return asIs;
}

function scoreRows(rows, base, header, untaxed) {
  const withBaseOnly = rows.map((tax) => ({ ...tax, base: money(base) }));
  return {
    gap: gapToScanned(base, alignTaxes(rows, base, header, untaxed), header, untaxed),
    rawGap: gapToScanned(base, withBaseOnly, header, untaxed),
  };
}

function betterScore(next, current) {
  if (next.gap < current.gap - 0.02) return true;
  if (Math.abs(next.gap - current.gap) <= 0.02 && next.rawGap < current.rawGap - 0.02) return true;
  return false;
}

function rowQuality(rows) {
  return rows.reduce((sum, row) => {
    const rate = Number(row?.rate);
    const amount = Number(row?.amount);
    return sum + (Number.isFinite(rate) && rate > 0 ? 2 : 0) + (Number.isFinite(amount) && Math.abs(amount) > 0.005 ? 1 : 0);
  }, 0);
}

/** Keep one row of each tax kind. The kept row is the one that lands closest to the scanned grand total. */
function dedupeKinds(taxes, base, header, untaxed) {
  const groups = [];
  const extras = [];
  const indexByTax = new Map();
  taxes.forEach((tax, index) => {
    indexByTax.set(tax, index);
    const kind = kindOf(tax);
    if (!TAX_KINDS.has(kind)) {
      extras.push(tax);
      return;
    }
    let group = groups.find((item) => item.kind === kind);
    if (!group) {
      group = { kind, rows: [] };
      groups.push(group);
    }
    group.rows.push(tax);
  });
  if (!groups.some((group) => group.rows.length > 1)) return taxes;

  let combos = [[]];
  for (const group of groups) {
    const next = [];
    for (const combo of combos) {
      for (const row of group.rows) {
        next.push([...combo, row]);
        if (next.length > 80) break;
      }
      if (next.length > 80) break;
    }
    combos = next.length > 80 ? [groups.map((group) => group.rows[0])] : next;
    if (combos.length === 1 && combos[0].length === groups.length && next.length > 80) break;
  }

  let best = null;
  for (const combo of combos) {
    const rows = [...combo, ...extras];
    const score = scoreRows(rows, base, header, untaxed);
    const quality = rowQuality(rows);
    const indexSum = combo.reduce((sum, row) => sum + (indexByTax.get(row) || 0), 0);
    if (
      !best ||
      betterScore(score, best.score) ||
      (!betterScore(best.score, score) &&
        Math.abs(score.gap - best.score.gap) <= 0.02 &&
        Math.abs(score.rawGap - best.score.rawGap) <= 0.02 &&
        (quality > best.quality || (quality === best.quality && indexSum < best.indexSum)))
    ) {
      best = { rows, score, quality, indexSum };
    }
  }
  return best ? best.rows : taxes;
}

function isPaired(taxes) {
  const hasCgst = taxes.some((tax) => kindOf(tax) === 'CGST');
  const hasSgst = taxes.some((tax) => isSgstFamily(kindOf(tax)));
  const hasIgst = taxes.some((tax) => kindOf(tax) === 'IGST');
  return (hasIgst && !hasCgst && !hasSgst) || (hasCgst && hasSgst && !hasIgst);
}

function resolveIgstMix(taxes, base, header, untaxed) {
  const igst = taxes.filter((tax) => kindOf(tax) === 'IGST');
  const intra = taxes.filter((tax) => kindOf(tax) === 'CGST' || isSgstFamily(kindOf(tax)));
  if (!igst.length || !intra.length) return taxes;
  const other = taxes.filter((tax) => {
    const kind = kindOf(tax);
    return kind !== 'IGST' && kind !== 'CGST' && !isSgstFamily(kind);
  });
  const candidates = [
    [...intra, ...other],
    [...igst, ...other],
  ];
  let best = candidates[0];
  let bestScore = scoreRows(best, base, header, untaxed);
  const altScore = scoreRows(candidates[1], base, header, untaxed);
  if (betterScore(altScore, bestScore)) return candidates[1];
  if (
    Math.abs(altScore.gap - bestScore.gap) <= 0.02 &&
    Math.abs(altScore.rawGap - bestScore.rawGap) <= 0.02 &&
    isPaired(candidates[1]) &&
    !isPaired(best)
  ) {
    return candidates[1];
  }
  return best;
}

function stateCodeFromGstin(gstin) {
  const g = String(gstin || '')
    .trim()
    .toUpperCase();
  if (g.length >= 2 && /^\d{2}/.test(g)) return g.slice(0, 2);
  return null;
}

function normalizeStateCode(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d{1,2}$/.test(raw)) return raw.padStart(2, '0');
  // e.g. "Karnataka" / "KA" — leave null; GSTIN drives location.
  return null;
}

/**
 * When tax rows are missing, invent CGST+SGST (same state) or IGST (other state)
 * from supplier GSTIN / state vs company state (default Karnataka 29).
 */
function synthesizeTaxLegs(base, header, untaxed, taxContext = {}) {
  const baseAmount = money(base);
  if (!(baseAmount > 0)) return [];
  if (taxContext.fuelDocument || taxContext.outsideGst) return [];

  const scanned = scannedTotal(header);
  const roundPart = Number(header?.round_off);
  const signedRound = Number.isFinite(roundPart) ? roundPart : 0;
  let taxAmount = null;
  let fullRate = 18;

  if (scanned != null) {
    // scanned = base + untaxed + tax + signed round_off
    const implied = money(scanned - baseAmount - money(untaxed) - signedRound);
    if (implied > 0.05) {
      taxAmount = implied;
      const rawRate = (implied / baseAmount) * 100;
      const matched = FULL_GST_RATES.find((rate) => Math.abs(rate - rawRate) < 0.35);
      if (matched) fullRate = matched;
      else if (rawRate > 0.5 && rawRate < 40) fullRate = money(rawRate);
      else {
        taxAmount = money(baseAmount * 0.18);
        fullRate = 18;
      }
    }
  }

  const headerTax = Number(header?.tax_amount);
  if ((taxAmount == null || taxAmount <= 0.05) && Number.isFinite(headerTax) && headerTax > 0.05) {
    taxAmount = money(headerTax);
    const rawRate = (taxAmount / baseAmount) * 100;
    const matched = FULL_GST_RATES.find((rate) => Math.abs(rate - rawRate) < 0.35);
    fullRate = matched || (rawRate > 0.5 && rawRate < 40 ? money(rawRate) : 18);
  }

  if (taxAmount == null || taxAmount <= 0.05) {
    // Bill already ties out without GST (fuel pump / tax-inclusive).
    if (scanned != null && money(scanned - baseAmount - money(untaxed) + roundPart) <= 0.05) {
      return [];
    }
    // Still invent default GST when lines have a taxable base but no tax rows.
    fullRate = 18;
    taxAmount = money(baseAmount * (fullRate / 100));
  }

  const company =
    normalizeStateCode(taxContext.companyStateCode) ||
    stateCodeFromGstin(taxContext.companyGstin) ||
    '29';
  const supplier =
    stateCodeFromGstin(taxContext.supplierGstin) ||
    normalizeStateCode(taxContext.supplierStateCode);
  const isIntra = !supplier || supplier === company;

  if (isIntra) {
    const halfRate = money(Number(fullRate) / 2);
    const halfAmount = money(taxAmount / 2);
    return [
      { kind: 'CGST', rate: halfRate, base: baseAmount, amount: halfAmount },
      { kind: 'SGST', rate: halfRate, base: baseAmount, amount: money(taxAmount - halfAmount) },
    ];
  }

  return [
    {
      kind: 'IGST',
      rate: money(fullRate),
      base: baseAmount,
      amount: money(taxAmount),
    },
  ];
}

/** CGST and SGST are both required when the invoice is not IGST. */
function repairTaxPair(taxes, base, header, untaxed, taxContext = {}) {
  const hasCgst = taxes.some((tax) => kindOf(tax) === 'CGST');
  const hasSgst = taxes.some((tax) => isSgstFamily(kindOf(tax)));
  const hasIgst = taxes.some((tax) => kindOf(tax) === 'IGST');
  if (hasIgst || (hasCgst && hasSgst)) return taxes;
  if (!hasCgst && !hasSgst) {
    const created = synthesizeTaxLegs(base, header, untaxed, taxContext);
    return created.length ? created : taxes;
  }

  const source = taxes.find((tax) => (hasCgst ? kindOf(tax) === 'CGST' : isSgstFamily(kindOf(tax))));
  if (!source) return taxes;

  const missing = hasCgst ? 'SGST' : 'CGST';
  const added = [...taxes, { ...source, kind: missing }];
  const rate = Number(source.rate);
  const candidates = [added];
  if (nearRate(rate, FULL_GST_RATES)) {
    const halfRate = money(rate / 2);
    const amount = Number(source.amount);
    const halfAmount = Number.isFinite(amount) ? money(amount / 2) : '';
    const rest = taxes.filter((tax) => tax !== source);
    candidates.push([
      ...rest,
      { ...source, kind: 'CGST', rate: halfRate, amount: halfAmount },
      { ...source, kind: 'SGST', rate: halfRate, amount: halfAmount },
    ]);
  }

  let best = candidates[0];
  let bestScore = scoreRows(best, base, header, untaxed);
  for (const candidate of candidates.slice(1)) {
    const score = scoreRows(candidate, base, header, untaxed);
    if (betterScore(score, bestScore)) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function balanceSplitPair(taxes, base) {
  const cgst = taxes.find((tax) => kindOf(tax) === 'CGST');
  const sgst = taxes.find((tax) => isSgstFamily(kindOf(tax)));
  if (!cgst || !sgst) return taxes;
  const cRate = Number(cgst.rate);
  const sRate = Number(sgst.rate);
  if (!Number.isFinite(cRate) || !Number.isFinite(sRate) || Math.abs(cRate - sRate) > 0.05) return taxes;
  const cAmt = Number(cgst.amount);
  const sAmt = Number(sgst.amount);
  if (!Number.isFinite(cAmt) || !Number.isFinite(sAmt) || Math.abs(cAmt - sAmt) <= 0.05) return taxes;
  const expected = money(Number(base) * (cRate / 100));
  if (money(expected * 2) !== money(cAmt + sAmt)) return taxes;
  return taxes.map((tax) => (tax === cgst || tax === sgst ? { ...tax, amount: expected } : tax));
}

function chooseTaxStructure(taxes, base, header, untaxed, { editing, taxContext }) {
  let rows = Array.isArray(taxes) ? taxes : [];
  if (!editing && taxContext?.taxOptional) {
    // Thermal slips / electricity bills: keep only the tax the bill printed, never invent GST.
    if (!hasPrintedTax(rows)) return [];
    rows = dedupeKinds(inferRates(rows), base, header, untaxed);
    return resolveIgstMix(rows, base, header, untaxed);
  }
  if (!editing && (money(base) <= 0.05 || taxContext?.fuelDocument || taxContext?.outsideGst)) {
    // Fuel / all-untaxed slips: do not invent or keep GST rows.
    return [];
  }
  if (!editing) rows = inferRates(rows);
  rows = dedupeKinds(rows, base, header, untaxed);
  if (editing) return rows;
  rows = resolveIgstMix(rows, base, header, untaxed);
  rows = repairTaxPair(rows, base, header, untaxed, taxContext);
  return rows;
}

/** Collapse near-duplicate item rows (same master / same normalized name / same rate). */
function normalizeDiaText(text) {
  return String(text || '')
    .replace(/[Øø⌀∅φΦ]/g, 'dia ')
    .replace(/\b(?:dia|diameter)\.?\b/gi, 'dia ')
    .replace(
      /(?<![A-Za-z0-9.])[O0oQ]\s*(\d+\.\d{1,3})\s*(?=(?:SC\s*)?REAMER|DRILL|END\s*MILL|CUTTER|TAP\b|DIE\b|HSS|CARBIDE|INSERT|MM\b)/gi,
      'dia $1 '
    )
    .replace(/\bSCREAMER\b/gi, 'SC REAMER')
    .replace(/(\d)(SC\s*REAMER)/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLineKey(text) {
  return normalizeDiaText(text)
    .toLowerCase()
    .replace(/[×x]/gi, ' x ')
    .replace(/[^a-z0-9.\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sizeTokenFromKey(key) {
  const dia = String(key || '').match(/\bdia\s+(\d+(?:\.\d+)?)/);
  if (dia) return dia[1];
  const ream = String(key || '').match(/(\d+\.\d{1,3})\s+(?:sc\s*)?ream/);
  return ream ? ream[1] : '';
}

function lineUnitPrice(line) {
  const n = Number(line?.unit_price);
  return Number.isFinite(n) ? money(n) : null;
}

function linesAreEquivalent(a, b) {
  if (!a || !b) return false;
  const aMaster = a.master_record_id ? String(a.master_record_id) : '';
  const bMaster = b.master_record_id ? String(b.master_record_id) : '';
  // Same master still needs matching size when both descriptions carry one
  // (dia 3.91 vs dia 4.91 must never collapse).
  const aKey = normalizeLineKey(lineText(a));
  const bKey = normalizeLineKey(lineText(b));
  const aSize = sizeTokenFromKey(aKey);
  const bSize = sizeTokenFromKey(bKey);
  if (aSize && bSize && aSize !== bSize) return false;

  if (aMaster && bMaster && aMaster === bMaster) return true;

  if (!aKey || !bKey) return false;
  if (aKey === bKey) return true;

  // Different qty AND amount ⇒ distinct invoice rows (do not sum into one).
  const qtyA = Number(a.quantity);
  const qtyB = Number(b.quantity);
  const totA = Number(a.total);
  const totB = Number(b.total);
  if (
    Number.isFinite(qtyA) &&
    Number.isFinite(qtyB) &&
    Math.abs(qtyA - qtyB) > 0.01 &&
    Number.isFinite(totA) &&
    Number.isFinite(totB) &&
    Math.abs(totA - totB) > 0.05
  ) {
    return false;
  }

  // STRICT: do not merge on substring names — that collapsed dia 3.91 / 4.91
  // and description wraps into one row. Exact key (or same master+size) only.
  return false;
}

function mergeLinePair(keep, drop) {
  const qtyA = Number(keep.quantity);
  const qtyB = Number(drop.quantity);
  const totalA = Number(keep.total);
  const totalB = Number(drop.total);
  const rateA = lineUnitPrice(keep);
  const rateB = lineUnitPrice(drop);
  const textA = lineText(keep);
  const textB = lineText(drop);
  const next = { ...keep };

  if (textB.length > textA.length) {
    next.scanned_description = normalizeDiaText(
      drop.scanned_description || drop.description || textB
    );
    next.description = next.scanned_description;
  }
  if (!next.master_record_id && drop.master_record_id) {
    next.master_record_id = drop.master_record_id;
    next.master_record_label = drop.master_record_label || '';
    next.master_slug = drop.master_slug || next.master_slug;
    next.item_category = drop.item_category || next.item_category;
  }
  // Do not sum qty/total — that created fake combined rows (2 reamers → qty 2040).
  // Keep the side that already has economics; fill blanks from the other.
  if (!Number.isFinite(qtyA) && Number.isFinite(qtyB)) {
    next.quantity = qtyB;
  }
  if (!Number.isFinite(totalA) && Number.isFinite(totalB)) {
    next.total = totalB;
  }
  if (rateA == null && rateB != null) next.unit_price = rateB;
  const discA = Number(keep.discount);
  const discB = Number(drop.discount);
  if ((!Number.isFinite(discA) || discA === 0) && Number.isFinite(discB) && discB !== 0) {
    next.discount = discB;
  }
  // Prefer taxed when either side is taxed.
  next.taxable = !(keep.taxable === false && drop.taxable === false);
  return next;
}

function dedupeEquivalentLines(lines) {
  const list = Array.isArray(lines) ? [...lines] : [];
  if (list.length < 2) return list;

  const activeIdx = [];
  list.forEach((line, idx) => {
    if (isActiveLine(line)) activeIdx.push(idx);
  });
  if (activeIdx.length < 2) return list;

  const drop = new Set();
  for (let i = 0; i < activeIdx.length; i += 1) {
    const ai = activeIdx[i];
    if (drop.has(ai)) continue;
    for (let j = i + 1; j < activeIdx.length; j += 1) {
      const bi = activeIdx[j];
      if (drop.has(bi)) continue;
      if (!linesAreEquivalent(list[ai], list[bi])) continue;
      list[ai] = mergeLinePair(list[ai], list[bi]);
      drop.add(bi);
    }
  }
  if (!drop.size) return list;
  return list.filter((_, idx) => !drop.has(idx));
}

function applyRoundOff(header, base, taxes, untaxed) {
  const scanned = scannedTotal(header);
  if (scanned == null) return header;
  // Prefer residual from grand total: round_off = grand − (base + untaxed + tax).
  const residual = money(scanned - money(base) - money(untaxed) - taxSum(taxes));
  if (Math.abs(residual) > 1.05) return header;

  const current = Number(header?.round_off);
  const currentRound = Number.isFinite(current) ? current : 0;
  // Keep OCR sign when it already matches the residual; otherwise set from grand total.
  if (Math.abs(currentRound) >= 0.001 && Math.abs(currentRound - residual) <= 0.02) {
    return header;
  }
  if (Math.abs(residual) < 0.005) {
    if (Math.abs(currentRound) < 0.005) return header;
    return { ...header, round_off: 0 };
  }
  return { ...header, round_off: residual };
}

/**
 * Fix invoice review errors that can be checked against the scanned grand total.
 * Duplicate tax kinds are removed. Round off is signed (OCR minus → negative).
 * If grand total still does not tally, set it to base + untaxed + tax + round_off.
 */
export function repairInvoiceDraft({
  lines,
  taxes,
  header,
  mode = 'load',
  taxContext = {},
} = {}) {
  const editing = mode === 'edit';
  const sourceLines = Array.isArray(lines) ? lines : [];
  const sourceTaxes = Array.isArray(taxes) ? taxes : [];
  const sourceHeader = header || {};

  let nextHeader = { ...sourceHeader };
  let nextLines = editing ? sourceLines : fillEmptyLineTotals(sourceLines);
  const printedTax = hasPrintedTax(sourceTaxes);
  if (!editing) {
    nextLines = applyFuelUntaxed(nextLines, taxContext.documentType, sourceTaxes);
  }
  const fuelDocument = isFuelDocument(nextLines, taxContext.documentType);
  if (fuelDocument && !printedTax) {
    taxContext = { ...taxContext, fuelDocument: true, outsideGst: true };
  }
  if (isTaxOptionalDocument(taxContext.documentType) || fuelDocument) {
    taxContext = { ...taxContext, taxOptional: true };
  }
  if (!editing) {
    nextLines = removeTaxLabelLines(nextLines, sourceTaxes);
    const roundOffCleaned = removeRoundOffLines(nextLines, nextHeader);
    nextLines = roundOffCleaned.lines;
    nextHeader = roundOffCleaned.header;
    nextLines = dedupeEquivalentLines(nextLines);
    const inferred = inferUntaxedLines(nextLines, sourceTaxes);
    if (inferred.inferred) nextLines = inferred.lines;
  }

  let base = taxableBase(nextLines, nextHeader);
  let untaxed = sumUntaxedLineTotal(nextLines);
  let structured = chooseTaxStructure(sourceTaxes, base, nextHeader, untaxed, {
    editing,
    taxContext,
  });

  if (!editing) {
    const inferred = inferUntaxedLines(nextLines, structured);
    if (inferred.inferred) {
      nextLines = inferred.lines;
      base = taxableBase(nextLines, nextHeader);
      untaxed = sumUntaxedLineTotal(nextLines);
    }
  }

  let nextTaxes = alignTaxes(structured, base, nextHeader, untaxed);
  if (!editing) nextTaxes = balanceSplitPair(nextTaxes, base);

  const hasLineAmounts = sumTaxedLineTotal(nextLines) > 0.05 || untaxed > 0.05;
  if (hasLineAmounts && Math.abs(money(nextHeader.base_amount) - money(base)) > 0.001) {
    nextHeader = { ...nextHeader, base_amount: money(base) };
  }
  if (!editing) nextHeader = applyRoundOff(nextHeader, base, nextTaxes, untaxed);

  // Last resort: when parts are known, force grand = base+untaxed+tax+signed round_off
  const taxTotal = taxSum(nextTaxes);
  const expectedGrand = money(
    money(base) + money(untaxed) + taxTotal + money(nextHeader.round_off)
  );
  const hasParts = money(base) > 0.005 || money(untaxed) > 0.005 || taxTotal > 0.005;
  if (
    hasParts &&
    Number.isFinite(expectedGrand) &&
    Math.abs(money(nextHeader.total_amount) - expectedGrand) > 0.005
  ) {
    nextHeader = { ...nextHeader, total_amount: expectedGrand };
  }

  const signature = signatureOf(nextLines, nextTaxes, nextHeader);
  const changed = signature !== signatureOf(sourceLines, sourceTaxes, sourceHeader);
  if (!changed) {
    return { lines: sourceLines, taxes: sourceTaxes, header: sourceHeader, changed: false, signature };
  }
  return { lines: nextLines, taxes: nextTaxes, header: nextHeader, changed: true, signature };
}
