'use strict';
// src/lib/unlock.js — pay-to-unlock core: deliverable state machine.
//
// locked → unlocked when invoice fully paid/overpaid (auto) or by an
// authorised human. Every transition audited. Clean assets are served only
// through short-lived signed links (see assets.js).

const { getDb } = require('./db');
const { nowIso } = require('./util');
const { audit } = require('./audit');
const log = require('./logger');
// Lazy: release.js → assets.js → … keeps unlock.js loadable on its own.
const release = () => require('./release');

/**
 * Unlock all deliverables for a paid invoice (idempotent).
 * Returns list of deliverable ids unlocked now (empty if already unlocked).
 */
function deliverUnlock(invoiceId, { reason = 'invoice_paid', auto = true, userId = null } = {}) {
  const db = getDb();
  const now = nowIso();
  const newlyUnlocked = [];

  const dels = db.prepare('SELECT * FROM deliverables WHERE invoice_id = ?').all(invoiceId);
  for (const d of dels) {
    if (d.status === 'unlocked') continue;
    db.prepare(`UPDATE deliverables SET status = 'unlocked', updated_at = ? WHERE id = ? AND status = 'locked'`)
      .run(now, d.id);
    db.prepare(`INSERT INTO unlocks (deliverable_id, invoice_id, client_id, unlocked_by,
                unlocked_by_user_id, reason, unlocked_at)
                VALUES (?,?,?,?,?,?,?)`)
      .run(d.id, invoiceId, invoiceClientId(invoiceId), auto ? 'system' : 'human', userId, reason, now);
    newlyUnlocked.push(d.id);
    audit({ actorType: auto ? 'system' : 'user', actorId: userId || null,
            actorLabel: auto ? 'recon-engine' : undefined,
            action: 'deliverable.unlock', entityType: 'deliverable', entityId: d.id,
            before: { status: 'locked' }, after: { status: 'unlocked', reason } });
    log.info('deliverable unlocked', { deliverableId: d.id, invoiceId, reason, auto });
  }
  // Outbox row in the caller's transaction (applyMatch runs inside one), so
  // the client announcement commits or rolls back together with the unlock.
  if (newlyUnlocked.length) {
    release().enqueueRelease(invoiceId, { trigger: auto ? 'auto' : 'manual', reason, userId });
  }
  return newlyUnlocked;
}

function invoiceClientId(invoiceId) {
  const inv = getDb().prepare('SELECT client_id FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv) throw new Error(`invoice ${invoiceId} not found`);
  return inv.client_id;
}

/** Manual unlock by an authorised user (with reason; audited). */
function manualUnlock(deliverableId, { userId, reason, actorLabel }) {
  const db = getDb();
  return db.tx(() => {
    const d = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(deliverableId);
    if (!d) throw new Error('deliverable not found');
    if (d.status === 'unlocked') return { ok: true, already: true };
    const now = nowIso();
    db.prepare(`UPDATE deliverables SET status = 'unlocked', updated_at = ? WHERE id = ?`).run(now, deliverableId);
    db.prepare(`INSERT INTO unlocks (deliverable_id, invoice_id, client_id, unlocked_by,
                unlocked_by_user_id, reason, unlocked_at) VALUES (?,?,?,?,?,?,?)`)
      .run(d.id, d.invoice_id, invoiceClientId(d.invoice_id), 'human', userId, reason || 'manual', now);
    audit({ actorType: 'user', actorId: userId, actorLabel: actorLabel || `user:${userId}`,
            action: 'deliverable.manual_unlock', entityType: 'deliverable', entityId: deliverableId,
            before: { status: 'locked' }, after: { status: 'unlocked', reason } });
    // A manual unlock is a deliberate release decision: announce it too.
    release().enqueueRelease(d.invoice_id, { trigger: 'manual', reason: reason || 'manual', userId });
    return { ok: true };
  });
}

/** Re-lock (e.g. payment reversed) — also revokes links. */
function relock(invoiceId, { userId = null, reason } = {}) {
  const db = getDb();
  const now = nowIso();
  const dels = db.prepare(`SELECT * FROM deliverables WHERE invoice_id = ? AND status = 'unlocked'`).all(invoiceId);
  for (const d of dels) {
    db.prepare('UPDATE deliverables SET status = ?, updated_at = ? WHERE id = ?').run('locked', now, d.id);
    db.prepare('UPDATE asset_links SET revoked = 1 WHERE deliverable_id = ?').run(d.id);
    audit({ actorType: userId ? 'user' : 'system', actorId: userId, action: 'deliverable.relock',
            entityType: 'deliverable', entityId: d.id,
            before: { status: 'unlocked' }, after: { status: 'locked', reason } });
  }
  release().cancelOpenReleases(invoiceId, { reason: reason || 'deliverables relocked', userId });
  return dels.length;
}

module.exports = { deliverUnlock, manualUnlock, relock };
