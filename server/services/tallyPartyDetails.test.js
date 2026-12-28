const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalStateName,
  addressLines,
  pincodeFrom,
  resolvePartyDetails,
} = require('./tallyPartyDetails');

test('state comes from the GSTIN state code even when the saved state is empty', () => {
  const d = resolvePartyDetails({ GSTIN: '29aadcd1594j1zc', state: null }, null);
  assert.equal(d.gstin, '29AADCD1594J1ZC');
  assert.equal(d.state, 'Karnataka');
  assert.equal(d.registrationType, 'Regular');
});

test('falls back to saved state, then a state named in the address', () => {
  assert.equal(resolvePartyDetails({ state: 'tn' }).state, 'Tamil Nadu');
  assert.equal(
    resolvePartyDetails({ billing_address: 'Alupuram works, Post box 21,Kalamassery, Kerala-683104,INDIA' }).state,
    'Kerala'
  );
});

test('state names are matched as whole words only', () => {
  assert.equal(canonicalStateName('Goathouse Road, Hosur'), null);
  assert.equal(canonicalStateName('1C,2nd Phase,Peenya industrial area,Banglaore-560058'), 'Karnataka');
  assert.equal(canonicalStateName('Jammu and Kashmir'), 'Jammu & Kashmir');
  assert.equal(canonicalStateName('29'), 'Karnataka');
});

test('no GSTIN means unregistered and no PARTYGSTIN', () => {
  const d = resolvePartyDetails({ GSTIN: 'N/A', state: 'Karnataka' });
  assert.equal(d.gstin, null);
  assert.equal(d.registrationType, 'Unregistered/Consumer');
});

test('one-line address is split into short lines and the pincode is extracted', () => {
  const addr = 'Q1,KSSIDC industrial area, Veerasandra 2nd stage,Huskur road,Bangalore -560100';
  const lines = addressLines(addr);
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((l) => l.length <= 60));
  assert.equal(lines.join(', '), 'Q1, KSSIDC industrial area, Veerasandra 2nd stage, Huskur road, Bangalore -560100');
  assert.equal(pincodeFrom(addr), '560100');
});

test('purchase voucher XML carries party GSTIN, state-only place of supply and address', () => {
  process.env.TALLY_COMPANY = 'Test Co';
  const { buildPurchaseVoucherXml } = require('./tallyPurchaseVoucher');
  const xml = buildPurchaseVoucherXml({
    invoice: {
      invoice_number: 'INV-1',
      invoice_date: '2026-12-20',
      base_amount: 1000,
      total_amount: 1180,
      tax_items: [{ kind: 'IGST', rate: 18, amount: 180 }],
    },
    supplier: {
      name: 'Acme & Sons',
      ledger_name: 'Acme & Sons',
      GSTIN: '27ABCDE1234F1Z5',
      state: null,
      billing_address: 'Plot 4, MIDC Bhosari, Pune - 411026',
    },
    expenseType: 'raw_material',
    partyLedgerName: 'Acme & Sons',
  });
  assert.match(xml, /<PARTYGSTIN>27ABCDE1234F1Z5<\/PARTYGSTIN>/);
  assert.match(xml, /<PLACEOFSUPPLY>Maharashtra<\/PLACEOFSUPPLY>/);
  assert.match(xml, /<STATENAME>Maharashtra<\/STATENAME>/);
  assert.match(xml, /<ADDRESS>Plot 4, MIDC Bhosari, Pune - 411026<\/ADDRESS>/);
  assert.match(xml, /<PARTYPINCODE>411026<\/PARTYPINCODE>/);
  assert.match(xml, /<PARTYNAME>Acme &amp; Sons<\/PARTYNAME>/);
});
