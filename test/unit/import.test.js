'use strict';
// test/unit/import.test.js — Excel/CSV export parsing: zero-dep .xlsx reader,
// header-row detection, date/amount normalisation, non-credit rows skipped.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
require('../helpers');

const xlsx = require('../../src/lib/xlsx');
const skydo = require('../../src/providers/skydo');
const infinity = require('../../src/providers/infinity');
const { normaliseDate, cleanAmountText } = require('../../src/lib/util');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'skydo-payment-report.xlsx');

/** Build a tiny .xlsx in memory (stored or deflated entries). */
function makeXlsx(files, { deflate = false } = {}) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(0, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(deflate ? 8 : 0, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const sheetXml = (rowsXml) => `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;

test('reads a real openpyxl workbook: title rows, date cells, number formats, second sheet ignored', () => {
  const rows = xlsx.readFirstSheet(fs.readFileSync(FIXTURE));
  assert.strictEqual(rows[0][0], 'Skydo — Payment report');
  assert.deepStrictEqual(rows[2], [], 'empty spreadsheet row preserved');
  assert.strictEqual(rows[3][0], 'Transaction ID');
  assert.strictEqual(rows[4][1], '2026-12-10', 'date-formatted serial → ISO');
  assert.strictEqual(rows[5][7], '600000', 'float noise rounded the way Excel displays it');
  assert.strictEqual(rows[7][3], 'Nimbus & Co <UK>', 'XML entities decoded');
});

test('Skydo Excel export → payments, with header detection, skips and row-accurate errors', () => {
  const r = skydo.parseExportRows(xlsx.readFirstSheet(fs.readFileSync(FIXTURE)));
  assert.strictEqual(r.payments.length, 2);
  assert.strictEqual(r.skipped, 2, 'withdrawal and failed rows are not payments');
  assert.deepStrictEqual(r.errors.map((e) => e.row), [9], 'error points at the Excel row number');
  const [a, b] = r.payments;
  assert.deepStrictEqual([a.providerPaymentId, a.paymentDate, a.amount, a.currency, a.settledInr, a.vaNumber, a.firaRef],
    ['SKY-TX-1001', '2026-12-10', 450000, 'EUR', 41895000, 'SKY-EUR-88012345', 'FIRA-77881']);
  assert.strictEqual(b.amount, 720050);
  assert.strictEqual(b.fee, 2900);
});

test('inline strings, stored (uncompressed) entries, sparse cells, booleans', () => {
  const buf = makeXlsx({
    'xl/worksheets/sheet1.xml': sheetXml(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="C1" t="inlineStr"><is><t>Amount</t></is></c>'
      + '<c r="D1" t="inlineStr"><is><r><t>Curr</t></r><r><t>ency</t></r></is></c></row>'
      + '<row r="2"><c r="A2" t="str"><v>2026-12-01</v></c><c r="C2"><v>99.5</v></c><c r="D2" t="inlineStr"><is><t>USD</t></is></c><c r="E2" t="b"><v>1</v></c></row>'),
  });
  const rows = xlsx.readFirstSheet(buf);
  assert.deepStrictEqual(rows[0], ['Date', '', 'Amount', 'Currency']);
  assert.deepStrictEqual(rows[1], ['2026-12-01', '', '99.5', 'USD', 'TRUE']);
});

test('deflated entries + workbook relationships pick the first sheet in tab order', () => {
  const buf = makeXlsx({
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="Real" sheetId="2" r:id="rId7"/><sheet name="Other" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId7" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>wrong</t></is></c></row>'),
    'xl/worksheets/sheet2.xml': sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>right</t></is></c></row>'),
  }, { deflate: true });
  assert.strictEqual(xlsx.readFirstSheet(buf)[0][0], 'right');
});

test('garbage and non-xlsx input fail with a readable error', () => {
  assert.throws(() => xlsx.readFirstSheet(Buffer.from('date,amount\n')), /not an \.xlsx/);
  const truncated = fs.readFileSync(FIXTURE).subarray(0, 200);
  assert.throws(() => xlsx.readFirstSheet(truncated), /xlsx/);
  assert.strictEqual(xlsx.isXlsx(Buffer.from('PK')), false);
});

test('CSV with a title block above the header still imports', () => {
  const csv = [
    'Infinity — Transactions export',
    'Generated,2026-12-15',
    '',
    'Transaction ID,Date,Type,Global Account,Sender Name,Remarks,Currency,Amount,INR Credited',
    'INF-1,15-Dec-2026,Credit,INF-USD-1,BlueRock Media,INV-2026-00003,USD,"$7,200.00","6,00,480.00"',
    'INF-2,15/12/2026,Withdrawal,INF-USD-1,,payout to bank,USD,-7000.00,',
  ].join('\n');
  const r = infinity.parseExportCsv(csv);
  assert.strictEqual(r.errors.length, 0, JSON.stringify(r.errors));
  assert.strictEqual(r.skipped, 1);
  assert.strictEqual(r.payments.length, 1);
  assert.strictEqual(r.payments[0].amount, 720000);
  assert.strictEqual(r.payments[0].settledInr, 60048000, 'Indian digit grouping handled');
  assert.strictEqual(r.payments[0].paymentDate, '2026-12-15');
});

test('existing simple CSV layout still works (header on row 1)', () => {
  const r = skydo.parseExportCsv('date,amount,currency,payer_name,reference\n2026-11-01,100.00,USD,X Corp,INV-1\n');
  assert.strictEqual(r.payments.length, 1);
  assert.strictEqual(r.payments[0].amount, 10000);
});

test('normaliseDate covers export formats and rejects impossible dates', () => {
  const cases = {
    '2026-12-16': '2026-12-16', '2026-12-16T10:22:00Z': '2026-12-16', '2026-12-16 10:22': '2026-12-16',
    '16-Dec-2026': '2026-12-16', '16 Dec 2026': '2026-12-16', '16 December 2026': '2026-12-16',
    'Dec 16, 2026': '2026-12-16', '16/12/2026': '2026-12-16', '05/12/2026': '2026-12-05',
    '12/25/2026': '2026-12-25', '31/02/2026': null, '2026-13-01': null, 'soon': null, '': null,
  };
  for (const [input, want] of Object.entries(cases)) assert.strictEqual(normaliseDate(input), want, input);
});

test('cleanAmountText strips symbols and grouping', () => {
  assert.strictEqual(cleanAmountText('$4,500.00'), '4500.00');
  assert.strictEqual(cleanAmountText('USD 4,500.00'), '4500.00');
  assert.strictEqual(cleanAmountText('₹6,00,480.50'), '600480.50');
  assert.strictEqual(cleanAmountText('-150'), '-150');
});
