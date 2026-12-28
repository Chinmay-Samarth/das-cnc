/**
 * Build confirm-review payload from GET /invoices/:id/review response.
 * Used by the bulk review window for a fast confirm without the full editor.
 */
import { isGstTaxKind, normalizeTaxKind } from './invoiceFuelLine';

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function normalizeTaxes(taxItems = [], baseAmount) {
  return (Array.isArray(taxItems) ? taxItems : [])
    .map((t) => {
      const kind = normalizeTaxKind(t?.kind, 'GST');
      let rate = Number(t?.rate);
      if (Number.isFinite(rate) && rate > 0 && rate <= 1) rate *= 100;
      // Printed bill taxes (e.g. BESCOM "Tax") carry only an amount, never the invoice base.
      const base =
        t?.base === '' || t?.base == null
          ? baseAmount == null || baseAmount === '' || !isGstTaxKind(kind)
            ? null
            : Number(baseAmount)
          : Number(t.base);
      let amount =
        t?.amount === '' || t?.amount == null ? null : Number(t.amount);
      if (
        (amount == null || !Number.isFinite(amount)) &&
        Number.isFinite(base) &&
        Number.isFinite(rate) &&
        rate > 0
      ) {
        amount = round2(base * (rate / 100));
      }
      return {
        kind,
        rate: Number.isFinite(rate) ? rate : null,
        base: Number.isFinite(base) ? base : null,
        amount: Number.isFinite(amount) ? amount : null,
      };
    })
    .filter((t) => t.kind && (t.amount != null || t.rate != null));
}

function normalizeLines(lines = []) {
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => {
      const text = String(
        line.scanned_description || line.description || line.item_description || ''
      ).trim();
      const qty =
        line.quantity === '' || line.quantity == null ? null : Number(line.quantity);
      const rate =
        line.unit_price === '' || line.unit_price == null
          ? null
          : Number(line.unit_price);
      return Boolean(text || line.master_record_id || qty != null || rate != null);
    })
    .map((line) => ({
      ...line,
      scanned_description:
        line.scanned_description || line.description || line.item_description || '',
      // Keep high-confidence RM maps from OCR/alias; server remaps if missing.
      taxable: line.taxable !== false,
    }));
}

/**
 * @param {object} reviewData — response from GET /invoices/:id/review
 * @param {{
 *   supplier_id?: string,
 *   invoice_number?: string,
 *   total_amount?: number|string,
 *   create_supplier?: boolean,
 *   suggested_supplier?: object,
 * }} [overrides]
 */
export function buildConfirmPayloadFromReview(reviewData, overrides = {}) {
  const invoice = reviewData?.invoice || {};
  const suggested =
    overrides.suggested_supplier || reviewData?.suggested_supplier || null;
  const lines = normalizeLines(reviewData?.lines || invoice.line_items || []);
  const baseAmount =
    invoice.base_amount === '' || invoice.base_amount == null
      ? null
      : Number(invoice.base_amount);
  const taxItems = normalizeTaxes(invoice.tax_items, baseAmount);
  const taxAmount = round2(
    taxItems.reduce((sum, t) => sum + (Number(t.amount) || 0), 0)
  );
  const rawRound =
    invoice.round_off === '' || invoice.round_off == null
      ? 0
      : Number(invoice.round_off);
  const roundOff = Number.isFinite(rawRound) ? rawRound : 0;

  const overrideTotal =
    overrides.total_amount === '' || overrides.total_amount == null
      ? null
      : Number(overrides.total_amount);

  return {
    supplier_id: overrides.supplier_id || invoice.supplier_id || null,
    create_supplier: Boolean(overrides.create_supplier),
    suggested_supplier: suggested,
    invoice_number: String(
      overrides.invoice_number ?? invoice.invoice_number ?? ''
    ).trim(),
    invoice_date: invoice.invoice_date || null,
    due_date: invoice.due_date || null,
    total_amount:
      overrideTotal != null && Number.isFinite(overrideTotal)
        ? overrideTotal
        : invoice.total_amount ?? null,
    base_amount: invoice.base_amount,
    round_off: Number.isFinite(roundOff) ? roundOff : 0,
    tax_amount: taxAmount || invoice.tax_amount || 0,
    tax_items: taxItems,
    lines,
  };
}

export function formatMoneyInr(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
