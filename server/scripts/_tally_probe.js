const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { isTallyEnabled, tallyUrl, tallyCompany, exportTallyXml } = require('../services/tallyClient');

(async () => {
  const u = new URL(tallyUrl());
  const local = /^(localhost|127\.|::1)/i.test(u.hostname);
  console.log('enabled:', isTallyEnabled());
  console.log('host is this PC:', local, '| port:', u.port || '(default)', '| protocol:', u.protocol);
  console.log('company set:', Boolean(tallyCompany()));
  const xml = `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>CompanyList</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="CompanyList" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
  try {
    const t0 = Date.now();
    const res = await exportTallyXml(xml);
    const names = [...res.body.matchAll(/<COMPANY NAME="([^"]*)"/gi)].map((m) => m[1]);
    console.log('reachable: true in', Date.now() - t0, 'ms | loaded companies:', names.length);
    const want = tallyCompany();
    console.log('company exact match:', names.includes(want));
    console.log('company case/space-insensitive match:', names.some((n) => n.trim().toLowerCase() === want.trim().toLowerCase()));
    if (!names.length) console.log('raw head:', res.body.slice(0, 300));
  } catch (e) {
    console.log('reachable: false | code:', e.code, '| cause:', e.message.replace(/https?:\/\/[^\s]+/g, '<TALLY_URL>'));
  }
})();
