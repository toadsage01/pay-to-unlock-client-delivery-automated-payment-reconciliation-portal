'use strict';
// src/lib/digest.js — the daily "what needs finance today" message, posted to
// an internal ClickUp channel so nobody has to open the portal to find out
// whether anything is waiting on them.

const config = require('./config');
const { getDb } = require('./db');
const { fmtMoney, nowIso } = require('./util');
const clickup = require('../integrations/clickup');
const { audit } = require('./audit');
const log = require('./logger');

function byCurrency(rows) {
  return rows.length ? rows.map((r) => fmtMoney(r.v, r.currency)).join(' · ') : '—';
}

function localDate(d = new Date(), tz = config.DIGEST_TZ) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function localHm(d = new Date(), tz = config.DIGEST_TZ) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

/** Gather numbers. Pure read. */
function collect(now = new Date()) {
  const db = getDb();
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const today = now.toISOString().slice(0, 10);
  return {
    review: db.prepare(`SELECT COUNT(*) c, MIN(received_at) oldest FROM payments WHERE status = 'review'`).get(),
    orphan: db.prepare(`SELECT COUNT(*) c FROM payments WHERE status = 'orphan'`).get().c,
    releases: db.prepare(`SELECT status, COUNT(*) c FROM releases WHERE status IN ('blocked','dead','failed') GROUP BY status`).all(),
    overdue: db.prepare(`SELECT currency, COUNT(*) c, SUM(amount_due - amount_settled) v FROM invoices
      WHERE status IN ('sent','partially_paid') AND due_date < ? GROUP BY currency ORDER BY currency`).all(today),
    received: db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(settled_inr),0) inr FROM payments WHERE received_at >= ?`).get(since),
    auto: db.prepare(`SELECT COUNT(*) c FROM allocations WHERE auto_applied = 1 AND decided_at >= ?`).get(since).c,
    human: db.prepare(`SELECT COUNT(*) c FROM allocations WHERE auto_applied = 0 AND decided_at >= ?`).get(since).c,
    released: db.prepare(`SELECT COUNT(*) c FROM releases WHERE status = 'sent' AND sent_at >= ?`).get(since).c,
    shadowed: db.prepare(`SELECT COUNT(*) c FROM releases WHERE status = 'shadowed' AND sent_at >= ?`).get(since).c,
  };
}

/** Markdown digest. */
function build(now = new Date()) {
  const d = collect(now);
  const u = (p) => `${config.BASE_URL}${p}`;
  const ageDays = d.review.oldest ? Math.floor((now - new Date(d.review.oldest)) / 86_400_000) : 0;
  const relTotal = d.releases.reduce((a, r) => a + r.c, 0);
  const overdueCount = d.overdue.reduce((a, r) => a + r.c, 0);
  const nothing = !d.review.c && !d.orphan && !relTotal;
  const dateLabel = new Intl.DateTimeFormat('en-GB', { timeZone: config.DIGEST_TZ, day: '2-digit', month: 'short', year: 'numeric' }).format(now);

  const lines = [`**Finance digest — ${dateLabel}**`, ''];
  if (nothing) lines.push('No payments or client releases need attention. ✅');
  if (d.review.c) lines.push(`- **Review queue:** ${d.review.c} payment(s)${ageDays ? `, oldest ${ageDays} day(s)` : ''} → [open](${u('/review')})`);
  if (d.orphan) lines.push(`- **Unmatched payments:** ${d.orphan} → [open](${u('/review')})`);
  if (relTotal) {
    const parts = d.releases.map((r) => `${r.c} ${r.status}`).join(', ');
    lines.push(`- **Client releases needing attention:** ${relTotal} (${parts}) → [open](${u('/releases')})`);
  }
  if (overdueCount) lines.push(`- **Overdue:** ${overdueCount} invoice(s) — ${byCurrency(d.overdue)} → [open](${u('/invoices')})`);
  lines.push('', `_Last 24h:_ ${d.received.c} payment(s) in${d.received.inr ? ` (${fmtMoney(d.received.inr, 'INR')} settled)` : ''}; `
    + `${d.auto} matched automatically, ${d.human} by hand; `
    + `${d.released} release(s) sent to clients${d.shadowed ? `, ${d.shadowed} shadowed` : ''}.`);
  return { markdown: lines.join('\n'), data: d };
}

/** Post the digest. Returns { posted, markdown, reason? }. */
async function post({ userId = null, actorLabel = null } = {}) {
  const { markdown } = build();
  if (!config.CLICKUP_FINANCE_CHANNEL_ID || !clickup.isConfigured()) {
    return { posted: false, markdown, reason: 'not_configured' };
  }
  const id = await clickup.postChatMessage(config.CLICKUP_FINANCE_CHANNEL_ID, markdown);
  audit({ actorType: userId ? 'user' : 'system', actorId: userId, actorLabel: actorLabel || 'digest',
          action: 'digest.posted', entityType: 'system', entityId: null, after: { messageId: id } });
  return { posted: true, markdown, messageId: id };
}

// ── Daily trigger (called every minute by scheduler.js) ──────────────────────

const RETRY_MS = 15 * 60_000;
let lastFailureAt = 0;

async function tick(now = new Date()) {
  if (!config.DIGEST_ENABLED) return 'disabled';
  const db = getDb();
  const today = localDate(now);
  const last = db.prepare(`SELECT value FROM meta WHERE key = 'digest_last_date'`).get();
  if (last && last.value === today) return 'already_sent';
  if (localHm(now) < config.DIGEST_TIME) return 'too_early';
  if (Date.now() - lastFailureAt < RETRY_MS) return 'backing_off';
  try {
    const r = await post();
    if (!r.posted) {
      lastFailureAt = Date.now();
      log.warn('digest not posted', { reason: r.reason });
      return r.reason;
    }
    db.prepare(`INSERT INTO meta (key, value) VALUES ('digest_last_date', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(today);
    log.info('digest posted', { date: today, at: nowIso() });
    return 'posted';
  } catch (e) {
    lastFailureAt = Date.now();
    log.error('digest post failed', { error: e.message });
    return 'error';
  }
}

function _resetForTest() { lastFailureAt = 0; }

module.exports = { build, collect, post, tick, localDate, localHm, _resetForTest };
