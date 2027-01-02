import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Download, LayoutList, Receipt, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react';
import AddInvoiceButton from '../components/Invoices/AddInvoiceButton';
import { useInvoiceUploadQueue } from '../invoices/InvoiceUploadQueueContext';
import api from '../api/client';
import { formatDisplayDate, formatDisplayDateTime, toISODateString } from '../utils/dateFormat';
import {
  PageHeader,
  EmptyState,
  AlertBanner,
  SkeletonList,
  SlidingPillBar,
  StatusBadge,
} from '../components/mes';
import { appAlert, appConfirm } from '../components/dialog';
import TableColumnPicker from '../components/shared/TableColumnPicker';
import useTableColumns from '../components/shared/useTableColumns';
import { sortBy } from '../utils/listHelpers';
import {
  INBOX_CHIPS,
  REGISTER_CHIPS,
  WORKSPACE_KEY,
  INBOX_CHIP_KEY,
  REGISTER_CHIP_KEY,
  invoiceDisplayStatus,
  invoiceImportSource,
  isInboxInvoice,
  isConfirmedApInvoice,
  isGirnDue,
  isOutsourcingInvoice,
  isTallyUnsynced,
  matchesInboxChip,
  matchesRegisterChip,
  registerPaymentBadge,
  statusLabel,
  statusTone,
} from '../invoices/invoiceWorkspace';
import DateInput from '../components/mes/DateInput';

const fmt = (val) =>
  isNaN(Number(val)) || val == null
    ? '—'
    : Number(val).toLocaleString('en-IN');

function untaxedLineTotal(invoice) {
  const lines = Array.isArray(invoice?.line_items) ? invoice.line_items : [];
  return (
    Math.round(
      lines.reduce((sum, line) => {
        if (line?.taxable !== false) return sum;
        const total = Number(line?.total);
        return sum + (Number.isFinite(total) ? total : 0);
      }, 0) * 100
    ) / 100
  );
}

function invoiceDisplayTotal(invoice) {
  const base = Number(invoice?.base_amount);
  const tax = Number(invoice?.tax_amount);
  const roundOff = Number(invoice?.round_off) || 0;
  const untaxed = untaxedLineTotal(invoice);
  const stored = Number(invoice?.total_amount);
  if (!Number.isFinite(base) || !Number.isFinite(tax)) {
    return Number.isFinite(stored) ? stored : 0;
  }
  const computed = Math.round((base + untaxed + tax + roundOff) * 100) / 100;
  if (!Number.isFinite(stored) || Math.abs(stored - computed) >= 0.005) return computed;
  return stored;
}

