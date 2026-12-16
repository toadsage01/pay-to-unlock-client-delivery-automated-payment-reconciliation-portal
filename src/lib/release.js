'use strict';
// src/lib/release.js — client release automation (phase 1 of the roadmap in
// docs/INTEGRATIONS.md): once deliverables unlock, tell the client where to
// download them — in the ClickUp channel they already use — without anyone
// in finance/CBO copying links by hand.
//
//   unlock (recon tx) ──► releases row (outbox, same tx)
//                              │  dispatcher (interval / on demand)
//                              ▼
//        mint signed links ──► ClickUp chat message (or task comment)
//                              │
//               sent ◄─────────┴────► failed (backoff) ──► dead (needs a human)
//
// Guarantees
// - At-least-once delivery; one open release per invoice (unique index), so a
//   burst of unlocks for one invoice becomes one message.
// - Plain-text tokens never hit the DB: links are minted at send time, only
//   their hashes are stored (asset_links) and the stored preview is redacted.
//   A retry revokes the previous attempt's links and mints fresh ones.
// - RELEASE_MODE=shadow composes everything but never reaches the client, so
//   finance can run it beside the manual process before switching to live.

const config = require('./config');
const { getDb } = require('./db');
const { nowIso } = require('./util');
const { audit } = require('./audit');
const { createAssetLink } = require('./assets');
const clickup = require('../integrations/clickup');
const log = require('./logger');

const OPEN_STATUSES = ['pending', 'sending', 'failed', 'blocked'];
const STUCK_SENDING_MS = 10 * 60 * 1000;

// ── Settings ─────────────────────────────────────────────────────────────────

function getSettings(clientId) {
  return getDb().prepare('SELECT * FROM release_settings WHERE client_id = ?').get(clientId) || null;
}

/**
 * Validate + upsert a client's release destination. Returns { ok, errors }.
 * Inputs are raw form strings.
 */
function saveSettings(clientId, input, { userId = null, actorLabel = null } = {}) {
  const db = getDb();
  const errors = [];
  const destination = input.destination === 'task_comment' ? 'task_comment' : 'chat';
  const clean = (v) => {
    const t = String(v ?? '').trim();
    return t === '' ? null : t;
  };
  let locationType = clean(input.location_type);
  let locationId = clean(input.location_id);
  let channelId = clean(input.channel_id);
  const taskId = clean(input.task_id);
  const enabled = input.enabled === '0' || input.enabled === false || input.enabled === 'off' ? 0 : 1;
  let ttl = clean(input.link_ttl_hours);

  const idRe = /^[A-Za-z0-9_\-:.]{1,120}$/;
  if (locationType && !['space', 'folder', 'list'].includes(locationType)) errors.push('location type must be space, folder or list');
  for (const [label, v] of [['location id', locationId], ['channel id', channelId], ['task id', taskId]]) {
    if (v && !idRe.test(v)) errors.push(`${label} has unexpected characters`);
  }
  if (!locationId) locationType = null;
  if (destination === 'chat' && !locationId && !channelId) {
    errors.push('chat destination needs a Space/Folder/List id or a channel id');
  }
  if (destination === 'chat' && locationId && !locationType) errors.push('choose whether the location is a space, folder or list');
  if (destination === 'task_comment' && !taskId) errors.push('task-comment destination needs a task id');
  if (ttl !== null) {
    ttl = Number(ttl);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 2160) errors.push('link lifetime must be 1–2160 hours');
  }
  if (errors.length) return { ok: false, errors };

  const before = getSettings(clientId);
  // A changed location invalidates the cached channel — unless the user typed
  // a channel id explicitly in this same save.
  if (before && before.location_id !== locationId && clean(input.channel_id) === before.channel_id) {
    channelId = null;
  }
  // The form leaves the channel box empty when a location is set (the
  // resolved id is shown read-only); keep the cached id if nothing moved.
  if (!channelId && before && locationId && before.location_id === locationId && before.location_type === locationType) {
    channelId = before.channel_id;
  }
  const now = nowIso();
  db.prepare(`INSERT INTO release_settings (client_id, destination, location_type, location_id,
      channel_id, task_id, enabled, link_ttl_hours, updated_by_user_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(client_id) DO UPDATE SET destination = excluded.destination,
        location_type = excluded.location_type, location_id = excluded.location_id,
        channel_id = excluded.channel_id, task_id = excluded.task_id, enabled = excluded.enabled,
        link_ttl_hours = excluded.link_ttl_hours, updated_by_user_id = excluded.updated_by_user_id,
        updated_at = excluded.updated_at`)
    .run(clientId, destination, locationType, locationId, channelId, taskId, enabled, ttl, userId, now, now);
  const after = getSettings(clientId);
  audit({ actorType: userId ? 'user' : 'system', actorId: userId, actorLabel,
          action: 'release.settings_update', entityType: 'client', entityId: clientId,
          before: before ? pickSettings(before) : null, after: pickSettings(after) });
  // Releases that were waiting for exactly this setup go back in the queue.
  const unblocked = Number(db.prepare(`UPDATE releases SET status = 'pending', next_attempt_at = ?, updated_at = ?
      WHERE client_id = ? AND status = 'blocked'`).run(now, now, clientId).changes);
  return { ok: true, settings: after, unblocked };
}

