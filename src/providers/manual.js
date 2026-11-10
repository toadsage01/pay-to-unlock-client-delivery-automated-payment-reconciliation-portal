'use strict';
// src/providers/manual.js — manual entry / bank-side adjustment adapter.
// Used by finance when a payment shows up with no provider record (rare),
// or for corrections. Manual payments always start in 'review' unless the
// operator explicitly allocates them.

const { getDb } = require('../lib/db');
const { toMinor, isValidCurrency, nowIso } = require('../lib/util');
const { audit } = require('../lib/audit');

const PROVIDER = 'manual';

/**
 * Create a manual payment record.
 * actor: { userId, email } for audit.
 */
function createManualPayment({ amount, currency, payerName, payerReference, paymentDate,
                               clientId = null, settledInr = null, fxRate = null, note = null }, actor) {
  const db = getDb();
  const errors = [];
  const cur = String(currency || '').toUpperCase();
  if (!isValidCurrency(cur)) errors.push(`unsupported currency "${currency}"`);
  let amt;
  try { amt = toMinor(amount); } catch { errors.push(`invalid amount "${amount}"`); }
  if (amt !== undefined && !(amt > 0)) errors.push('amount must be positive');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paymentDate || ''))) errors.push('payment_date must be YYYY-MM-DD');
  if (!payerName && !clientId) errors.push('payer_name or client_id required');
  if (errors.length) return { ok: false, errors };

  const now = nowIso();
  const r = db.prepare(`INSERT INTO payments (provider, provider_payment_id, client_id,
    amount, currency, settled_inr, fx_rate, payer_name, payer_reference, payment_date,
    received_at, status, raw_payload, source, ingested_by_user_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(PROVIDER, `MAN-${now.replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.floor(Math.random() * 1e6)}`,
         clientId, amt, cur, settledInr !== null && settledInr !== '' ? toMinor(settledInr) : null,
         fxRate || null, payerName || null, payerReference || null, paymentDate, now,
         'review', JSON.stringify({ note, enteredBy: actor?.email }),
         'manual_entry', actor?.userId || null, now, now);
  const paymentId = Number(r.lastInsertRowid);
  audit({ actorType: 'user', actorId: actor?.userId, actorLabel: actor?.email,
          action: 'payment.manual_create', entityType: 'payment', entityId: paymentId,
          after: { amount: amt, currency: cur, payerName, clientId } });
  return { ok: true, paymentId };
}

module.exports = { PROVIDER, createManualPayment };
