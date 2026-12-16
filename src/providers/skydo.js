'use strict';
// src/providers/skydo.js — Skydo adapter.
//
// Skydo (skydo.com) is an RBI-authorised cross-border collection platform for
// Indian exporters: virtual accounts (ACH/US, SEPA/EU, FPS/UK, …), zero-FX-
// margin INR settlement (~1 day), FIRA per transaction, flat fees
// ($19 ≤$2k, $29 ≤$10k, 0.3% above — live pricing, verify before use).
//
// No public developer API/webhooks exist today. Ingestion paths:
//   A) signed webhook (this format) — e.g. via our email-to-webhook relay
//   B) dashboard CSV export — Finance > Imports
// The payload below mirrors the fields visible in Skydo's payment view.

const { verifyStandardWebhook, recordWebhookEvent, parseCsv, tableRowsAsObjects } = require('./base');
const { getDb } = require('../lib/db');
const { toMinor, isValidCurrency, nowIso, normaliseDate, cleanAmountText } = require('../lib/util');
const config = require('../lib/config');
const log = require('../lib/logger');
const { audit } = require('../lib/audit');

const PROVIDER = 'skydo';

const EXPECTED_EVENT = 'payment.credited';

/**
 * Normalise a Skydo webhook payload into the portal payment model.
 * Required fields: amount, currency, payment_date, and one of
 * (va_number) or (payer_name). Optional: provider_payment_id, payer_reference,
 * settled_inr, fx_rate, fee, fira_ref, payer_country.
 */
function normaliseEvent(evt) {
  const errors = [];
  const currency = String(evt.currency || '').toUpperCase();
  if (!isValidCurrency(currency)) errors.push(`unsupported currency "${evt.currency}"`);

  let amount;
  try { amount = toMinor(evt.amount); } catch { errors.push(`invalid amount "${evt.amount}"`); }
  if (amount !== undefined && !(amount > 0)) errors.push('amount must be positive');

  let settledInr = null, fxRate = null, fee = null;
  if (evt.settled_inr !== undefined && evt.settled_inr !== null && evt.settled_inr !== '') {
    try { settledInr = toMinor(evt.settled_inr); } catch { errors.push(`invalid settled_inr "${evt.settled_inr}"`); }
  }
  if (evt.fx_rate !== undefined && evt.fx_rate !== null && evt.fx_rate !== '') {
    fxRate = Number(evt.fx_rate);
    if (!(fxRate > 0)) { errors.push(`invalid fx_rate "${evt.fx_rate}"`); fxRate = null; }
  }
  if (evt.fee !== undefined && evt.fee !== null && evt.fee !== '') {
    try { fee = toMinor(evt.fee); } catch { errors.push(`invalid fee "${evt.fee}"`); }
  }

  const paymentDate = normaliseDate(evt.payment_date || evt.value_date || '');
  if (!paymentDate) errors.push(`invalid payment_date "${evt.payment_date ?? evt.value_date ?? ''}"`);

  const vaNumber = evt.va_number ? String(evt.va_number).trim() : null;
  const payerName = evt.payer_name ? String(evt.payer_name).trim() : null;
  if (!vaNumber && !payerName) errors.push('need va_number or payer_name to attribute payment');

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    payment: {
      provider: PROVIDER,
      providerPaymentId: evt.payment_id ? String(evt.payment_id) : (evt.event_id ? `evt-${evt.event_id}` : null),
      vaNumber,
      amount, currency,
      settledInr, fxRate, fee,
      payerName,
      payerReference: evt.payer_reference || evt.reference || evt.narration || null,
      payerCountry: evt.payer_country || null,
      paymentDate,
      firaRef: evt.fira_ref || evt.fira_number || null,
      raw: evt,
    },
  };
}

/**
 * Handle an inbound Skydo webhook.
 * Returns { status: httpStatus, body } — always JSON, never crashes.
 */
function handleWebhook({ rawBody, headers }) {
  const db = getDb();
  const signature = headers['x-portal-signature'];
  const ts = headers['x-portal-timestamp'];
  const eventId = headers['x-portal-event-id'];

  const verdict = verifyStandardWebhook({
    provider: PROVIDER, signatureHeader: signature, timestampHeader: ts,
    eventIdHeader: eventId, rawBody, secret: config.SKYDO_WEBHOOK_SECRET,
  });

  let evt;
  try { evt = JSON.parse(rawBody); } catch {
    const rec = recordWebhookEvent({ provider: PROVIDER, eventId, eventType: null,
      signatureValid: verdict.signatureValid, timestampHeader: ts, rawBody, status: 'rejected', errorDetail: 'bad JSON' });
    return { status: 400, body: { error: 'invalid JSON' } };
  }

  const eventType = evt.type || evt.event || EXPECTED_EVENT;
  const rec = recordWebhookEvent({ provider: PROVIDER, eventId, eventType,
    signatureValid: verdict.signatureValid, timestampHeader: ts, rawBody,
    status: verdict.ok ? 'pending' : 'rejected',
    errorDetail: verdict.ok ? null : verdict.problems.join('; ') });

  if (!verdict.ok) {
    log.warn('skydo webhook rejected', { problems: verdict.problems, eventId });
    return { status: 401, body: { error: 'unauthorized', detail: verdict.problems } };
  }
  if (rec.isDuplicate) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  if (eventType !== EXPECTED_EVENT) {
    db.prepare('UPDATE webhook_events SET status = ?, error_detail = ? WHERE id = ?')
      .run('processed', `ignored event type ${eventType}`, rec.id);
    return { status: 200, body: { ok: true, ignored: eventType } };
  }

  const norm = normaliseEvent(evt.data || evt);
  if (!norm.ok) {
    db.prepare('UPDATE webhook_events SET status = ?, error_detail = ? WHERE id = ?')
      .run('error', norm.errors.join('; '), rec.id);
    return { status: 422, body: { error: 'validation failed', detail: norm.errors } };
  }

  const created = insertPayment(norm.payment, { source: 'webhook', eventId: rec.id });
  db.prepare('UPDATE webhook_events SET status = ? WHERE id = ?').run('processed', rec.id);
  if (created.duplicate) return { status: 200, body: { ok: true, duplicate: true } };

  // Reconcile immediately: webhook → match → (auto-apply → unlock)
  let reconOutcome = null;
  try {
    const recon = require('../lib/recon');
    const r = recon.processPayment(created.paymentId);
    reconOutcome = r.outcome;
  } catch (e) {
    log.error('recon after webhook failed', { paymentId: created.paymentId, error: e.message });
  }
  return { status: 201, body: { ok: true, paymentId: created.paymentId, recon: reconOutcome } };
}

