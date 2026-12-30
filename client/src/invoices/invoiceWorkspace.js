/** Shared purchase-invoice Inbox / Register classification. */

export function todayYmdIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export function invoiceDisplayStatus(invoice) {
  const raw = invoice?.status || 'pending';
  if (raw === 'cancelled' || invoice?.review_status === 'superseded') return 'cancelled';
  if (raw === 'needs_review' || invoice?.review_status === 'needs_review') return 'needs_review';
  if (raw === 'paid') return 'paid';
  if (raw === 'extracting' || raw === 'saving' || raw === 'error') return raw;
  const due = invoice?.due_date ? String(invoice.due_date).slice(0, 10) : '';
  if (due && due < todayYmdIst()) return 'overdue';
  return 'due';
}

export function isInboxInvoice(invoice) {
  const status = invoiceDisplayStatus(invoice);
  return (
    status === 'needs_review' ||
    status === 'extracting' ||
    status === 'saving' ||
    status === 'error'
  );
}

export function isConfirmedApInvoice(invoice) {
  const status = invoiceDisplayStatus(invoice);
  return status === 'due' || status === 'overdue' || status === 'paid';
}

export const STOCKABLE_EXPENSE_TYPES = new Set([
  'raw_material',
  'spares_and_tools',
  'consumable',
]);

export function supplierExpenseType(invoice) {
  return String(invoice?.suppliers?.tally_expense_ledger_type || '').trim() || null;
}

export function isOutsourcingInvoice(invoice) {
  return supplierExpenseType(invoice) === 'labour_service';
}

export function isLabourOnlyInvoice(invoice) {
  return supplierExpenseType(invoice) === 'labour';
}

export function isGirnDue(invoice) {
  if (!isConfirmedApInvoice(invoice) || invoice?.has_girn) return false;
  const expType = supplierExpenseType(invoice);
  return Boolean(expType && STOCKABLE_EXPENSE_TYPES.has(expType));
}

export function canRegisterStandardGirn(invoice) {
  if (!isConfirmedApInvoice(invoice) || invoice?.has_girn) return false;
  const expType = supplierExpenseType(invoice);
  if (!expType) return true; // untyped supplier: allow manual registration with hint
  return STOCKABLE_EXPENSE_TYPES.has(expType);
}

export function isTallyUnsynced(invoice) {
  if (!isConfirmedApInvoice(invoice)) return false;
  return invoice?.tally_sync_status !== 'synced';
}

export function invoiceImportSource(invoice) {
  const raw = String(invoice?.import_source || '').trim().toLowerCase();
  if (raw === 'folder') return 'folder';
  if (raw === 'upload' || raw === 'ocr' || raw === 'web') return 'upload';
  // Browser uploads historically had null import_source — treat non-folder drafts as upload.
  if (isInboxInvoice(invoice) && raw !== 'folder') return 'upload';
  return raw || null;
}

export function statusTone(status) {
  if (status === 'needs_review') return 'running';
  if (status === 'cancelled') return 'pending';
  if (status === 'paid') return 'completed';
  if (status === 'overdue' || status === 'error') return 'overdue';
  if (status === 'extracting' || status === 'saving') return 'running';
  if (status === 'due' || status === 'pending') return 'pending';
  return status || 'pending';
}

export function statusLabel(status) {
  if (status === 'needs_review') return 'Needs review';
  if (status === 'cancelled') return 'Cancelled';
  if (status === 'due') return 'Due';
  if (status === 'paid') return 'Paid';
  if (status === 'overdue') return 'Overdue';
  if (status === 'girn_due') return 'GIRN due';
  if (status === 'tally_unsynced') return 'Not Tally synced';
  if (status === 'extracting' || status === 'saving' || status === 'processing') {
    return 'Processing';
  }
  if (status === 'error') return 'Error';
  return String(status || 'Due').replace(/_/g, ' ');
}

/** Register list: payment status primary (do not overwrite with GIRN/Tally). */
export function registerPaymentBadge(invoice) {
  const displayStatus = invoiceDisplayStatus(invoice);
  return {
    status: displayStatus,
    tone: statusTone(displayStatus),
    label: statusLabel(displayStatus),
  };
}

export function matchesInboxChip(invoice, chip) {
  if (!chip || chip === 'all') return true;
  const status = invoiceDisplayStatus(invoice);
  const source = invoiceImportSource(invoice);
  if (chip === 'processing') return status === 'extracting' || status === 'saving';
  if (chip === 'needs_review') return status === 'needs_review';
  if (chip === 'errors') return status === 'error';
  if (chip === 'folder') return source === 'folder';
  if (chip === 'upload') return source === 'upload';
  return true;
}

export function matchesRegisterChip(invoice, chip) {
  if (!chip || chip === 'all') return true;
  if (chip === 'girn_due') return isGirnDue(invoice);
  if (chip === 'tally_unsynced') return isTallyUnsynced(invoice);
  return invoiceDisplayStatus(invoice) === chip;
}

export const INBOX_CHIPS = [
  { id: 'all', label: 'All' },
  { id: 'processing', label: 'Processing' },
  { id: 'needs_review', label: 'Needs review' },
  { id: 'errors', label: 'Errors' },
  { id: 'folder', label: 'Folder' },
  { id: 'upload', label: 'Upload' },
];

export const REGISTER_CHIPS = [
  { id: 'all', label: 'All' },
  { id: 'due', label: 'Due' },
  { id: 'overdue', label: 'Overdue' },
  { id: 'paid', label: 'Paid' },
  { id: 'girn_due', label: 'GIRN due' },
  { id: 'tally_unsynced', label: 'Not Tally synced' },
];

export const WORKSPACE_KEY = 'das-cnc-purchase-invoice-workspace';
export const INBOX_CHIP_KEY = 'das-cnc-purchase-invoice-inbox-chip';
export const REGISTER_CHIP_KEY = 'das-cnc-purchase-invoice-register-chip';