function pickSettings(s) {
  return { destination: s.destination, locationType: s.location_type, locationId: s.location_id,
           channelId: s.channel_id, taskId: s.task_id, enabled: s.enabled, linkTtlHours: s.link_ttl_hours };
}

/** Resolve (and cache) the chat channel for a client without posting anything. */
async function verifyDestination(clientId, { userId = null, actorLabel = null } = {}) {
  const s = getSettings(clientId);
  if (!s) return { ok: false, error: 'no destination saved yet' };
  if (!clickup.isConfigured()) return { ok: false, error: 'ClickUp API is not configured (CLICKUP_API_TOKEN / CLICKUP_WORKSPACE_ID)' };
  if (s.destination === 'task_comment') {
    return { ok: true, note: 'task comments cannot be verified without posting; the first release will confirm it' };
  }
  if (!s.location_id) return { ok: true, channelId: s.channel_id, note: 'using the channel id as entered' };
  try {
    const channelId = await clickup.resolveLocationChannel({ type: s.location_type, id: s.location_id });
    getDb().prepare('UPDATE release_settings SET channel_id = ?, updated_at = ? WHERE client_id = ?')
      .run(channelId, nowIso(), clientId);
    audit({ actorType: userId ? 'user' : 'system', actorId: userId, actorLabel,
            action: 'release.destination_verified', entityType: 'client', entityId: clientId,
            after: { channelId } });
    return { ok: true, channelId };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── Outbox ───────────────────────────────────────────────────────────────────

/**
 * Queue a release for an invoice. Call inside the unlocking transaction.
 * Returns { queued, releaseId, existing }.
 */
function enqueueRelease(invoiceId, { trigger = 'auto', reason = null, userId = null } = {}) {
  if (config.RELEASE_MODE === 'off') return { queued: false, reason: 'release mode off' };
  const db = getDb();
  const open = db.prepare(`SELECT id FROM releases WHERE invoice_id = ? AND status IN
    (${OPEN_STATUSES.map(() => '?').join(',')})`).get(invoiceId, ...OPEN_STATUSES);
  if (open) return { queued: false, releaseId: open.id, existing: true };
  const inv = db.prepare('SELECT client_id FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv) throw new Error(`invoice ${invoiceId} not found`);
  const now = nowIso();
  const r = db.prepare(`INSERT INTO releases (invoice_id, client_id, trigger, reason, status,
      next_attempt_at, created_by_user_id, created_at, updated_at)
      VALUES (?,?,?,?,'pending',?,?,?,?)`)
    .run(invoiceId, inv.client_id, trigger, reason, now, userId, now, now);
  const releaseId = Number(r.lastInsertRowid);
  audit({ actorType: userId ? 'user' : 'system', actorId: userId,
          actorLabel: userId ? undefined : 'release-outbox',
          action: 'release.queued', entityType: 'invoice', entityId: invoiceId,
          after: { releaseId, trigger, reason } });
  return { queued: true, releaseId, existing: false };
}

/** Relock / reversal: nothing still waiting for this invoice may go out. */
function cancelOpenReleases(invoiceId, { reason = 'deliverables relocked', userId = null } = {}) {
  const db = getDb();
  const rows = db.prepare(`SELECT id FROM releases WHERE invoice_id = ? AND status IN ('pending','failed','blocked')`)
    .all(invoiceId);
  const now = nowIso();
  for (const { id } of rows) {
    db.prepare(`UPDATE releases SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ?`)
      .run(reason, now, id);
    audit({ actorType: userId ? 'user' : 'system', actorId: userId, action: 'release.cancelled',
            entityType: 'invoice', entityId: invoiceId, after: { releaseId: id, reason } });
  }
  return rows.length;
}

/** Human: put a failed/dead/blocked release back in the queue with fresh attempts. */
function requeue(releaseId, { userId, actorLabel } = {}) {
  const db = getDb();
  return db.tx(() => {
    const r = db.prepare('SELECT * FROM releases WHERE id = ?').get(releaseId);
    if (!r) throw Object.assign(new Error('release not found'), { statusCode: 404 });
    if (!['failed', 'dead', 'blocked'].includes(r.status)) {
      throw Object.assign(new Error(`release is ${r.status}; only failed, dead or blocked releases can be retried`), { statusCode: 409 });
    }
    // 'dead' isn't covered by the open-release unique index; make sure no
    // other open release exists before reopening this one.
    const other = db.prepare(`SELECT id FROM releases WHERE invoice_id = ? AND id != ? AND status IN
      (${OPEN_STATUSES.map(() => '?').join(',')})`).get(r.invoice_id, r.id, ...OPEN_STATUSES);
    if (other) throw Object.assign(new Error(`release #${other.id} is already queued for this invoice`), { statusCode: 409 });
    const now = nowIso();
    db.prepare(`UPDATE releases SET status = 'pending', attempts = 0, next_attempt_at = ?,
                updated_at = ? WHERE id = ?`).run(now, now, releaseId);
    audit({ actorType: 'user', actorId: userId, actorLabel, action: 'release.requeue',
            entityType: 'invoice', entityId: r.invoice_id,
            before: { status: r.status, attempts: r.attempts, lastError: r.last_error }, after: { releaseId } });
    return { ok: true, invoiceId: r.invoice_id };
  });
}

/** Human: send fresh links for everything unlocked on an invoice. */
function requestResend(invoiceId, { userId, actorLabel } = {}) {
  const db = getDb();
  const unlocked = db.prepare(`SELECT COUNT(*) c FROM deliverables WHERE invoice_id = ? AND status = 'unlocked'`)
    .get(invoiceId).c;
  if (!unlocked) throw Object.assign(new Error('nothing is unlocked on this invoice'), { statusCode: 409 });
  if (config.RELEASE_MODE === 'off') {
    throw Object.assign(new Error('release automation is off (RELEASE_MODE=off)'), { statusCode: 409 });
  }
  return db.tx(() => {
    const r = enqueueRelease(invoiceId, { trigger: 'resend', reason: `requested by ${actorLabel || 'staff'}`, userId });
    return r;
  });
}

// ── Dispatcher ───────────────────────────────────────────────────────────────

function backoffMs(attempt) {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 6 * 3600_000);
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.round(base + jitter);
}

let running = null;

/**
 * Deliver every due release. Safe to call concurrently (one run at a time;
 * later callers await the current run) and from multiple places (worker
 * interval, after a retry click).
 */
async function dispatchDue({ limit = 25 } = {}) {
  if (running) return running;
  running = (async () => {
    const db = getDb();
    const summary = { attempted: 0, sent: 0, shadowed: 0, failed: 0, dead: 0, blocked: 0, skipped: 0, cancelled: 0 };
    const nowMs = Date.now();
    // A process that died mid-send leaves rows in 'sending' — hand them back.
    db.prepare(`UPDATE releases SET status = 'failed', next_attempt_at = ?, updated_at = ?,
                last_error = 'interrupted while sending (process restart?) — retrying'
                WHERE status = 'sending' AND updated_at < ?`)
      .run(new Date(nowMs).toISOString(), new Date(nowMs).toISOString(),
           new Date(nowMs - STUCK_SENDING_MS).toISOString());
    const due = db.prepare(`SELECT id FROM releases WHERE status IN ('pending','failed')
                            AND next_attempt_at <= ? ORDER BY id LIMIT ?`)
      .all(new Date(nowMs).toISOString(), limit);
    for (const { id } of due) {
      const claimed = db.prepare(`UPDATE releases SET status = 'sending', updated_at = ?
                                  WHERE id = ? AND status IN ('pending','failed')`).run(nowIso(), id);
      if (Number(claimed.changes) !== 1) continue;
      summary.attempted += 1;
      try {
        const outcome = await dispatchOne(id);
        summary[outcome] = (summary[outcome] || 0) + 1;
      } catch (e) {
        // dispatchOne records its own failures; this is a last-resort guard.
        log.error('release dispatch crashed', { releaseId: id, error: e.message });
        markFailure(id, e);
        summary.failed += 1;
      }
    }
    return summary;
  })();
  try { return await running; } finally { running = null; }
}

/** Deliver one claimed ('sending') release. Returns the final status. */
async function dispatchOne(releaseId) {
  const db = getDb();
  const rel = db.prepare('SELECT * FROM releases WHERE id = ?').get(releaseId);
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(rel.invoice_id);
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(rel.client_id);
  const settings = getSettings(rel.client_id);
  const mode = config.RELEASE_MODE;

  if (mode === 'off') return finish(rel, 'cancelled', { error: 'release mode switched off before sending' });

  // What to include: unlocked deliverables, minus those already delivered to
  // the client by an earlier sent release (unless this is an explicit resend).
  let dels = db.prepare(`SELECT * FROM deliverables WHERE invoice_id = ? AND status = 'unlocked' ORDER BY id`)
    .all(inv.id);
  if (!dels.length) return finish(rel, 'cancelled', { error: 'no unlocked deliverables (relocked?)' });
  if (rel.trigger !== 'resend') {
    const already = new Set(db.prepare(`SELECT ri.deliverable_id FROM release_items ri
      JOIN releases r ON r.id = ri.release_id WHERE r.invoice_id = ? AND r.status = 'sent'`)
      .all(inv.id).map((x) => x.deliverable_id));
    dels = dels.filter((d) => !already.has(d.id));
    if (!dels.length) return finish(rel, 'skipped', { error: 'every unlocked file was already sent; use "Resend fresh links" to send again' });
  }

  // Where would/does it go?
  let destination, targetDesc;
  if (mode === 'live') {
    if (!settings) {
      return finish(rel, 'blocked', { error: `no ClickUp destination set for ${client.name} — add one on the client page and it goes out as soon as it's saved` });
    }
    if (!settings.enabled) {
      return finish(rel, 'skipped', { error: `automatic release is turned off for ${client.name}; send the files manually` });
    }
    if (!clickup.isConfigured()) {
      return finish(rel, 'blocked', { error: 'ClickUp API is not configured (CLICKUP_API_TOKEN / CLICKUP_WORKSPACE_ID)' });
    }
    destination = settings.destination;
  } else {
    destination = clickup.isConfigured() && config.CLICKUP_SHADOW_CHANNEL_ID ? 'shadow_chat' : 'log_only';
  }
  targetDesc = describeTarget(settings);

  const ttlHours = (settings && settings.link_ttl_hours) || config.RELEASE_LINK_TTL_HOURS;
  const mintLinks = destination !== 'log_only';

  // Mint fresh links (revoking any from a previous attempt) in one tx.
  const minted = db.tx(() => {
    const prev = db.prepare('SELECT asset_link_id FROM release_items WHERE release_id = ? AND asset_link_id IS NOT NULL')
      .all(rel.id);
    for (const p of prev) db.prepare('UPDATE asset_links SET revoked = 1 WHERE id = ?').run(p.asset_link_id);
    db.prepare('DELETE FROM release_items WHERE release_id = ?').run(rel.id);
    const out = [];
    for (const d of dels) {
      let link = null;
      if (mintLinks) {
        link = createAssetLink(d.id, { ttlSeconds: ttlHours * 3600,
          maxDownloads: config.RELEASE_LINK_MAX_DOWNLOADS || null });
      }
      db.prepare('INSERT INTO release_items (release_id, deliverable_id, asset_link_id, created_at) VALUES (?,?,?,?)')
        .run(rel.id, d.id, link ? link.linkId : null, nowIso());
      out.push({ deliverable: d, link });
    }
    return out;
  });

  const expiresAt = minted.find((m) => m.link)?.link.expiresAt
    || new Date(Date.now() + ttlHours * 3600_000).toISOString();
  const message = composeMessage({ invoice: inv, client, items: minted, expiresAt,
    resend: rel.trigger === 'resend', paid: ['paid', 'overpaid'].includes(inv.status) });
  const preview = mode === 'shadow'
    ? `${shadowHeader(client, targetDesc, settings, rel)}\n\n${message.redacted}`
    : message.redacted;

  if (destination === 'log_only') {
    return finish(rel, 'shadowed', { mode, destination, preview, expiresAt: null });
  }

  try {
    let targetId, externalId;
    if (destination === 'shadow_chat') {
      targetId = config.CLICKUP_SHADOW_CHANNEL_ID;
      externalId = await clickup.postChatMessage(targetId,
        `${shadowHeader(client, targetDesc, settings, rel)}\n\n${message.full}`);
    } else if (destination === 'task_comment') {
      targetId = settings.task_id;
      externalId = await clickup.postTaskComment(targetId, clickup.mdToPlain(message.full));
    } else {
      targetId = settings.channel_id;
      if (!targetId) {
        targetId = await clickup.resolveLocationChannel({ type: settings.location_type, id: settings.location_id });
        db.prepare('UPDATE release_settings SET channel_id = ?, updated_at = ? WHERE client_id = ?')
          .run(targetId, nowIso(), client.id);
      }
      try {
        externalId = await clickup.postChatMessage(targetId, message.full);
      } catch (e) {
        if (e.staleTarget && settings.location_id) {
          // Cached channel vanished: forget it so the retry re-resolves.
          db.prepare('UPDATE release_settings SET channel_id = NULL, updated_at = ? WHERE client_id = ?')
            .run(nowIso(), client.id);
          e.retryable = true;
          e.message += ' — cached channel cleared, will re-resolve from the location';
        }
        throw e;
      }
    }
    return finish(rel, mode === 'live' ? 'sent' : 'shadowed',
      { mode, destination, preview, expiresAt, targetId, externalId });
  } catch (e) {
    // Links from a failed attempt never reached anyone — revoke them.
    for (const m of minted) if (m.link) db.prepare('UPDATE asset_links SET revoked = 1 WHERE id = ?').run(m.link.linkId);
    return markFailure(rel.id, e, { mode, destination, preview });
  }
}

function markFailure(releaseId, e, extra = {}) {
  const db = getDb();
  const rel = db.prepare('SELECT * FROM releases WHERE id = ?').get(releaseId);
  const attempts = rel.attempts + 1;
  const retryable = e.retryable !== false && attempts < config.RELEASE_MAX_ATTEMPTS;
  const status = retryable ? 'failed' : 'dead';
  const now = Date.now();
  db.prepare(`UPDATE releases SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?,
              mode = COALESCE(?, mode), destination = COALESCE(?, destination),
              message_preview = COALESCE(?, message_preview), updated_at = ? WHERE id = ?`)
    .run(status, attempts, String(e.message).slice(0, 1000),
         retryable ? new Date(now + backoffMs(attempts)).toISOString() : null,
         extra.mode || null, extra.destination || null, extra.preview || null,
         new Date(now).toISOString(), releaseId);
  audit({ actorType: 'system', actorLabel: 'release-dispatcher',
          action: status === 'dead' ? 'release.dead' : 'release.failed',
          entityType: 'invoice', entityId: rel.invoice_id,
          after: { releaseId, attempts, error: String(e.message).slice(0, 300) } });
  log[status === 'dead' ? 'error' : 'warn']('release attempt failed',
    { releaseId, attempts, status, error: e.message });
  return status;
}

function finish(rel, status, { mode = null, destination = null, preview = null, expiresAt = null,
                               targetId = null, externalId = null, error = null } = {}) {
  const db = getDb();
  const now = nowIso();
  const delivered = status === 'sent' || status === 'shadowed';
  db.prepare(`UPDATE releases SET status = ?, mode = COALESCE(?, mode), destination = COALESCE(?, destination),
              target_id = ?, external_id = ?, message_preview = COALESCE(?, message_preview),
              link_expires_at = ?, attempts = attempts + ?, last_error = ?, next_attempt_at = NULL,
              sent_at = ?, updated_at = ? WHERE id = ?`)
    .run(status, mode, destination, targetId, externalId, preview, expiresAt,
         delivered ? 1 : 0, error, delivered ? now : null, now, rel.id);
  audit({ actorType: 'system', actorLabel: 'release-dispatcher', action: `release.${status}`,
          entityType: 'invoice', entityId: rel.invoice_id,
          after: { releaseId: rel.id, mode, destination, targetId, externalId, note: error } });
  if (status === 'blocked') log.warn('release blocked', { releaseId: rel.id, reason: error });
  return status;
}

// ── Message ──────────────────────────────────────────────────────────────────

function fmtBytes(n) {
  if (!n) return null;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

function fmtUtc(iso) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
  return `${date}, ${time} UTC`;
}

/** Escape characters that would break a markdown link label. */
function mdLabel(s) { return String(s).replace(/([\\[\]])/g, '\\$1').replace(/\s+/g, ' ').trim(); }

/** Returns { full, redacted } markdown. */
function composeMessage({ invoice, client, items, expiresAt, resend = false, paid = true }) {
  const greeting = client.name ? `Hi ${client.name}` : 'Hi';
  const lines = (redact) => items.map(({ deliverable: d, link }) => {
    const size = fmtBytes(d.file_size);
    const url = link
      ? (redact ? `${config.BASE_URL}/download/…` : `${config.BASE_URL}/download/${link.token}`)
      : '(link minted at send time)';
    return `- [${mdLabel(d.title)}](${url})${size ? ` · ${size}` : ''}`;
  }).join('\n');
  const head = resend
    ? `**Fresh download links: ${invoice.invoice_no}**\n\n${greeting}, here are new links for your final files:`
    : paid
      ? `**Final files ready: ${invoice.invoice_no}**\n\n${greeting}, we've received your payment — thank you. Your final, un-watermarked files are ready to download:`
      // Manual release (milestone, out-of-band payment): don't claim a payment we haven't seen.
      : `**Final files ready: ${invoice.invoice_no}**\n\n${greeting}, your final, un-watermarked files are ready to download:`;
  const tail = `Links expire ${fmtUtc(expiresAt)}. If a link has expired, reply here and we'll send a fresh one.`;
  return {
    full: `${head}\n\n${lines(false)}\n\n${tail}`,
    redacted: `${head}\n\n${lines(true)}\n\n${tail}`,
  };
}

function describeTarget(settings) {
  if (!settings) return 'no destination configured';
  if (!settings.enabled) return 'automatic release disabled for this client';
  if (settings.destination === 'task_comment') return `task ${settings.task_id} (comment)`;
  if (settings.location_id) return `${settings.location_type} ${settings.location_id} chat channel`;
  return `chat channel ${settings.channel_id}`;
}

function shadowHeader(client, targetDesc, settings, rel) {
  return `**[Shadow mode — NOT sent to the client]** release #${rel.id} for ${client.name} would go to: ${targetDesc}.`;
}

// ── Worker ───────────────────────────────────────────────────────────────────

let timer = null;
function startWorker() {
  if (timer || config.isTest()) return;
  const tick = () => dispatchDue().catch((e) => log.error('release worker tick failed', { error: e.message }));
  // Blocked releases may have been waiting on config that this boot fixed
  // (e.g. CLICKUP_API_TOKEN added); give them one more look.
  getDb().prepare(`UPDATE releases SET status = 'pending', next_attempt_at = ?, updated_at = ?
                   WHERE status = 'blocked'`).run(nowIso(), nowIso());
  timer = setInterval(tick, Math.max(5, config.RELEASE_POLL_SECONDS) * 1000);
  timer.unref();
  setImmediate(tick);
  log.info('release worker started', { mode: config.RELEASE_MODE, pollSeconds: config.RELEASE_POLL_SECONDS,
                                       clickup: clickup.isConfigured() });
}
function stopWorker() { if (timer) { clearInterval(timer); timer = null; } }

// ── Queries for UI ───────────────────────────────────────────────────────────

const STATUS_BADGE = {
  pending: 'neutral', sending: 'neutral', sent: 'good', shadowed: 'neutral', blocked: 'warn',
  failed: 'warn', dead: 'bad', cancelled: 'neutral', skipped: 'neutral',
};

function releasesForInvoice(invoiceId) {
  return getDb().prepare('SELECT * FROM releases WHERE invoice_id = ? ORDER BY id DESC').all(invoiceId);
}

function attentionCount() {
  return getDb().prepare(`SELECT COUNT(*) c FROM releases WHERE status IN ('blocked','dead','failed')`).get().c;
}

module.exports = {
  getSettings, saveSettings, verifyDestination,
  enqueueRelease, cancelOpenReleases, requeue, requestResend,
  dispatchDue, composeMessage, backoffMs, startWorker, stopWorker,
  releasesForInvoice, attentionCount, describeTarget, STATUS_BADGE, fmtBytes, fmtUtc,
};
