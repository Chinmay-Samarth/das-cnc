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

export const GST_TAX_KINDS = ['CGST', 'SGST', 'IGST', 'UTGST'];

export function isGstTaxKind(kind) {
  return GST_TAX_KINDS.includes(String(kind || '').trim().toUpperCase());
}

/** GST kinds are upper-cased; printed names (e.g. "Electricity Tax") are kept as-is. */
export function normalizeTaxKind(kind, fallback = 'CGST') {
  const raw = String(kind || '').trim();
  if (!raw) return fallback;
  return isGstTaxKind(raw) ? raw.toUpperCase() : raw;
}

/** Thermal slips and electricity bills carry tax only when it is printed — never required. */
export function isTaxOptionalDocument(documentType) {
  const dt = String(documentType || '').toLowerCase();
  return dt.startsWith('thermal') || dt === 'electricity_bill';
}

/** Electricity bills have no CGST/SGST/IGST; tax rows keep the bill's own row name as kind. */
export function keepsNamedTaxKinds(documentType) {
  return String(documentType || '').toLowerCase() === 'electricity_bill';
}

const BESCOM_GSTIN = '29AACCB1412G1Z5';
const BESCOM_NAME_RE = /bescom|bangalore\s*electricity\s*supply/i;

export function isBescomSupplier(supplier) {
  const gstin = String(supplier?.GSTIN || supplier?.gstin || '')
    .replace(/\s+/g, '')
    .toUpperCase();
  if (gstin === BESCOM_GSTIN) return true;
  return BESCOM_NAME_RE.test(String(supplier?.name || ''));
}

/** OCR document type; a BESCOM bill is always an electricity bill even when OCR did not tag it. */
export function invoiceDocumentType(invoice, suggestedSupplier) {
  const dt = String(
    invoice?.document_type || invoice?.raw_ocr_response?.document_type || ''
  ).toLowerCase();
  if (dt === 'electricity_bill') return dt;
  if (
    isBescomSupplier(invoice?.suppliers) ||
    isBescomSupplier(invoice?.raw_ocr_response?.supplier) ||
    isBescomSupplier(suggestedSupplier)
  ) {
    return 'electricity_bill';
  }
  return dt;
}

export function hasPrintedTax(taxes) {
  return (Array.isArray(taxes) ? taxes : []).some((tax) => Math.abs(Number(tax?.amount) || 0) > 0.005);
}

/** Pump petrol/diesel is outside GST — untaxed on load unless the slip printed tax. */
export function applyFuelUntaxed(lines, documentType, taxes) {
  if (hasPrintedTax(taxes) && isFuelDocument(lines, documentType)) return lines;
  const fuelDoc = isFuelDocument(lines, documentType);
  return (Array.isArray(lines) ? lines : []).map((line) => {
    if (!line) return line;
    if (fuelDoc || isFuelInvoiceLine(line)) {
      return { ...line, taxable: false };
    }
    return line;
  });
}
