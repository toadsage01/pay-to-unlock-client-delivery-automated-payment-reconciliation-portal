'use strict';
// src/lib/audit.js — immutable audit trail writer.

const { getDb } = require('./db');
const { nowIso } = require('./util');

/**
 * Record an audit event. Fails the calling transaction on error (on purpose:
 * audit entries must not be silently dropped).
 */
function audit({ actorType = 'system', actorId = null, actorLabel = null, action,
                 entityType, entityId = null, before = null, after = null, ip = null }) {
  const db = getDb();
  db.prepare(`INSERT INTO audit_log (occurred_at, actor_type, actor_id, actor_label,
              action, entity_type, entity_id, before_json, after_json, ip)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(nowIso(), actorType, actorId, actorLabel, action, entityType, entityId,
         before ? JSON.stringify(before) : null,
         after ? JSON.stringify(after) : null, ip);
}

/** Fetch audit history for an entity (or global feed). */
function entityHistory(entityType, entityId, limit = 100) {
  const db = getDb();
  return db.prepare(`SELECT * FROM audit_log WHERE entity_type = ? AND entity_id = ?
                     ORDER BY id DESC LIMIT ?`).all(entityType, entityId, limit);
}

module.exports = { audit, entityHistory };
