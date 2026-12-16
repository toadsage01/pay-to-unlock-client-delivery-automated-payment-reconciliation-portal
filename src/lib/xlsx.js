'use strict';
// src/lib/xlsx.js — read the first worksheet of an .xlsx into rows of strings.
//
// Skydo's dashboard exports payment reports as Excel, and asking finance to
// re-save every export as CSV is exactly the kind of chore this portal exists
// to remove. Zero dependencies (project rule): ZIP central directory + raw
// inflate from node:zlib, and a small tolerant XML scan of the three parts we
// need (workbook, sharedStrings, sheet). No DTD/entity expansion is performed,
// and every entry is size-capped, so hostile files can't blow up memory.

const zlib = require('node:zlib');

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 100_000;

function isXlsx(buf) {
  return Buffer.isBuffer(buf) && buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
}

// ── ZIP ──────────────────────────────────────────────────────────────────────

function readZipEntries(buf) {
  // End of central directory: scan back over the (≤64 KiB) comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a valid .xlsx (zip directory not found)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt .xlsx (bad central directory)');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    entries.set(name, { method, compSize, size, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readEntry(buf, entries, name) {
  const e = entries.get(name);
  if (!e) return null;
  if (e.size > MAX_ENTRY_BYTES) throw new Error(`.xlsx part ${name} is too large`);
  const lh = e.localOff;
  if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('corrupt .xlsx (bad local header)');
  const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
  const data = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return data.toString('utf8');
  if (e.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }).toString('utf8');
  throw new Error(`unsupported .xlsx compression method ${e.method}`);
}

// ── XML helpers ──────────────────────────────────────────────────────────────

function decodeXml(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, g) => {
    if (g === 'lt') return '<';
    if (g === 'gt') return '>';
    if (g === 'amp') return '&';
    if (g === 'quot') return '"';
    if (g === 'apos') return "'";
    const cp = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
    return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

function attr(tag, name) {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]) : null;
}

/** Concatenate every <t> in a fragment (rich text runs), skipping phonetic <rPh>. */
function textOf(fragment) {
  const noPhonetic = fragment.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(noPhonetic))) out += m[1] ? decodeXml(m[1]) : '';
  return out;
}

function colIndex(ref) {
  const letters = /^([A-Z]+)/.exec(ref || '');
  if (!letters) return null;
  let n = 0;
  for (const ch of letters[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// ── Workbook ─────────────────────────────────────────────────────────────────

function firstSheetPath(buf, entries) {
  const wb = readEntry(buf, entries, 'xl/workbook.xml');
  const rels = readEntry(buf, entries, 'xl/_rels/workbook.xml.rels');
  if (wb && rels) {
    const sheet = /<(?:\w+:)?sheet\b[^>]*>/.exec(wb);
    const rid = sheet && (attr(sheet[0], 'r:id') || attr(sheet[0], 'id'));
    if (rid) {
      const relRe = /<Relationship\b[^>]*>/g;
      let m;
      while ((m = relRe.exec(rels))) {
        if (attr(m[0], 'Id') === rid) {
          let target = attr(m[0], 'Target');
          target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
          target = target.replace(/\/\.\//g, '/');
          if (entries.has(target)) return target;
        }
      }
    }
  }
  const fallback = [...entries.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!fallback) throw new Error('.xlsx has no worksheet');
  return fallback;
}

/** Style indexes (cellXfs) whose number format is a date/time. */
function dateStyleIndexes(buf, entries) {
  const xml = readEntry(buf, entries, 'xl/styles.xml');
  const out = new Set();
  if (!xml) return out;
  const custom = new Map();
  const nfRe = /<numFmt\b[^>]*>/g;
  let m;
  while ((m = nfRe.exec(xml))) custom.set(Number(attr(m[0], 'numFmtId')), attr(m[0], 'formatCode') || '');
  const builtinDate = (id) => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58);
  const isDateCode = (code) => /(^|[^\\"])[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, ''));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
  if (!xfs) return out;
  const xfRe = /<xf\b[^>]*\/?>/g;
  let i = 0;
  while ((m = xfRe.exec(xfs[1]))) {
    const id = Number(attr(m[0], 'numFmtId') || 0);
    if (builtinDate(id) || (custom.has(id) && isDateCode(custom.get(id)))) out.add(i);
    i += 1;
  }
  return out;
}

/** Excel serial (1900 system) → ISO date (YYYY-MM-DD). */
function excelSerialToIso(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 1 || n > 2958465) return null;
  const ms = Math.round((n - 25569) * 86_400_000); // 25569 = days 1899-12-30 → 1970-01-01
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Parse the first worksheet. Returns string[][] (rows of cell text). Date
 * cells become ISO dates; numbers keep Excel's stored representation.
 */
function readFirstSheet(buf) {
  if (!isXlsx(buf)) throw new Error('not an .xlsx file');
  const entries = readZipEntries(buf);
  const shared = [];
  const ss = readEntry(buf, entries, 'xl/sharedStrings.xml');
  if (ss) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
    let m;
    while ((m = siRe.exec(ss))) shared.push(m[1] ? textOf(m[1]) : '');
  }
  const dateStyles = dateStyleIndexes(buf, entries);
  const sheet = readEntry(buf, entries, firstSheetPath(buf, entries));
  const data = /<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/.exec(sheet);
  if (!data) return [];

  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g;
  let rm;
  while ((rm = rowRe.exec(data[1]))) {
    // Keep Excel's row numbering (empty rows are omitted from the XML) so
    // import errors can point at the line finance sees in Excel.
    const rowNum = Number(attr(`<row ${rm[1] || ''}`, 'r'));
    if (Number.isInteger(rowNum) && rowNum > rows.length + 1) {
      if (rowNum > MAX_ROWS) throw new Error(`.xlsx has more than ${MAX_ROWS} rows`);
      while (rows.length < rowNum - 1) rows.push([]);
    }
    if (rows.length >= MAX_ROWS) throw new Error(`.xlsx has more than ${MAX_ROWS} rows`);
    const row = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let next = 0;
    while ((cm = cellRe.exec(rm[2] || ''))) {
      const tag = cm[1];
      const inner = cm[2] || '';
      const idx = colIndex(attr(`<c ${tag}`, 'r')) ?? next;
      next = idx + 1;
      const t = attr(`<c ${tag}`, 't');
      const s = Number(attr(`<c ${tag}`, 's') || -1);
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
      let val = '';
      if (t === 's') val = v ? (shared[Number(v[1])] ?? '') : '';
      else if (t === 'inlineStr') val = textOf(inner);
      else if (t === 'b') val = v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : '';
      else if (t === 'str' || t === 'e') val = v ? decodeXml(v[1]) : '';
      else if (v) {
        val = decodeXml(v[1]);
        if (dateStyles.has(s)) val = excelSerialToIso(val) || val;
        // Binary float noise (4499.999999999999) → what Excel displays.
        else if (/^-?\d+\.\d{7,}$/.test(val)) val = String(Number(Number(val).toPrecision(15)));
      }
      while (row.length < idx) row.push('');
      row[idx] = val;
    }
    rows.push(row);
  }
  return rows;
}

module.exports = { isXlsx, readFirstSheet, excelSerialToIso };