/** Insert a normalised payment (idempotent on provider+provider_payment_id). */
function insertPayment(p, { source = 'webhook', userId = null } = {}) {
  const db = getDb();
  const now = nowIso();

  // Resolve VA → client
  let vaId = null, clientId = null;
  if (p.vaNumber) {
    const va = db.prepare(`SELECT va.id, va.client_id FROM virtual_accounts va
                           WHERE va.va_number = ? AND va.provider = ? AND va.currency = ? AND va.status = 'active'`)
      .get(p.vaNumber, PROVIDER, p.currency);
    if (va) { vaId = va.id; clientId = va.client_id; }
  }

  if (p.providerPaymentId) {
    const dup = db.prepare('SELECT id FROM payments WHERE provider = ? AND provider_payment_id = ?')
      .get(PROVIDER, p.providerPaymentId);
    if (dup) return { duplicate: true, paymentId: dup.id };
  }

  const r = db.prepare(`INSERT INTO payments (provider, provider_payment_id, va_id, client_id,
    amount, currency, settled_inr, fx_rate, fee_minor, payer_name, payer_reference, payer_country,
    payment_date, received_at, status, fira_ref, raw_payload, source, ingested_by_user_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(PROVIDER, p.providerPaymentId, vaId, clientId, p.amount, p.currency, p.settledInr,
         p.fxRate, p.fee, p.payerName, p.payerReference, p.payerCountry, p.paymentDate, now,
         'unallocated', p.firaRef, JSON.stringify(p.raw), source, userId, now, now);
  const paymentId = Number(r.lastInsertRowid);
  audit({ actorType: 'system', actorLabel: `${PROVIDER}-ingest`, action: 'payment.ingest',
          entityType: 'payment', entityId: paymentId, after: { provider: PROVIDER, amount: p.amount, currency: p.currency } });
  return { duplicate: false, paymentId };
}

/**
 * Parse a Skydo dashboard CSV export into normalised payments.
 * Expected columns (header names are normalised): date, amount, currency,
 * virtual_account / va_number, payer_name, reference / narration, settled_inr,
 * fx_rate, fee, fira, payment_id. Extra columns ignored; rows validated
 * individually; one bad row does not abort the import.
 */
function parseExportCsv(csvText) {
  return parseExportRows(parseCsv(csvText));
}

/** Same as parseExportCsv but from already-split rows (e.g. an .xlsx sheet). */
function parseExportRows(table) {
  const rows = tableRowsAsObjects(table);
  const results = { payments: [], errors: [], skipped: 0 };
  rows.forEach((row, i) => {
    const pick = (...keys) => {
      for (const k of keys) if (row[k]) return row[k];
      return '';
    };
    const evt = {
      payment_id: pick('payment_id', 'transaction_id', 'id'),
      payment_date: pick('date', 'payment_date', 'value_date', 'credit_date', 'transaction_date'),
      amount: cleanAmountText(pick('amount', 'credit_amount', 'received_amount', 'amount_received', 'gross_amount')),
      currency: pick('currency', 'ccy'),
      va_number: pick('virtual_account', 'va_number', 'account_number', 'virtual_account_number'),
      payer_name: pick('payer_name', 'sender_name', 'remitter_name', 'customer_name'),
      payer_reference: pick('reference', 'narration', 'remarks', 'description', 'payer_reference'),
      settled_inr: cleanAmountText(pick('settled_inr', 'inr_credited', 'settled_amount_inr', 'credit_inr', 'inr_amount', 'net_inr')),
      fx_rate: pick('fx_rate', 'rate', 'exchange_rate'),
      fee: cleanAmountText(pick('fee', 'charges', 'platform_fee', 'fees')),
      fira_ref: pick('fira', 'fira_ref', 'fira_number', 'fira_reference'),
    };
    if (!evt.amount && !evt.payer_name && !evt.va_number) return; // blank-ish row
    // Transaction exports also list withdrawals/payouts and failed credits:
    // not incoming payments, so skip them quietly instead of flagging errors.
    const kind = `${pick('type', 'transaction_type', 'direction', 'txn_type')} ${pick('status', 'transaction_status', 'payment_status')}`;
    if (evt.amount.startsWith('-') || /\b(debit|withdraw\w*|payout|transfer out|failed|rejected|cancell?ed|returned|reversed)\b/i.test(kind)) {
      results.skipped += 1;
      return;
    } // blank-ish row
    const norm = normaliseEvent(evt);
    if (norm.ok) results.payments.push(norm.payment);
    else results.errors.push({ row: row.__row || i + 2, errors: norm.errors, raw: evt });
  });
  return results;
}

module.exports = { PROVIDER, handleWebhook, normaliseEvent, insertPayment, parseExportCsv, parseExportRows };
