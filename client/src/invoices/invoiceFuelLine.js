/** Petrol/diesel pump products are outside GST (VAT is in the pump rate). */

const FUEL_LINE_RE =
  /\b(?:petrol|diesel|hsd|motor\s*spirit|\bms\b|cng|auto\s*lpg|power\s+(?:petrol|diesel)|xp\s*\d+|speed|xtend|turbo\s*jet)\b/i;

export function isFuelLineDescription(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/(?:fuel\s*cost|fuel\s*adjustment|surcharge)/i.test(t)) return false;
  if (/^fuel$/i.test(t)) return true;
  return FUEL_LINE_RE.test(t);
}

export function isFuelInvoiceLine(line) {
  return isFuelLineDescription(
    line?.scanned_description || line?.description || line?.item_description || ''
  );
}

export function isFuelDocument(ocrOrLines, documentType) {
  const dt = String(
    documentType || ocrOrLines?.document_type || ocrOrLines?.documentType || ''
  ).toLowerCase();
  if (dt === 'thermal_fuel') return true;
  const lines = Array.isArray(ocrOrLines)
    ? ocrOrLines
    : Array.isArray(ocrOrLines?.line_items)
      ? ocrOrLines.line_items
      : Array.isArray(ocrOrLines?.lines)
        ? ocrOrLines.lines
        : [];
  const active = lines.filter((line) => {
    const text = String(
      line?.scanned_description || line?.description || line?.item_description || ''
    ).trim();
    return Boolean(text || line?.quantity || line?.unit_price || line?.total);
  });
  return active.length > 0 && active.every(isFuelInvoiceLine);
}

/** Pump petrol/diesel is outside GST — always untaxed on load. */
export function applyFuelUntaxed(lines, documentType) {
  const fuelDoc = isFuelDocument(lines, documentType);
  return (Array.isArray(lines) ? lines : []).map((line) => {
    if (!line) return line;
    if (fuelDoc || isFuelInvoiceLine(line)) {
      return { ...line, taxable: false };
    }
    return line;
  });
}