function currentMonthRange() {
  const now = new Date();
  return {
    from: toISODateString(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: toISODateString(now),
  };
}

function readStorage(key, fallback = '') {
  try {
    return sessionStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function SourceLabel({ invoice }) {
  const source = invoiceImportSource(invoice);
  if (source === 'folder') return <span className="invoice-source-chip">Folder</span>;
  if (source === 'upload') return <span className="invoice-source-chip">Upload</span>;
  return <span className="muted">—</span>;
}

function RegisterStatusCell({ invoice }) {
  const badge = registerPaymentBadge(invoice);
  const outsourcing = isOutsourcingInvoice(invoice);
  return (
    <div className="invoice-status-stack">
      <StatusBadge status={badge.tone}>{badge.label}</StatusBadge>
      <div className="invoice-status-tags">
        {isGirnDue(invoice) ? <span className="invoice-soft-tag">GIRN due</span> : null}
        {outsourcing ? (
          <span className="invoice-soft-tag is-muted">
            {invoice?.has_girn ? 'Outsource GIRN' : 'Outsourcing'}
          </span>
        ) : null}
        {isTallyUnsynced(invoice) ? (
          <span className="invoice-soft-tag is-muted">
            Tally {String(invoice.tally_sync_status || 'pending').replace(/_/g, ' ')}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function InboxStatusCell({ invoice }) {
  const status = invoiceDisplayStatus(invoice);
  return <StatusBadge status={statusTone(status)}>{statusLabel(status)}</StatusBadge>;
}

function registerSerialSortKey(serial) {
  const s = String(serial || '').trim().toUpperCase();
  if (!s) return '';
  const match = s.match(/^([A-Z]{1,2})(\d+)$/);
  if (!match) return `9_${s}`;
  let rank = 0;
  for (let i = 0; i < match[1].length; i += 1) {
    rank = rank * 26 + (match[1].charCodeAt(i) - 64);
  }
  return `1_${String(rank).padStart(4, '0')}_${match[2].padStart(6, '0')}`;
}

const INVOICE_COLUMNS = [
  {
    id: 'import_source',
    label: 'Source',
    section: 'Invoice',
    default: true,
    getValue: (row) => invoiceImportSource(row) || '',
    render: (row) => <SourceLabel invoice={row} />,
  },
  {
    id: 'supplier_name',
    label: 'Vendor',
    section: 'Invoice',
    default: true,
    getValue: (row) => row.suppliers?.name || '',
    render: (row) => row.suppliers?.name || '—',
  },
  {
    id: 'invoice_number',
    label: 'Invoice #',
    section: 'Invoice',
    default: true,
    getValue: (row) => row.invoice_number || '',
  },
  {
    id: 'invoice_date',
    label: 'Date',
    section: 'Invoice',
    default: true,
    getValue: (row) => row.invoice_date || row.created_at || '',
    render: (row) => formatDisplayDate(row.invoice_date || row.created_at),
  },
  {
    id: 'uploaded_at',
    label: 'Uploaded',
    section: 'Audit',
    default: true,
    getValue: (row) => row.uploaded_at || row.created_at || '',
    render: (row) => formatDisplayDateTime(row.uploaded_at || row.created_at),
  },
  {
    id: 'uploaded_by_name',
    label: 'Uploaded by',
    section: 'Audit',
    default: true,
    getValue: (row) => row.uploaded_by_name || '',
    render: (row) => row.uploaded_by_name || '—',
  },
  {
    id: 'customer_GSTIN',
    label: 'GSTIN',
    section: 'Invoice',
    getValue: (row) => row.customer_GSTIN || row.suppliers?.GSTIN || '',
  },
  {
    id: 'girn_number',
    label: 'GIRN',
    section: 'Invoice',
    getValue: (row) => row.girn_number || '',
  },
  {
    id: 'register_serial',
    label: 'Register SL',
    section: 'Invoice',
    getValue: (row) => (row.register_serial == null ? '' : String(row.register_serial)),
    getSortValue: (row) => registerSerialSortKey(row.register_serial),
  },
  {
    id: 'IRN',
    label: 'IRN',
    section: 'Invoice',
    getValue: (row) => row.IRN || '',
  },
  {
    id: 'total_amount',
    label: 'Total',
    section: 'Amounts',
    default: true,
    getValue: (row) => invoiceDisplayTotal(row),
    render: (row) => `₹${fmt(invoiceDisplayTotal(row))}`,
  },
  {
    id: 'po_advance_amount',
    label: 'Advance',
    section: 'Amounts',
    default: true,
    getValue: (row) => Number(row.po_advance_amount) || 0,
    render: (row) =>
      Number(row.po_advance_amount) > 0 ? `₹${fmt(row.po_advance_amount)}` : '—',
  },
  {
    id: 'base_amount',
    label: 'Taxable amount',
    section: 'Amounts',
    getValue: (row) => row.base_amount ?? '',
    render: (row) =>
      row.base_amount == null || row.base_amount === '' ? '—' : `₹${fmt(row.base_amount)}`,
  },
  {
    id: 'tax_amount',
    label: 'Tax',
    section: 'Amounts',
    getValue: (row) => row.tax_amount ?? '',
    render: (row) =>
      row.tax_amount == null || row.tax_amount === '' ? '—' : `₹${fmt(row.tax_amount)}`,
  },
  {
    id: 'due_date',
    label: 'Due date',
    section: 'Payment',
    default: true,
    getValue: (row) => row.due_date || '',
    render: (row) => formatDisplayDate(row.due_date),
  },
  {
    id: 'credit_period_days',
    label: 'Credit days',
    section: 'Payment',
    getValue: (row) => (row.credit_period_days == null ? '' : String(row.credit_period_days)),
  },
  {
    id: 'paid_at',
    label: 'Paid on',
    section: 'Payment',
    getValue: (row) => row.paid_at || '',
    render: (row) => formatDisplayDate(row.paid_at),
  },
  {
    id: 'payment_reference',
    label: 'Payment ref',
    section: 'Payment',
    getValue: (row) => row.payment_reference || '',
  },
  {
    id: 'payment_deduction',
    label: 'Deduction',
    section: 'Payment',
    getValue: (row) => row.payment_deduction ?? '',
    render: (row) =>
      row.payment_deduction == null || row.payment_deduction === ''
        ? '—'
        : `₹${fmt(row.payment_deduction)}`,
  },
  {
    id: 'status',
    label: 'Status',
    section: 'Status',
    default: true,
    getValue: (row) => invoiceDisplayStatus(row),
    render: (row) =>
      isConfirmedApInvoice(row) ? (
        <RegisterStatusCell invoice={row} />
      ) : (
        <InboxStatusCell invoice={row} />
      ),
  },
  {
    id: 'tally_sync_status',
    label: 'Tally',
    section: 'Status',
    getValue: (row) => row.tally_sync_status || '',
    render: (row) => {
      const status = String(row.tally_sync_status || '').trim();
      return status ? status.replace(/_/g, ' ') : '—';
    },
  },
];

async function readExportError(err) {
  const data = err.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      return parsed.error || 'Unable to export invoices';
    } catch {
      return 'Unable to export invoices';
    }
  }
  return err.response?.data?.error || err.message || 'Unable to export invoices';
}

export default function InvoicesPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { recentlyAddedIds, recentAddedMap, unmarkInvoiceAdded } = useInvoiceUploadQueue();
  const justAddedId = location.state?.justAddedId ? String(location.state.justAddedId) : '';
  const highlightRowRef = useRef(null);
  const handledJustAddedRef = useRef('');
  const monthRange = useMemo(() => currentMonthRange(), []);
  const [invoices, setInvoices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [workspace, setWorkspace] = useState(() => readStorage(WORKSPACE_KEY, ''));
  const [inboxChip, setInboxChip] = useState(() => readStorage(INBOX_CHIP_KEY, 'all'));
  const [registerChip, setRegisterChip] = useState(() =>
    readStorage(REGISTER_CHIP_KEY, 'all')
  );
  const [sortKey, setSortKey] = useState('invoice_date');
  const [sortAsc, setSortAsc] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFrom, setExportFrom] = useState(monthRange.from);
  const [exportTo, setExportTo] = useState(monthRange.to);
  const [exporting, setExporting] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [rerunningOcr, setRerunningOcr] = useState(false);
  const [ocrRerunActive, setOcrRerunActive] = useState(false);
  const { visibleColumns, columnGroups, toggleColumn, resetColumns } = useTableColumns(
    'das-cnc-purchase-invoice-columns',
    INVOICE_COLUMNS
  );

  useEffect(() => writeStorage(WORKSPACE_KEY, workspace), [workspace]);
  useEffect(() => writeStorage(INBOX_CHIP_KEY, inboxChip === 'all' ? '' : inboxChip), [inboxChip]);
  useEffect(
    () => writeStorage(REGISTER_CHIP_KEY, registerChip === 'all' ? '' : registerChip),
    [registerChip]
  );

  const exportDateError = useMemo(() => {
    if (!exportOpen) return '';
    if (!exportFrom || !exportTo) return 'Select both a from and to date.';
    if (exportFrom > exportTo) return 'From date must be on or before the to date.';
    return '';
  }, [exportOpen, exportFrom, exportTo]);

  const loadInvoices = useCallback(async () => {
    try {
      setLoading(true);
      setError('');
      const { data } = await api.get('/invoices/list');
      setInvoices(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load invoices', err);
      setError(err.response?.data?.error || err.message || 'Unable to load invoices');
      setInvoices([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  const inboxInvoices = useMemo(
    () => invoices.filter((inv) => isInboxInvoice(inv)),
    [invoices]
  );
  const registerInvoices = useMemo(
    () => invoices.filter((inv) => isConfirmedApInvoice(inv)),
    [invoices]
  );

  const inboxCount = inboxInvoices.length;
  const activeWorkspace =
    workspace === 'inbox' || workspace === 'register'
      ? workspace
      : inboxCount > 0
        ? 'inbox'
        : 'register';

  const inboxChipCounts = useMemo(() => {
    const counts = { all: inboxInvoices.length };
    INBOX_CHIPS.forEach((chip) => {
      if (chip.id === 'all') return;
      counts[chip.id] = inboxInvoices.filter((inv) => matchesInboxChip(inv, chip.id)).length;
    });
    return counts;
  }, [inboxInvoices]);

  const registerChipCounts = useMemo(() => {
    const counts = { all: registerInvoices.length };
    REGISTER_CHIPS.forEach((chip) => {
      if (chip.id === 'all') return;
      counts[chip.id] = registerInvoices.filter((inv) =>
        matchesRegisterChip(inv, chip.id)
      ).length;
    });
    return counts;
  }, [registerInvoices]);

  const recentAddedSet = useMemo(
    () => new Set(recentlyAddedIds.map(String)),
    [recentlyAddedIds]
  );

  useEffect(() => {
    if (!justAddedId || !invoices.length) return;
    if (handledJustAddedRef.current === justAddedId) return;
    const target = invoices.find((inv) => String(inv.id) === justAddedId);
    if (!target) return;
    handledJustAddedRef.current = justAddedId;
    if (isInboxInvoice(target)) {
      setWorkspace('inbox');
      setInboxChip('all');
    } else {
      setWorkspace('register');
      setRegisterChip('all');
    }
  }, [justAddedId, invoices]);

  const filteredInvoices = useMemo(() => {
    const query = search.trim().toLowerCase();
    const pool = activeWorkspace === 'inbox' ? inboxInvoices : registerInvoices;
    const chip = activeWorkspace === 'inbox' ? inboxChip : registerChip;
    const matches = pool.filter((invoice) => {
      if (activeWorkspace === 'inbox' && !matchesInboxChip(invoice, chip)) return false;
      if (activeWorkspace === 'register' && !matchesRegisterChip(invoice, chip)) return false;
      if (!query) return true;
      return INVOICE_COLUMNS.some((column) =>
        String(column.getValue(invoice) ?? '')
          .toLowerCase()
          .includes(query)
      );
    });

    const sortColumn = INVOICE_COLUMNS.find((column) => column.id === sortKey);
    const sorted = sortBy(matches, sortKey, sortAsc, (row) =>
      sortColumn
        ? sortColumn.getSortValue
          ? sortColumn.getSortValue(row)
          : sortColumn.getValue(row)
        : row[sortKey] ?? ''
    );

    if (!recentAddedSet.size) return sorted;

    const pinned = [];
    const rest = [];
    sorted.forEach((row) => {
      if (recentAddedSet.has(String(row.id))) pinned.push(row);
      else rest.push(row);
    });
    pinned.sort(
      (a, b) =>
        Number(recentAddedMap[String(b.id)] || 0) - Number(recentAddedMap[String(a.id)] || 0)
    );
    return [...pinned, ...rest];
  }, [
    activeWorkspace,
    inboxInvoices,
    registerInvoices,
    inboxChip,
    registerChip,
    search,
    sortKey,
    sortAsc,
    recentAddedSet,
    recentAddedMap,
  ]);

  useEffect(() => {
    if (!recentAddedSet.size || !highlightRowRef.current) return;
    highlightRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [recentAddedSet, filteredInvoices.length]);

  const unsyncedCount = useMemo(
    () => registerInvoices.filter((invoice) => isTallyUnsynced(invoice)).length,
    [registerInvoices]
  );

  const needsReviewCount = inboxChipCounts.needs_review || 0;
  const extractingCount = useMemo(
    () => invoices.filter((invoice) => invoice.status === 'extracting').length,
    [invoices]
  );

  // While a bulk OCR re-run is going, refresh so rows move from extracting back to the inbox
  useEffect(() => {
    if (!ocrRerunActive) return undefined;
    const timer = setInterval(() => {
      loadInvoices();
    }, 10000);
    return () => clearInterval(timer);
  }, [ocrRerunActive, loadInvoices]);

  useEffect(() => {
    if (ocrRerunActive && !rerunningOcr && extractingCount === 0) setOcrRerunActive(false);
  }, [ocrRerunActive, rerunningOcr, extractingCount]);

  async function handleRerunNeedsReviewOcr() {
    if (rerunningOcr) return;
    const restarting = ocrRerunActive || extractingCount > 0;
    const countLabel = restarting
      ? extractingCount || needsReviewCount
      : needsReviewCount;
    if (!countLabel && !restarting) return;

    const ok = await appConfirm({
      title: restarting ? 'Restart OCR re-run?' : 'Re-run OCR on Needs review?',
      message: restarting
        ? `Restart OCR for the remaining draft invoices (about ${countLabel}). Any hung run is cancelled and processing continues one at a time.`
        : `Send all ${needsReviewCount} invoice${
            needsReviewCount === 1 ? '' : 's'
          } in Needs review back through OCR. Any unsaved edits on those drafts will be replaced by the new scan. They run one at a time and return to Needs review when done.`,
      confirmLabel: restarting ? 'Restart OCR' : 'Re-run OCR',
      cancelLabel: 'Cancel',
    });
    if (!ok) return;

    setRerunningOcr(true);
    try {
      const { data } = await api.post('/invoices/retry-ocr/needs-review', {
        force: restarting,
      });
      const queued = Number(data?.queued) || 0;
      if (queued) setOcrRerunActive(true);
      else setOcrRerunActive(false);
      await loadInvoices();
      await appAlert({
        title: queued ? (restarting ? 'OCR re-run restarted' : 'OCR re-run started') : 'Nothing to re-run',
        message: queued
          ? `${queued} invoice${queued === 1 ? '' : 's'} queued for OCR. Progress shows in the OCR side panel.`
          : 'No invoices with a stored file are waiting in Needs review.',
        tone: queued ? 'success' : 'info',
      });
    } catch (err) {
      await appAlert({
        title: 'Could not re-run OCR',
        message: err.response?.data?.error || err.message || 'Unable to start the OCR re-run',
        tone: 'danger',
      });
    } finally {
      setRerunningOcr(false);
    }
  }

  const handleSort = (key) => {
    if (sortKey === key) setSortAsc((current) => !current);
    else {
      setSortKey(key);
      setSortAsc(true);
    }
  };

  const sortMark = (key) => (sortKey === key ? (sortAsc ? ' ▲' : ' ▼') : '');

  function openInvoice(item) {
    const displayStatus = invoiceDisplayStatus(item);
    if (displayStatus === 'needs_review' || displayStatus === 'error') {
      navigate(`/invoices/bulk-review?focus=${encodeURIComponent(item.id)}`);
      return;
    }
    if (activeWorkspace === 'register' && registerChip === 'girn_due' && isGirnDue(item)) {
      navigate(`/girn/create?invoice_id=${encodeURIComponent(item.id)}&reviewed=1`);
      return;
    }
    navigate(`/invoices/${item.id}`);
  }

  async function handleDeleteNeedsReview(item, event) {
    event.stopPropagation();
    const ok = await appConfirm({
      title: 'Delete invoice draft?',
      message: `Delete ${item.invoice_number || 'this'} needs-review invoice? This cannot be undone.`,
      tone: 'danger',
      confirmLabel: 'Delete',
      cancelLabel: 'Keep',
    });
    if (!ok) return;

    setDeletingId(item.id);
    try {
      await api.post(`/invoices/${item.id}/abandon-review`);
      unmarkInvoiceAdded(item.id);
      setInvoices((current) => current.filter((row) => row.id !== item.id));
    } catch (err) {
      await appAlert({
        title: 'Could not delete',
        message: err.response?.data?.error || 'Unable to delete this invoice draft.',
        tone: 'danger',
      });
    } finally {
      setDeletingId(null);
    }
  }

  function toggleExportPanel() {
    if (exportOpen) {
      setExportOpen(false);
      return;
    }
    setExportFrom(monthRange.from);
    setExportTo(monthRange.to);
    setExportOpen(true);
  }

  async function handleSyncAllTally() {
    if (!unsyncedCount || syncingAll) return;
    const ok = await appConfirm({
      title: 'Sync all to Tally?',
      message: `Post Purchase vouchers for ${unsyncedCount} unsynced invoice${
        unsyncedCount === 1 ? '' : 's'
      }. Already synced invoices are skipped. Continue?`,
      confirmLabel: 'Sync all',
      cancelLabel: 'Cancel',
    });
    if (!ok) return;

    setSyncingAll(true);
    try {
      const { data } = await api.post('/invoices/tally/sync-all');
      const synced = Number(data?.synced) || 0;
      const failed = Number(data?.failed) || 0;
      const skipped = Number(data?.skipped) || 0;
      const total = Number(data?.total) || unsyncedCount;
      const failedRows = Array.isArray(data?.results)
        ? data.results.filter((row) => row.status === 'failed').slice(0, 5)
        : [];
      const failDetail = failedRows.length
        ? `\n\nExamples:\n${failedRows
            .map((row) => `• ${row.invoice_number || row.id}: ${row.error || 'failed'}`)
            .join('\n')}`
        : '';

      await appAlert({
        title: failed ? 'Tally sync finished with errors' : 'Tally sync finished',
        message: `Tried ${total}. Synced ${synced}, skipped ${skipped}, failed ${failed}.${failDetail}`,
        tone: failed ? 'danger' : 'success',
      });
      await loadInvoices();
    } catch (err) {
      await appAlert({
        title: 'Tally sync failed',
        message: err.response?.data?.error || err.message || 'Unable to sync invoices to Tally',
        tone: 'danger',
      });
    } finally {
      setSyncingAll(false);
    }
  }

  async function handleExport() {
    if (exportDateError) {
      await appAlert({
        title: 'Choose a date range',
        message: exportDateError,
        tone: 'danger',
      });
      return;
    }

    try {
      setExporting(true);
      const response = await api.get('/invoices/export', {
        params: { from: exportFrom, to: exportTo },
        responseType: 'blob',
      });

      const blob = new Blob([response.data], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const fileName = `vendor-invoices-${exportFrom}-to-${exportTo}.xlsx`;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(link.href);
    } catch (err) {
      console.error('Failed to export invoices', err);
      await appAlert({
        title: 'Export failed',
        message: await readExportError(err),
        tone: 'danger',
      });
    } finally {
      setExporting(false);
    }
  }

  const chips = activeWorkspace === 'inbox' ? INBOX_CHIPS : REGISTER_CHIPS;
  const activeChip = activeWorkspace === 'inbox' ? inboxChip : registerChip;
  const chipCounts = activeWorkspace === 'inbox' ? inboxChipCounts : registerChipCounts;

  const emptyTitle =
    search.trim() || activeChip !== 'all'
      ? 'No matching invoices'
      : activeWorkspace === 'inbox'
        ? 'Inbox is clear'
        : 'No invoices in register';
  const emptyDescription =
    search.trim() || activeChip !== 'all'
      ? 'Try a different search or filter.'
      : activeWorkspace === 'inbox'
        ? 'Upload vendor invoices or wait for folder import — drafts appear here.'
        : 'Confirmed purchase invoices will show up here.';

  return (
    <main className="mes-shell invoice-list-page invoice-workspace-page">
      <PageHeader
        eyebrow="Accounts payable"
        title="Purchase invoices"
        subtitle={
          activeWorkspace === 'inbox'
            ? `${filteredInvoices.length} in inbox`
            : `${filteredInvoices.length} in register`
        }
        actions={
          <>
            {activeWorkspace === 'register' ? (
              <>
                <button
                  type="button"
                  className="mes-btn mes-btn-secondary"
                  onClick={handleSyncAllTally}
                  disabled={syncingAll || unsyncedCount === 0}
                >
                  <RefreshCw size={15} />
                  {syncingAll
                    ? 'Syncing…'
                    : unsyncedCount > 0
                      ? `Sync all (${unsyncedCount})`
                      : 'Sync all'}
                </button>
                <button
                  type="button"
                  className={`mes-btn ${exportOpen ? 'primary-button' : 'mes-btn-secondary'}`}
                  onClick={toggleExportPanel}
                  aria-expanded={exportOpen}
                >
                  <Download size={15} />
                  Export
                </button>
              </>
            ) : null}
            {needsReviewCount > 0 || ocrRerunActive || extractingCount > 0 ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={handleRerunNeedsReviewOcr}
                disabled={rerunningOcr || (needsReviewCount === 0 && extractingCount === 0 && !ocrRerunActive)}
                title={
                  ocrRerunActive || extractingCount > 0
                    ? 'Restart the stuck or in-progress OCR re-run'
                    : 'Send every Needs review invoice back through OCR'
                }
              >
                <RotateCcw size={15} />
                {rerunningOcr
                  ? 'Starting…'
                  : ocrRerunActive || extractingCount > 0
                    ? `Restart OCR (${extractingCount || needsReviewCount} left)`
                    : `Re-run OCR (${needsReviewCount})`}
              </button>
            ) : null}
            {needsReviewCount > 0 ? (
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => navigate('/invoices/bulk-review')}
              >
                <LayoutList size={15} />
                Review {needsReviewCount}
              </button>
            ) : null}
            <AddInvoiceButton onUploaded={loadInvoices} />
          </>
        }
      />

      <div className="mrd-pill-stack invoice-workspace-pill-stack">
        <SlidingPillBar
          variant="brand"
          className="mrd-tab-bar mrd-tab-bar-primary"
          role="tablist"
          aria-label="Purchase invoice workspace"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeWorkspace === 'inbox'}
            className={`mrd-tab${activeWorkspace === 'inbox' ? ' is-active' : ''}`}
            onClick={() => setWorkspace('inbox')}
          >
            Inbox
            {inboxCount ? <span className="mrd-tab-count">{inboxCount}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeWorkspace === 'register'}
            className={`mrd-tab${activeWorkspace === 'register' ? ' is-active' : ''}`}
            onClick={() => setWorkspace('register')}
          >
            Register
            {registerInvoices.length ? (
              <span className="mrd-tab-count">{registerInvoices.length}</span>
            ) : null}
          </button>
        </SlidingPillBar>

        <SlidingPillBar
          variant="slate"
          className="mrd-tab-bar mrd-tab-bar-secondary"
          role="tablist"
          aria-label="Filter"
        >
          {chips.map((chip) => {
            const count = chipCounts[chip.id] ?? 0;
            const selected = activeChip === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`mrd-tab${selected ? ' is-active' : ''}`}
                onClick={() =>
                  activeWorkspace === 'inbox'
                    ? setInboxChip(chip.id)
                    : setRegisterChip(chip.id)
                }
              >
                {chip.label}
                <span className="mrd-tab-count">{count}</span>
              </button>
            );
          })}
        </SlidingPillBar>
      </div>

      {exportOpen && activeWorkspace === 'register' ? (
        <section className="mes-card mes-export-panel" aria-label="Excel export date range">
          <div className="mes-export-panel-copy">
            <p className="mes-eyebrow">Excel export</p>
            <h2 className="mes-export-panel-title">Invoice date range</h2>
          </div>
          <div className="mes-filters mes-export-panel-fields">
            <label>
              From
              <DateInput
               
                value={exportFrom}
                onChange={(e) => setExportFrom(e.target.value)}
              />
            </label>
            <label>
              To
              <DateInput
               
                value={exportTo}
                onChange={(e) => setExportTo(e.target.value)}
              />
            </label>
            <div className="mes-export-panel-actions">
              <button
                type="button"
                className="mes-btn mes-btn-secondary"
                onClick={() => setExportOpen(false)}
                disabled={exporting}
              >
                <X size={15} />
                Cancel
              </button>
              <button
                type="button"
                className="mes-btn primary-button"
                onClick={handleExport}
                disabled={exporting || Boolean(exportDateError)}
              >
                <Download size={15} />
                {exporting ? 'Exporting…' : 'Download'}
              </button>
            </div>
          </div>
          {exportDateError ? (
            <p className="muted mes-export-panel-hint">{exportDateError}</p>
          ) : (
            <p className="muted mes-export-panel-hint">
              {formatDisplayDate(exportFrom)} – {formatDisplayDate(exportTo)}
            </p>
          )}
        </section>
      ) : null}

      <div className="mes-filters invoice-list-filters">
        <label style={{ flex: 1, minWidth: 220 }}>
          Search
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Vendor, invoice #, GSTIN…"
            aria-label="Search invoices"
          />
        </label>
        <label className="invoice-columns-field">
          <span className="invoice-columns-spacer" aria-hidden="true">
            Columns
          </span>
          <TableColumnPicker
            columnGroups={columnGroups}
            visibleColumns={visibleColumns}
            onToggle={toggleColumn}
            onReset={resetColumns}
          />
        </label>
      </div>

      {error ? <AlertBanner title="Unable to load invoices">{error}</AlertBanner> : null}
      {loading ? <SkeletonList embedded showHeader={false} showFilters={false} /> : null}

      {!loading && !filteredInvoices.length ? (
        <EmptyState icon={Receipt} title={emptyTitle} description={emptyDescription} />
      ) : null}

      {!loading && filteredInvoices.length ? (
        <section className="invoice-workspace-table-card">
          <div className="app-table-wrap">
            <table className="app-table">
              <thead>
                <tr>
                  <th className="col-sno">#</th>
                  {visibleColumns.map((column) => (
                    <th
                      key={column.id}
                      onClick={() => handleSort(column.id)}
                      style={{ cursor: 'pointer' }}
                    >
                      {column.label}
                      <span className="sort-indicator">{sortMark(column.id)}</span>
                    </th>
                  ))}
                  {activeWorkspace === 'inbox' ? <th style={{ width: 88 }}>Actions</th> : null}
                </tr>
              </thead>
              <tbody>
                {(() => {
                  let assignedFirstHighlightRef = false;
                  return filteredInvoices.map((item, index) => {
                    const displayStatus = invoiceDisplayStatus(item);
                    const canDeleteDraft =
                      displayStatus === 'needs_review' || displayStatus === 'error';
                    const isNewlyAdded = recentAddedSet.has(String(item.id));
                    const attachRef = isNewlyAdded && !assignedFirstHighlightRef;
                    if (attachRef) assignedFirstHighlightRef = true;
                    return (
                      <tr
                        key={item.id}
                        ref={attachRef ? highlightRowRef : undefined}
                        className={isNewlyAdded ? 'is-punch-highlight' : undefined}
                        role="button"
                        tabIndex={0}
                        onClick={() => openInvoice(item)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            openInvoice(item);
                          }
                        }}
                        style={{ cursor: 'pointer' }}
                      >
                        <td className="col-sno">{index + 1}</td>
                        {visibleColumns.map((column) => (
                          <td key={column.id}>
                            {column.render
                              ? column.render(item)
                              : column.getValue(item) || '—'}
                          </td>
                        ))}
                        {activeWorkspace === 'inbox' ? (
                          <td onClick={(event) => event.stopPropagation()}>
                            {canDeleteDraft ? (
                              <button
                                type="button"
                                className="mes-btn mes-btn-secondary"
                                style={{ padding: '4px 8px' }}
                                title="Delete draft"
                                disabled={deletingId === item.id}
                                onClick={(event) => handleDeleteNeedsReview(item, event)}
                              >
                                <Trash2 size={14} />
                                {deletingId === item.id ? '…' : 'Delete'}
                              </button>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                        ) : null}
                      </tr>
                    );
                  });
                })()}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </main>
  );
}
