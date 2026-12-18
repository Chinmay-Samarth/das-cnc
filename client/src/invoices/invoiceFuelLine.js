/** Petrol/diesel pump products are outside GST (VAT is in the pump rate). */

const FUEL_LINE_RE =
  /\b(?:petrol|diesel|hsd|motor\s*spirit|\bms\b|cng|auto\s*lpg|power\s+(?:petrol|diesel)|xp\s*\d+|speed)\b/i;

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

/** Default fuel lines to untaxed. An explicit taxable:true from the user is kept. */
export function applyFuelUntaxed(lines) {
  return (Array.isArray(lines) ? lines : []).map((line) => {
    if (!line || line.taxable === true || line.taxable === false) return line;
    if (!isFuelInvoiceLine(line)) return line;
    return { ...line, taxable: false };
  });
}
