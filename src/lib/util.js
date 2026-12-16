'use strict';
// src/lib/util.js — shared helpers: money (minor units), ids, time, strings.

const crypto = require('node:crypto');

// ── Money ─────────────────────────────────────────────────────────────────────
// All amounts are stored as INTEGER minor units (paise/cents) in a fixed
// currency column. Never floats.

const CURRENCIES = {
  INR: { minor: 100, symbol: '₹', label: 'Indian Rupee' },
  USD: { minor: 100, symbol: '$', label: 'US Dollar' },
  EUR: { minor: 100, symbol: '€', label: 'Euro' },
  GBP: { minor: 100, symbol: '£', label: 'Pound Sterling' },
  SGD: { minor: 100, symbol: 'S$', label: 'Singapore Dollar' },
  AUD: { minor: 100, symbol: 'A$', label: 'Australian Dollar' },
  CAD: { minor: 100, symbol: 'C$', label: 'Canadian Dollar' },
};

function isValidCurrency(c) { return Object.prototype.hasOwnProperty.call(CURRENCIES, c); }

/** Parse a decimal string like "1234.56" into minor units integer. */
function toMinor(str) {
  if (typeof str === 'number' && Number.isInteger(str)) return str;
  const s = String(str).trim().replace(/,/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: ${JSON.stringify(str)}`);
  const neg = s.startsWith('-');
  const [whole, frac = ''] = s.replace(/^-/, '').split('.');
  const c = CURRENCIES.INR; // all our currencies are 2-decimal
  const fracPadded = (frac + '0'.repeat(c.minor.toString().length - 1)).slice(0, 2);
  const minor = Number(whole) * 100 + Number(fracPadded || '0');
  return neg ? -minor : minor;
}

/** Format minor units into a display string. */
function fmtMoney(minorUnits, currency) {
  const cur = CURRENCIES[currency] || { symbol: '' };
  const neg = minorUnits < 0;
  const abs = Math.abs(minorUnits);
  const s = (abs / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${neg ? '-' : ''}${cur.symbol}${s}`;
}

// ── IDs ───────────────────────────────────────────────────────────────────────

const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford-ish, no I L O U
function randomId(len = 10) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

function newInvoiceNo(seq) {
  const y = new Date().getUTCFullYear();
  return `INV-${y}-${String(seq).padStart(5, '0')}`;
}

// ── Time ──────────────────────────────────────────────────────────────────────

const nowIso = () => new Date().toISOString();
const nowMs = () => Date.now();

// ── Strings ───────────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Normalise free-text references for fuzzy matching: uppercase, strip noise.
 *  Strips leading filler words AND trailing filler words so narrations like
 *  "payment for INV 2026-00002 thanks" reduce to the core token. */
function normaliseRef(s) {
  let t = String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
  const LEAD = /^(INVOICE|INV|PAYMENT|PAY|PYMT|ORDER|ORD|REF|REFERENCE|FOR|TOWARDS|BILL|NO|NUMBER|PLEASE|THANKS?|KINDLY)+/;
  const TAIL = /(PAYMENT|PAY|PYMT|THANKS?|PLEASE|REGARDS?|URGENT|FINAL|REMITTANCE)+$/;
  let prev = null;
  while (prev !== t) {
    prev = t;
    t = t.replace(LEAD, '').replace(TAIL, '');
  }
  return t;
}

/** Levenshtein distance, iterative DP (small strings). */
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Case-insensitive contains-alphanumerics comparison of names. */
function nameSimilarity(a, b) {
  const na = String(a ?? '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const nb = String(b ?? '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.9;
  const dist = levenshtein(na, nb);
  return Math.max(0, 1 - dist / Math.max(na.length, nb.length));
}

/** Constant-time string compare. */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) {
    // still do a comparison to keep timing flat
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/** Subset-sum over pending invoice balances (for grouped payments). */
function findSubsetSum(items, target, tolerance = 0) {
  // items: [{id, value}] positive ints; target int; returns array of ids or null
  const n = items.length;
  if (n > 20) return null; // combinatorial guard
  let best = null;
  const dp = (i, sum, chosen) => {
    if (best) return;
    if (i === n) {
      if (Math.abs(sum - target) <= tolerance) best = chosen.slice();
      return;
    }
    dp(i + 1, sum, chosen); // skip
    chosen.push(items[i]);
    dp(i + 1, sum + items[i].value, chosen); // take
    chosen.pop();
  };
  dp(0, 0, []);
  return best;
}

// ── Dates from provider exports ─────────────────────────────────────────────

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

/**
 * Normalise the date formats seen in dashboard exports to YYYY-MM-DD:
 * ISO (with or without time), "16-Dec-2026", "16 Dec 2026", "Dec 16, 2026",
 * and numeric d/m/y. Numeric dates are read day-first (en-IN, which is what
 * Skydo/Infinity use) unless that's impossible (e.g. 12/25/2026).
 * Returns null when it can't be read unambiguously as a real date.
 */
function normaliseDate(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  const valid = (y, m, d) => {
    if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) return null; // 31 Feb etc.
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  const mon = (w) => MONTHS[w.slice(0, 3).toUpperCase()];
  m = /^(\d{1,2})[-\s/.]([A-Za-z]{3,9})\.?[-\s/.,]+(\d{4})(?:\s.*)?$/.exec(s);
  if (m && mon(m[2])) return valid(+m[3], mon(m[2]), +m[1]);
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?:\s.*)?$/.exec(s);
  if (m && mon(m[1])) return valid(+m[3], mon(m[1]), +m[2]);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\s.*)?$/.exec(s);
  if (m) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (a > 12 || b <= 12) return valid(y, b, a);   // day-first
    return valid(y, a, b);                          // only month-first fits
  }
  return null;
}

/** "$4,500.00", "USD 4,500.00", "4 500.00" → "4500.00" (leaves sign). */
function cleanAmountText(s) {
  return String(s ?? '').replace(/[^\d.,-]/g, '').replace(/,/g, '');
}

module.exports = {
  normaliseDate, cleanAmountText,
  CURRENCIES, isValidCurrency, toMinor, fmtMoney,
  randomId, newInvoiceNo, nowIso, nowMs,
  esc, normaliseRef, levenshtein, nameSimilarity, safeEqual, findSubsetSum,
};
