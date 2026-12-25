/**
 * Expense bills (electricity, fuel slips, restaurant bills) post to Tally as Journal vouchers:
 * Dr supplier's expense ledger (full bill, tax included — no input credit on these),
 * Cr supplier's own ledger with a New Ref bill so the later Payment voucher settles it.
 */

const { tallyCompany, toTallyDate } = require('./tallyClient');

const VOUCHER_TYPES = ['purchase', 'journal'];

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function invoiceDocumentType(invoice) {
  return String(
    invoice?.document_type || invoice?.raw_ocr_response?.document_type || ''
  ).toLowerCase();
}

/** Thermal slips (fuel, restaurant, utility) and electricity bills are journal expenses. */
function isJournalDocumentType(documentType) {
  const dt = String(documentType || '').toLowerCase();
  return dt.startsWith('thermal') || dt === 'electricity_bill';
}

function isValidVoucherType(value) {
  return VOUCHER_TYPES.includes(String(value || '').trim());
}

/** 'journal' | 'purchase'. An explicit supplier setting wins over the document type. */
function resolveTallyVoucherKind(invoice, supplier) {
  const fromSupplier = String(supplier?.tally_voucher_type || '').trim();
  if (isValidVoucherType(fromSupplier)) return fromSupplier;
  return isJournalDocumentType(invoiceDocumentType(invoice)) ? 'journal' : 'purchase';
}

function journalLedgerName(supplier) {
  return String(supplier?.tally_journal_ledger || '').trim() || null;
}

/** "<supplier category> No <register serial>", e.g. "Raw Material No Z75". */
function invoiceNarration(invoice, supplier, kind) {
  const { expenseTypeLabel, isValidExpenseType } = require('../config/tallyLedgers');
  const type = [supplier?.tally_expense_ledger_type, invoice?.tally_expense_ledger_type]
    .map((v) => String(v || '').trim())
    .find(isValidExpenseType);
  const category =
    (type && expenseTypeLabel(type)) ||
    (kind === 'journal' ? journalLedgerName(supplier) : null) ||
    'Purchase';
  const serial =
    String(invoice?.register_serial || '').trim() || String(invoice?.invoice_number || '').trim();
  return serial ? `${category} No ${serial}` : category;
}

function ledgerEntryXml({ ledgerName, isDeemedPositive, amount, billAllocation }) {
  const amt = round2(amount);
  const signed = isDeemedPositive ? -Math.abs(amt) : Math.abs(amt);
  const billXml = billAllocation
    ? `
            <BILLALLOCATIONS.LIST>
              <NAME>${escapeXml(billAllocation.name)}</NAME>
              <BILLTYPE>${escapeXml(billAllocation.billType)}</BILLTYPE>
              <AMOUNT>${signed.toFixed(2)}</AMOUNT>
            </BILLALLOCATIONS.LIST>`
    : '';
  return `
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(ledgerName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDeemedPositive ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
            <AMOUNT>${signed.toFixed(2)}</AMOUNT>${billXml}
          </ALLLEDGERENTRIES.LIST>`;
}

function buildJournalVoucherXml({ invoice, supplier, partyLedgerName }) {
  const company = tallyCompany();
  if (!company) {
    throw Object.assign(new Error('TALLY_COMPANY is not configured'), { code: 'TALLY_CONFIG' });
  }

  const invoiceNumber = String(invoice?.invoice_number || '').trim();
  if (!invoiceNumber) {
    throw Object.assign(new Error('Invoice number is required for Tally Journal voucher'), {
      code: 'TALLY_INVOICE',
    });
  }

  const partyLedger = String(partyLedgerName || '').trim();
  if (!partyLedger) {
    throw Object.assign(new Error('Set ledger name on supplier before syncing to Tally'), {
      code: 'TALLY_PARTY',
    });
  }

  const expenseLedger = journalLedgerName(supplier);
  if (!expenseLedger) {
    throw Object.assign(
      new Error(`Set the Journal expense ledger on ${supplier?.name || 'the supplier'}`),
      { code: 'TALLY_EXPENSE' }
    );
  }

  const date = toTallyDate(invoice?.invoice_date);
  if (!date) {
    throw Object.assign(new Error('Invoice date is required for Tally Journal voucher'), {
      code: 'TALLY_DATE',
    });
  }

  const totalAmount = round2(invoice?.total_amount);
  if (!(totalAmount > 0)) {
    throw Object.assign(new Error('Invoice total_amount must be > 0 for Tally sync'), {
      code: 'TALLY_AMOUNT',
    });
  }

  const entriesXml =
    ledgerEntryXml({ ledgerName: expenseLedger, isDeemedPositive: true, amount: totalAmount }) +
    ledgerEntryXml({
      ledgerName: partyLedger,
      isDeemedPositive: false,
      amount: totalAmount,
      billAllocation: { name: invoiceNumber, billType: 'New Ref' },
    });

  return `<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Import</TALLYREQUEST>
    <TYPE>Data</TYPE>
    <ID>Vouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
      </STATICVARIABLES>
    </DESC>
    <DATA>
      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="Journal" ACTION="Create" OBJVIEW="Accounting Voucher View">
          <PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>
          <DATE>${date}</DATE>
          <EFFECTIVEDATE>${date}</EFFECTIVEDATE>
          <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${escapeXml(invoiceNumber)}</VOUCHERNUMBER>
          <REFERENCE>${escapeXml(invoiceNumber)}</REFERENCE>
          <PARTYLEDGERNAME>${escapeXml(partyLedger)}</PARTYLEDGERNAME>
          <NARRATION>${escapeXml(invoiceNarration(invoice, supplier, 'journal'))}</NARRATION>
          ${entriesXml}
        </VOUCHER>
      </TALLYMESSAGE>
    </DATA>
  </BODY>
</ENVELOPE>`;
}

module.exports = {
  VOUCHER_TYPES,
  isValidVoucherType,
  isJournalDocumentType,
  invoiceDocumentType,
  resolveTallyVoucherKind,
  journalLedgerName,
  invoiceNarration,
  buildJournalVoucherXml,
};
