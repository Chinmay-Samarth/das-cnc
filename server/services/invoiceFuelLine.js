/** Petrol/diesel pump products are outside GST (VAT is in the pump rate). */

const FUEL_LINE_RE =
  /\b(?:petrol|diesel|hsd|motor\s*spirit|\bms\b|cng|auto\s*lpg|power\s+(?:petrol|diesel)|xp\s*\d+|speed)\b/i;

function isFuelLineDescription(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/(?:fuel\s*cost|fuel\s*adjustment|surcharge)/i.test(t)) return false;
  if (/^fuel$/i.test(t)) return true;
  return FUEL_LINE_RE.test(t);
}

function isFuelInvoiceLine(line) {
  return isFuelLineDescription(
    line?.scanned_description || line?.description || line?.item_description || ''
  );
}

function isFuelDocument(ocrResult) {
  const dt = String(ocrResult?.document_type || '').toLowerCase();
  if (dt === 'thermal_fuel') return true;
  const lines = Array.isArray(ocrResult?.line_items) ? ocrResult.line_items : [];
  return lines.length > 0 && lines.every((line) => isFuelLineDescription(line?.description));
}

const GST_TAX_KINDS = ['CGST', 'SGST', 'IGST', 'UTGST'];

function isGstTaxKind(kind) {
  return GST_TAX_KINDS.includes(String(kind || '').trim().toUpperCase());
}

/** GST kinds are upper-cased; printed names (e.g. "Electricity Tax") are kept as-is. */
function normalizeTaxKind(kind, fallback = 'GST') {
  const raw = String(kind || '').trim().slice(0, 60);
  if (!raw) return fallback;
  return isGstTaxKind(raw) ? raw.toUpperCase() : raw;
}

/** Thermal slips and electricity bills carry tax only when it is printed — never required. */
function isTaxOptionalDocument(documentType) {
  const dt = String(documentType || '').toLowerCase();
  return dt.startsWith('thermal') || dt === 'electricity_bill';
}

/** Electricity bills have no CGST/SGST/IGST; tax rows keep the bill's own row name as kind. */
function keepsNamedTaxKinds(documentType) {
  return String(documentType || '').toLowerCase() === 'electricity_bill';
}

function hasPrintedTax(taxes) {
  return (Array.isArray(taxes) ? taxes : []).some((tax) => Math.abs(Number(tax?.amount) || 0) > 0.005);
}

function applyFuelUntaxed(lines) {
  const fuelDoc = isFuelDocument({ line_items: lines });
  return (Array.isArray(lines) ? lines : []).map((line) => {
    if (!line) return line;
    if (fuelDoc || isFuelInvoiceLine(line)) {
      return { ...line, taxable: false };
    }
    return line;
  });
}

module.exports = {
  isFuelLineDescription,
  isFuelInvoiceLine,
  isFuelDocument,
  applyFuelUntaxed,
  GST_TAX_KINDS,
  isGstTaxKind,
  normalizeTaxKind,
  isTaxOptionalDocument,
  keepsNamedTaxKinds,
  hasPrintedTax,
};
