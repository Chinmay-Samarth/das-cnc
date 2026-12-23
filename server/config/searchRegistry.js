/**
 * Global search sources. Anything listed here shows up in the header search bar;
 * to make a new kind of record searchable, add one entry.
 *
 *   type        unique key (also used for result ids)
 *   label       group heading in the dropdown
 *   table       Supabase table or view
 *   select      columns to load (may embed relations, e.g. 'suppliers(name)')
 *   search      own columns matched with ILIKE (no embedded columns)
 *   order       { column, ascending }
 *   filter      optional (query) => query for extra conditions
 *   title / subtitle / path   build the result from a row
 */

const join = (...parts) => parts.filter((p) => p != null && p !== '').join(' · ');

function formatMasterSlug(slug) {
  return String(slug || '')
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

const humanize = (value) => (value ? String(value).replace(/_/g, ' ').toLowerCase() : '');

module.exports = [
  {
    type: 'work_center',
    label: 'Work Center',
    table: 'work_centers',
    select: 'id, code, name, is_active',
    search: ['code', 'name'],
    order: { column: 'code', ascending: true },
    title: (r) => join(r.code, r.name),
    subtitle: (r) => (r.is_active === false ? 'Inactive' : 'Work center'),
    path: (r) => `/work-centers/${r.id}`,
  },
  {
    type: 'employee',
    label: 'Employee',
    table: 'employees',
    select: 'id, full_name, employee_code, job_description',
    search: ['full_name', 'employee_code', 'job_description'],
    filter: (q) => q.eq('is_active', true),
    order: { column: 'full_name', ascending: true },
    title: (r) => r.full_name,
    subtitle: (r) => join(r.employee_code, r.job_description),
    path: (r) => `/employees/${r.id}`,
  },
  {
    type: 'supplier',
    label: 'Supplier',
    table: 'suppliers',
    select: 'id, name, GSTIN, contact_person',
    search: ['name', 'GSTIN', 'contact_person'],
    order: { column: 'name', ascending: true },
    title: (r) => r.name,
    subtitle: (r) => join(r.GSTIN, r.contact_person),
    path: (r) => `/suppliers/${r.id}`,
  },
  {
    type: 'customer',
    label: 'Customer',
    table: 'customers',
    select: 'id, name, gstin, contact_person',
    search: ['name', 'gstin', 'contact_person'],
    order: { column: 'name', ascending: true },
    title: (r) => r.name,
    subtitle: (r) => join(r.gstin, r.contact_person),
    path: (r) => `/customers/${r.id}`,
  },
  {
    type: 'blanket_po',
    label: 'Blanket PO',
    table: 'blanket_pos',
    select: 'id, blanket_number, status, customers(name)',
    search: ['blanket_number'],
    order: { column: 'created_at', ascending: false },
    title: (r) => r.blanket_number || 'Blanket PO',
    subtitle: (r) => join(r.customers?.name, humanize(r.status)),
    path: (r) => `/blanket-pos/${r.id}`,
  },
  {
    type: 'delivery_schedule',
    label: 'Delivery Schedule',
    table: 'delivery_schedules',
    select: 'id, schedule_number, due_date, status, blanket_po_lines(blanket_po_id)',
    search: ['schedule_number'],
    order: { column: 'due_date', ascending: false },
    title: (r) => r.schedule_number || 'Delivery schedule',
    subtitle: (r) => join(r.due_date, humanize(r.status)),
    path: (r) =>
      r.blanket_po_lines?.blanket_po_id
        ? `/blanket-pos/${r.blanket_po_lines.blanket_po_id}`
        : '/delivery-schedules',
  },
  {
    type: 'purchase_order',
    label: 'Purchase Order',
    table: 'purchase_orders',
    select: 'id, po_number, status, suppliers(name)',
    search: ['po_number'],
    order: { column: 'created_at', ascending: false },
    title: (r) => r.po_number || 'Purchase order',
    subtitle: (r) => join(r.suppliers?.name, humanize(r.status)),
    path: (r) => `/purchase-orders/${r.id}`,
  },
  {
    type: 'invoice',
    label: 'Purchase Invoice',
    table: 'invoices',
    select: 'id, invoice_number, invoice_date, suppliers(name)',
    search: ['invoice_number'],
    order: { column: 'created_at', ascending: false },
    title: (r) => r.invoice_number || 'Invoice',
    subtitle: (r) => join(r.suppliers?.name, r.invoice_date),
    path: (r) => `/invoices/${r.id}`,
  },
  {
    type: 'sales_invoice',
    label: 'Sales Invoice',
    table: 'sales_invoices',
    select: 'id, invoice_number, status, quantity',
    search: ['invoice_number'],
    order: { column: 'created_at', ascending: false },
    title: (r) => r.invoice_number || 'Sales invoice (draft)',
    subtitle: (r) => join(humanize(r.status), r.quantity != null ? `Qty ${r.quantity}` : null),
    path: (r) => `/sales-invoices/${r.id}`,
  },
  {
    type: 'girn',
    label: 'GIRN',
    table: 'girns',
    select: 'id, girn_number, po_reference, status, suppliers(name)',
    search: ['girn_number', 'po_reference'],
    order: { column: 'received_date', ascending: false },
    title: (r) => r.girn_number,
    subtitle: (r) => join(r.suppliers?.name, r.po_reference, humanize(r.status)),
    path: (r) => `/girn/${r.id}`,
  },
  {
    type: 'production_card',
    label: 'Production Card',
    table: 'production_cards',
    select: 'id, card_number, work_date, status',
    search: ['card_number'],
    order: { column: 'work_date', ascending: false },
    title: (r) => r.card_number || 'Production card',
    subtitle: (r) => join(r.work_date, humanize(r.status)),
    path: (r) => `/production/cards/${r.id}`,
  },
  {
    type: 'production_lot',
    label: 'Lot',
    table: 'production_lots',
    select: 'id, lot_number, status, quantity, production_card_id',
    search: ['lot_number'],
    order: { column: 'created_at', ascending: false },
    title: (r) => r.lot_number || 'Lot',
    subtitle: (r) => join(humanize(r.status), r.quantity != null ? `Qty ${r.quantity}` : null),
    path: (r) => (r.production_card_id ? `/production/cards/${r.production_card_id}` : '/production'),
  },
  {
    type: 'master',
    label: 'Master',
    table: 'v_master_lookup',
    select: 'record_id, label, master_slug',
    search: ['label'],
    // Legacy masters (suppliers, customers) already have their own sources above.
    filter: (q) => q.eq('source_type', 'dynamic'),
    order: { column: 'label', ascending: true },
    id: (r) => r.record_id,
    groupLabel: (r) => formatMasterSlug(r.master_slug),
    title: (r) => r.label,
    subtitle: (r) => formatMasterSlug(r.master_slug),
    path: (r) => `/masters/${r.master_slug}/records/${r.record_id}`,
  },
];
