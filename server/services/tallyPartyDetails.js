/**
 * Party GST details (GSTIN, state, address) for Tally voucher imports, so the
 * voucher's Party Details screen shows the supplier's GSTIN and Place of Supply.
 */

/** GST state codes → state names as spelled in TallyPrime's state list. */
const GST_STATE_BY_CODE = {
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Dadra & Nagar Haveli and Daman & Diu',
  '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

const STATE_ALIASES = {
  ka: 'Karnataka',
  kar: 'Karnataka',
  tn: 'Tamil Nadu',
  mh: 'Maharashtra',
  ap: 'Andhra Pradesh',
  ts: 'Telangana',
  tg: 'Telangana',
  kl: 'Kerala',
  up: 'Uttar Pradesh',
  wb: 'West Bengal',
  mp: 'Madhya Pradesh',
  hr: 'Haryana',
  dl: 'Delhi',
  'new delhi': 'Delhi',
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  'jammu and kashmir': 'Jammu & Kashmir',
  'andaman and nicobar islands': 'Andaman & Nicobar Islands',
  uttaranchal: 'Uttarakhand',
};

const STATE_NAMES = [...new Set(Object.values(GST_STATE_BY_CODE))];

/** Local cities that often appear in addresses without the state name (incl. common misspellings). */
const CITY_STATE = [
  [/(bangalore|bengaluru|bangaluru|banglore|banglaore|bangalor|peenya|mysore|mysuru|tumkur|tumakuru)\b/, 'Karnataka'],
];

function normalizeKey(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function cleanGstin(value) {
  const g = String(value || '').replace(/\s+/g, '').toUpperCase();
  return /^\d{2}[A-Z0-9]{13}$/.test(g) ? g : null;
}

function stateFromGstin(gstin) {
  const g = cleanGstin(gstin);
  return g ? GST_STATE_BY_CODE[g.slice(0, 2)] || null : null;
}

/** Map free text ("KA", "karnataka", "29", "Bangalore, Karnataka 560058") to a Tally state name. */
function canonicalStateName(value) {
  const key = normalizeKey(value);
  if (!key) return null;
  if (/^\d{1,2}$/.test(key)) return GST_STATE_BY_CODE[key.padStart(2, '0')] || null;
  if (STATE_ALIASES[key]) return STATE_ALIASES[key];
  const exact = STATE_NAMES.find((s) => normalizeKey(s) === key || normalizeKey(s.replace(/&/g, 'and')) === key);
  if (exact) return exact;
  const contained = STATE_NAMES
    .filter((s) => new RegExp(`(^|[^a-z])${normalizeKey(s).replace(/[&]/g, '\\&')}([^a-z]|$)`).test(key))
    .sort((a, b) => b.length - a.length);
  if (contained[0]) return contained[0];
  const city = CITY_STATE.find(([re]) => re.test(key));
  return city ? city[1] : null;
}

/** Split a one-line address into Tally address lines (Tally shows each line separately). */
function addressLines(address, maxLen = 60) {
  const text = String(address || '').trim();
  if (!text) return [];
  const raw = text.includes('\n') ? text.split(/\r?\n/) : text.split(',');
  const parts = raw.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const lines = [];
  let current = '';
  for (const part of parts) {
    const next = current ? `${current}, ${part}` : part;
    if (current && next.length > maxLen) {
      lines.push(current);
      current = part;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 5);
}

function pincodeFrom(address) {
  const m = String(address || '').match(/(?:^|\D)(\d{3}\s?\d{3})(?!\d)/);
  return m ? m[1].replace(/\s/g, '') : null;
}

/**
 * Supplier GSTIN, state and address for a voucher. GSTIN and state come from the supplier
 * record; the invoice's OCR'd supplier block is only a fallback when the record lacks them.
 * State prefers the GSTIN state code, then the saved state, then a state named in the address.
 */
function resolvePartyDetails(supplier, invoice) {
  const ocr = invoice?.raw_ocr_response?.supplier || {};
  const gstin = cleanGstin(supplier?.GSTIN || supplier?.gstin) || cleanGstin(ocr.gstin || ocr.GSTIN);
  const address = String(supplier?.billing_address || ocr.billing_address || ocr.address || '').trim();
  const state =
    stateFromGstin(gstin) ||
    canonicalStateName(supplier?.state) ||
    canonicalStateName(ocr.billing_state || ocr.state) ||
    canonicalStateName(address);

  return {
    gstin,
    state,
    registrationType: gstin ? 'Regular' : 'Unregistered/Consumer',
    addressLines: addressLines(address),
    pincode: pincodeFrom(address),
  };
}

/** Voucher-level party detail tags for a Purchase voucher. Place of Supply is the state only. */
function partyDetailsXml(details, { partyName, escapeXml }) {
  const tags = [];
  if (details.addressLines.length) {
    tags.push(
      `<ADDRESS.LIST TYPE="String">${details.addressLines
        .map((line) => `\n            <ADDRESS>${escapeXml(line)}</ADDRESS>`)
        .join('')}\n          </ADDRESS.LIST>`
    );
  }
  if (details.state) tags.push(`<STATENAME>${escapeXml(details.state)}</STATENAME>`);
  tags.push('<COUNTRYOFRESIDENCE>India</COUNTRYOFRESIDENCE>');
  tags.push(`<GSTREGISTRATIONTYPE>${escapeXml(details.registrationType)}</GSTREGISTRATIONTYPE>`);
  if (details.gstin) tags.push(`<PARTYGSTIN>${escapeXml(details.gstin)}</PARTYGSTIN>`);
  if (details.state) tags.push(`<PLACEOFSUPPLY>${escapeXml(details.state)}</PLACEOFSUPPLY>`);
  if (details.pincode) tags.push(`<PARTYPINCODE>${escapeXml(details.pincode)}</PARTYPINCODE>`);
  if (partyName) {
    tags.push(`<PARTYNAME>${escapeXml(partyName)}</PARTYNAME>`);
    tags.push(`<PARTYMAILINGNAME>${escapeXml(partyName)}</PARTYMAILINGNAME>`);
    tags.push(`<BASICBASEPARTYNAME>${escapeXml(partyName)}</BASICBASEPARTYNAME>`);
  }
  return tags.join('\n          ');
}

module.exports = {
  GST_STATE_BY_CODE,
  cleanGstin,
  stateFromGstin,
  canonicalStateName,
  addressLines,
  pincodeFrom,
  resolvePartyDetails,
  partyDetailsXml,
};
