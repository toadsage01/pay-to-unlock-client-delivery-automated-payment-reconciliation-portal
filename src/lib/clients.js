'use strict';
// src/lib/clients.js — client setup that used to be "via SQL" in the runbook:
// virtual-account registration (with back-attribution of payments that
// arrived before the VA was known) and activation toggles.

const { getDb } = require('./db');
const { nowIso, isValidCurrency } = require('./util');
const { audit } = require('./audit');
const log = require('./logger');

const PROVIDERS = ['skydo', 'infinity', 'manual'];

/**
 * Register a VA for a client. Then find payments that came into that VA
 * before it was registered (unattributed, never rejected by a human) and run
 * them through reconciliation again.
 * Returns { ok, errors?, vaId, backfilled, recon }.
 */
function addVirtualAccount(clientId, input, { userId = null, actorLabel = null } = {}) {
  const db = getDb();
  const errors = [];
  const provider = String(input.provider || '').toLowerCase();
  const currency = String(input.currency || '').toUpperCase();
  const vaNumber = String(input.va_number || '').trim();
  const label = String(input.va_label || '').trim() || null;
  if (!PROVIDERS.includes(provider)) errors.push('provider must be skydo, infinity or manual');
  if (!isValidCurrency(currency)) errors.push('unsupported currency');
  if (!/^[A-Za-z0-9][A-Za-z0-9 \-_/.]{2,63}$/.test(vaNumber)) errors.push('account number looks wrong (3–64 letters/digits)');
  const client = db.prepare('SELECT id, name FROM clients WHERE id = ?').get(clientId);
  if (!client) errors.push('client not found');
  if (errors.length) return { ok: false, errors };

  const clash = db.prepare(`SELECT va.id, va.client_id, c.name FROM virtual_accounts va
    JOIN clients c ON c.id = va.client_id WHERE va.provider = ? AND va.va_number = ? AND va.currency = ?`)
    .get(provider, vaNumber, currency);
  if (clash) {
    return { ok: false, errors: [clash.client_id === clientId
      ? 'this account is already registered for this client'
      : `this account is already registered to ${clash.name}`] };
  }

  const { vaId, candidates } = db.tx(() => {
    const now = nowIso();
    const r = db.prepare(`INSERT INTO virtual_accounts (client_id, provider, currency, va_number, va_label, status, created_at)
      VALUES (?,?,?,?,?,'active',?)`).run(clientId, provider, currency, vaNumber, label, now);
    const id = Number(r.lastInsertRowid);
    audit({ actorType: userId ? 'user' : 'system', actorId: userId, actorLabel,
            action: 'client.va_add', entityType: 'client', entityId: clientId,
            after: { vaId: id, provider, currency, vaNumber, label } });

    // Back-attribution: unattributed payments into this VA. Skip any a human
    // already rejected — re-running those would second-guess a decision.
    const rows = db.prepare(`SELECT p.id, p.status FROM payments p
      WHERE p.va_id IS NULL AND p.provider = ? AND p.currency = ?
        AND json_valid(p.raw_payload)
        AND TRIM(COALESCE(json_extract(p.raw_payload, '$.va_number'), '')) = ?
        AND p.status IN ('unallocated','orphan','review')
        AND NOT EXISTS (SELECT 1 FROM match_candidates mc WHERE mc.payment_id = p.id AND mc.status = 'rejected')`)
      .all(provider, currency, vaNumber);
    for (const p of rows) {
      db.prepare(`UPDATE payments SET va_id = ?, client_id = ?, status = 'unallocated', updated_at = ? WHERE id = ?`)
        .run(id, clientId, now, p.id);
      // Old suggestions were computed without the client; supersede them.
      db.prepare(`UPDATE match_candidates SET status = 'superseded', updated_at = ? WHERE payment_id = ? AND status = 'suggested'`)
        .run(now, p.id);
      audit({ actorType: 'system', actorLabel: 'va-backfill', action: 'payment.attributed',
              entityType: 'payment', entityId: p.id, before: { status: p.status }, after: { vaId: id, clientId } });
    }
    return { vaId: id, candidates: rows.map((x) => x.id) };
  });

  const recon = require('./recon');
  const outcome = { auto_applied: 0, review: 0, unmatched: 0, errors: 0 };
  for (const pid of candidates) {
    try {
      const r = recon.processPayment(pid);
      outcome[r.outcome] = (outcome[r.outcome] || 0) + 1;
    }
    catch (e) { outcome.errors += 1; log.error('va backfill recon failed', { paymentId: pid, error: e.message }); }
  }
  return { ok: true, vaId, backfilled: candidates.length, recon: outcome };
}

function setVirtualAccountStatus(vaId, active, { userId = null, actorLabel = null } = {}) {
  const db = getDb();
  const va = db.prepare('SELECT * FROM virtual_accounts WHERE id = ?').get(vaId);
  if (!va) return { ok: false, errors: ['account not found'] };
  const status = active ? 'active' : 'inactive';
  if (va.status === status) return { ok: true, va };
  db.prepare('UPDATE virtual_accounts SET status = ? WHERE id = ?').run(status, vaId);
  audit({ actorType: userId ? 'user' : 'system', actorId: userId, actorLabel,
          action: active ? 'client.va_activate' : 'client.va_deactivate', entityType: 'client', entityId: va.client_id,
          before: { vaId, status: va.status }, after: { vaId, status } });
  return { ok: true, va: { ...va, status } };
}

module.exports = { addVirtualAccount, setVirtualAccountStatus, PROVIDERS };
