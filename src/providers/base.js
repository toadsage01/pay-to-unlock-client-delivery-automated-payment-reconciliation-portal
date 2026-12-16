'use strict';
// src/providers/base.js — shared adapter behaviour: webhook verification,
// idempotency, CSV parsing helpers.

const crypto = require('node:crypto');
const { KEYS, verifySigHex, sha256Hex } = require('../lib/crypto');
const { getDb } = require('../lib/db');
const { nowIso } = require('../lib/util');
const config = require('../lib/config');
const log = require('../lib/logger');

/**
 * Verify a provider webhook in the Standard-Webhooks style:
 *   - headers: X-Portal-Provider, X-Portal-Timestamp (unix secs),
 *              X-Portal-Signature (hex HMAC-SHA256 of `${t}.${rawBody}`),
 *              X-Portal-Event-Id (unique per notification)
 *   - timestamp must be within WEBHOOK_MAX_AGE_SECONDS (replay guard)
 *   - event-id must be unseen (idempotency; blocks replays inside window too)
 *
 * Provider-specific secrets come from the adapter (SKYDO_WEBHOOK_SECRET etc);
 * if unset we fall back to the derived portal key so local/test works.
 */
function verifyStandardWebhook({ provider, signatureHeader, timestampHeader, eventIdHeader, rawBody, secret }) {
  const db = getDb();
  const problems = [];
  let signatureValid = false;

  const secretHex = /^[0-9a-fA-F]{32,}$/.test(secret || '') ? secret : KEYS.webhook;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || String(Math.floor(Date.now() / 1000) - ts) === 'NaN') {
    problems.push('missing or malformed timestamp');
  } else if (Math.abs(Math.floor(Date.now() / 1000) - ts) > config.WEBHOOK_MAX_AGE_SECONDS) {
    problems.push(`timestamp outside ±${config.WEBHOOK_MAX_AGE_SECONDS}s window (possible replay)`);
  }

  if (timestampHeader && signatureHeader) {
    const expected = crypto.createHmac('sha256', Buffer.from(secretHex, 'hex'))
      .update(`${timestampHeader}.${rawBody}`).digest('hex');
    signatureValid = verifySigHex(expected, signatureHeader);
    if (!signatureValid) problems.push('signature mismatch');
  } else {
    problems.push('missing signature or timestamp headers');
  }

  return { ok: problems.length === 0, problems, signatureValid };
}

/** Record webhook event row; returns { id, isDuplicate }. */
function recordWebhookEvent({ provider, eventId, eventType, signatureValid, timestampHeader, rawBody, status, errorDetail }) {
  const db = getDb();
  const payloadHash = sha256Hex(rawBody);
  const existing = eventId
    ? db.prepare('SELECT id, status FROM webhook_events WHERE provider = ? AND event_id = ?').get(provider, eventId)
    : null;
  if (existing) return { id: existing.id, isDuplicate: true };
  const r = db.prepare(`INSERT INTO webhook_events (provider, event_id, event_type, received_at,
                        signature_valid, timestamp_header, payload_hash, status, error_detail, raw_body)
                        VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(provider, eventId, eventType, nowIso(), signatureValid ? 1 : 0, timestampHeader || null,
         payloadHash, status, errorDetail || null, rawBody.length > 20000 ? rawBody.slice(0, 20000) : rawBody);
  return { id: Number(r.lastInsertRowid), isDuplicate: false };
}

/** Minimal, strict CSV parser (RFC4180-ish: quotes, doubled quotes, CRLF). */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

const normHeader = (h) => String(h ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const AMOUNT_HEADERS = new Set(['amount', 'credit_amount', 'received_amount', 'amount_received', 'gross_amount']);
const CONTEXT_HEADERS = new Set(['currency', 'ccy', 'date', 'payment_date', 'value_date', 'credit_date',
  'transaction_date', 'payer_name', 'sender_name', 'remitter_name', 'customer_name']);

/**
 * Rows (string[][]) → objects keyed by normalised headers. Dashboard exports
 * often put a title, account details or a date range above the real header,
 * so the header is the first row (within the first 20) that has an amount
 * column plus a currency/date/payer column; row 0 otherwise. Each object
 * carries __row, its 1-based line number in the source file, for errors.
 */
function tableRowsAsObjects(rows) {
  if (!rows.length) return [];
  let headerIdx = 0;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const hs = rows[i].map(normHeader);
    if (hs.some((h) => AMOUNT_HEADERS.has(h)) && hs.some((h) => CONTEXT_HEADERS.has(h))) { headerIdx = i; break; }
  }
  const headers = rows[headerIdx].map(normHeader);
  return rows.slice(headerIdx + 1).map((r, i) => {
    const o = { __row: headerIdx + i + 2 };
    headers.forEach((h, j) => { if (h && !(h in o && o[h])) o[h] = String(r[j] ?? '').trim(); });
    return o;
  });
}

/** Header-row mapper for CSV text (see tableRowsAsObjects). */
function csvRowsAsObjects(text) {
  return tableRowsAsObjects(parseCsv(text));
}

module.exports = { verifyStandardWebhook, recordWebhookEvent, parseCsv, csvRowsAsObjects, tableRowsAsObjects };
