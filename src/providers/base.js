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

/** Header-row mapper: returns rows as objects keyed by normalised headers. */
function csvRowsAsObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, i) => { o[h] = (r[i] ?? '').trim(); });
    return o;
  });
}

module.exports = { verifyStandardWebhook, recordWebhookEvent, parseCsv, csvRowsAsObjects };
