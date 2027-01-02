const test = require('node:test');
const assert = require('node:assert/strict');

// Pure unit test: provide dummy env so module-level getDb() initializes without .env.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test-service-key';

const {
  parseRegisterSerialFromFilename,
  SERIAL_RE,
} = require('./invoiceFolderImportEngine');

test('parseRegisterSerialFromFilename accepts single-letter series', () => {
  assert.deepEqual(parseRegisterSerialFromFilename('V01.pdf'), {
    ok: true,
    serial: 'V01',
    ext: '.pdf',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('z99.JPG'), {
    ok: true,
    serial: 'Z99',
    ext: '.jpg',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('A100.png'), {
    ok: true,
    serial: 'A100',
    ext: '.png',
  });
});

test('parseRegisterSerialFromFilename accepts double-letter series past Z99', () => {
  assert.deepEqual(parseRegisterSerialFromFilename('AA01.pdf'), {
    ok: true,
    serial: 'AA01',
    ext: '.pdf',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('AA12.jpg'), {
    ok: true,
    serial: 'AA12',
    ext: '.jpg',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('aa12.JPEG'), {
    ok: true,
    serial: 'AA12',
    ext: '.jpeg',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('ZZ99.pdf'), {
    ok: true,
    serial: 'ZZ99',
    ext: '.pdf',
  });
  assert.deepEqual(parseRegisterSerialFromFilename('AB100.webp'), {
    ok: true,
    serial: 'AB100',
    ext: '.webp',
  });
});

test('parseRegisterSerialFromFilename rejects non-series filenames and triple letters', () => {
  for (const name of [
    'INV01.pdf',
    'IMG20270102.jpg',
    'DOC01.pdf',
    'SCAN12.png',
    'A1.pdf',
    'AA1.pdf',
    '1234.pdf',
    'invoice.pdf',
  ]) {
    const res = parseRegisterSerialFromFilename(name);
    assert.equal(res.ok, false, `expected ${name} to fail`);
    assert.equal(res.reason, 'unparsed_series', `expected unparsed_series for ${name}`);
  }

  assert.deepEqual(parseRegisterSerialFromFilename('AA12.rdp'), {
    ok: false,
    reason: 'unsupported_extension',
  });
  assert.equal(SERIAL_RE.test('AA12'), true);
  assert.equal(SERIAL_RE.test('AAA12'), false);
});
