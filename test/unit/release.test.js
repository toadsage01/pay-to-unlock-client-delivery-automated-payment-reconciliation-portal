'use strict';
// test/unit/release.test.js — client release automation: outbox semantics,
// ClickUp delivery against a local fake API, retries, dead-lettering,
// shadow mode, relock cancellation, redaction.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

// Env must be final before any src module loads (config reads it once).
const FAKE_PORT = 41000 + Math.floor(Math.random() * 5000);
process.env.CLICKUP_API_BASE = `http://127.0.0.1:${FAKE_PORT}`;
process.env.CLICKUP_API_TOKEN = 'pk_test_token';
process.env.CLICKUP_WORKSPACE_ID = '9001';
process.env.RELEASE_MODE = 'live';
require('../helpers');
const { freshDb } = require('../helpers');
const config = require('../../src/lib/config');
const { nowIso } = require('../../src/lib/util');

// ── Fake ClickUp ─────────────────────────────────────────────────────────────
const fake = {
  requests: [],
  // route handlers: (req, body) → [status, json]
  handlers: [],
  reset() { this.requests = []; this.handlers = []; },
  on(method, re, fn) { this.handlers.push({ method, re, fn }); },
};
let fakeServer;
test.before(async () => {
  fakeServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      fake.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const h = fake.handlers.find((x) => x.method === req.method && x.re.test(req.url));
      const [status, json] = h ? h.fn(req, body) : [404, { err: 'no handler', ECODE: 'TEST_404' }];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => fakeServer.listen(FAKE_PORT, '127.0.0.1', r));
});
test.after(() => fakeServer.close());

function okChannel(id = 'ch_acme') {
  fake.on('POST', /\/chat\/channels\/location$/, () => [201, { data: { id, name: 'Acme' } }]);
}
function okMessage() {
  let n = 0;
  fake.on('POST', /\/chat\/channels\/[^/]+\/messages$/, () => [201, { data: { id: `msg_${++n}` } }]);
}

// ── Fixtures ─────────────────────────────────────────────────────────────────
let db;
function seed() {
  db = freshDb();
  fake.reset();
  config.RELEASE_MODE = 'live';
  config.CLICKUP_SHADOW_CHANNEL_ID = '';
  const now = nowIso();
  db.prepare(`INSERT INTO clients (id, name, billing_currency, status, created_at, updated_at)
              VALUES (1,'Acme Studios','EUR','active',?,?)`).run(now, now);
  db.prepare(`INSERT INTO virtual_accounts (id, client_id, provider, currency, va_number, status, created_at)
              VALUES (1,1,'skydo','EUR','VA-ACME-EUR','active',?)`).run(now);
  db.prepare(`INSERT INTO invoices (id, invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
              VALUES (1,'INV-2026-00001',1,'EUR',450000,'sent','2026-12-20','2026-12-01',?,?)`).run(now, now);
  addDeliverable(1, 'Brand film — final [v3]', 1_288_490_189);
}
function addDeliverable(invoiceId, title, size = 1000) {
  const now = nowIso();
  const r = db.prepare(`INSERT INTO deliverables (invoice_id, title, kind, clean_path, file_size, status, created_at, updated_at)
              VALUES (?,?,?,?,?,'locked',?,?)`).run(invoiceId, title, 'video', '/nonexistent.mp4', size, now, now);
  return Number(r.lastInsertRowid);
}
function pay(amount = '4500.00', ref = 'INV-2026-00001', id = `p-${Math.random()}`) {
  const skydo = require('../../src/providers/skydo');
  const recon = require('../../src/lib/recon');
  const { paymentId } = skydo.insertPayment({
    provider: 'skydo', providerPaymentId: id, vaNumber: 'VA-ACME-EUR', amount: Math.round(Number(amount) * 100),
    currency: 'EUR', settledInr: null, fxRate: null, fee: null, payerName: 'Acme Studios GmbH',
    payerReference: ref, payerCountry: 'DE', paymentDate: '2026-12-10', firaRef: null, raw: {},
  });
  return recon.processPayment(paymentId);
}
const release = () => require('../../src/lib/release');
const rel = (id) => db.prepare('SELECT * FROM releases WHERE id = ?').get(id);
const releases = () => db.prepare('SELECT * FROM releases ORDER BY id').all();
function setChat(extra = {}) {
  const r = release().saveSettings(1, { destination: 'chat', location_type: 'list', location_id: '901234', ...extra });
  assert.ok(r.ok, JSON.stringify(r.errors));
  return r;
}
function makeDue(id) {
  db.prepare('UPDATE releases SET next_attempt_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('auto-applied payment queues exactly one release in the unlock transaction', () => {
  seed();
  const r = pay();
  assert.strictEqual(r.outcome, 'auto_applied');
  const rs = releases();
  assert.strictEqual(rs.length, 1);
  assert.strictEqual(rs[0].status, 'pending');
  assert.strictEqual(rs[0].trigger, 'auto');
  assert.strictEqual(rs[0].invoice_id, 1);
  const audits = db.prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'release.queued'`).get().c;
  assert.strictEqual(audits, 1);
});

test('live: resolves channel by location, posts signed link, stores no plaintext token', async () => {
  seed(); setChat(); okChannel(); okMessage();
  pay();
  const s = await release().dispatchDue();
  assert.strictEqual(s.sent, 1, JSON.stringify(s));
  const r = releases()[0];
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(r.target_id, 'ch_acme');
  assert.strictEqual(r.external_id, 'msg_1');
  assert.strictEqual(r.destination, 'chat');

  const [loc, msg] = fake.requests;
  assert.strictEqual(loc.url, '/api/v3/workspaces/9001/chat/channels/location');
  assert.deepStrictEqual(loc.body.location, { type: 'list', id: '901234' });
  assert.strictEqual(loc.headers.authorization, 'pk_test_token', 'personal token must be sent without Bearer');
  assert.strictEqual(msg.url, '/api/v3/workspaces/9001/chat/channels/ch_acme/messages');
  assert.strictEqual(msg.body.content_format, 'text/md');
  assert.match(msg.body.content, /Final files ready: INV-2026-00001/);
  assert.match(msg.body.content, /Brand film — final \\\[v3\\\]/, 'brackets in titles are escaped');
  assert.match(msg.body.content, /· 1\.2 GB/);

  // the posted link works
  const token = /\/download\/([^)\s]+)\)/.exec(msg.body.content)[1];
  const { verifyAssetLink } = require('../../src/lib/assets');
  assert.strictEqual(verifyAssetLink(token).ok, true);
  // ...and is nowhere in the DB
  const dump = JSON.stringify([
    db.prepare('SELECT * FROM releases').all(), db.prepare('SELECT * FROM audit_log').all(),
    db.prepare('SELECT * FROM release_items').all()]);
  assert.ok(!dump.includes(token), 'plaintext token leaked into the DB');
  assert.match(r.message_preview, /\/download\/…/);
  // channel cached for next time
  assert.strictEqual(release().getSettings(1).channel_id, 'ch_acme');
});

test('no destination → blocked; saving settings requeues it automatically', async () => {
  seed(); okChannel(); okMessage();
  pay();
  await release().dispatchDue();
  let r = releases()[0];
  assert.strictEqual(r.status, 'blocked');
  assert.match(r.last_error, /no ClickUp destination set for Acme Studios/);
  assert.strictEqual(fake.requests.length, 0);

  const saved = setChat();
  assert.strictEqual(saved.unblocked, 1);
  assert.strictEqual(rel(r.id).status, 'pending');
  await release().dispatchDue();
  assert.strictEqual(rel(r.id).status, 'sent');
});

test('client with automatic release disabled → skipped (left to finance)', async () => {
  seed(); setChat({ enabled: '0' });
  pay();
  await release().dispatchDue();
  assert.strictEqual(releases()[0].status, 'skipped');
  assert.strictEqual(fake.requests.length, 0);
});

test('5xx → failed with backoff and revoked links; next attempt succeeds', async () => {
  seed(); setChat({ channel_id: 'ch_acme' });
  let fail = true;
  fake.on('POST', /\/messages$/, () => (fail ? [503, { err: 'maintenance' }] : [201, { data: { id: 'm2' } }]));
  pay();
  await release().dispatchDue();
  let r = releases()[0];
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(r.attempts, 1);
  assert.ok(new Date(r.next_attempt_at) > new Date(), 'retry scheduled in the future');
  assert.match(r.last_error, /503/);
  const links1 = db.prepare('SELECT * FROM asset_links').all();
  assert.strictEqual(links1.length, 1);
  assert.strictEqual(links1[0].revoked, 1, 'links from a failed attempt are revoked');

  // not due yet → untouched
  await release().dispatchDue();
  assert.strictEqual(rel(r.id).attempts, 1);

  fail = false; makeDue(r.id);
  await release().dispatchDue();
  r = rel(r.id);
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(r.attempts, 2);
  const live = db.prepare('SELECT * FROM asset_links WHERE revoked = 0').all();
  assert.strictEqual(live.length, 1, 'exactly one live link after the retry');
});

test('401 → dead immediately (no retry storm); requeue gives fresh attempts', async () => {
  seed(); setChat({ channel_id: 'ch_acme' });
  fake.on('POST', /\/messages$/, () => [401, { err: 'Token invalid', ECODE: 'OAUTH_019' }]);
  pay();
  await release().dispatchDue();
  const r = releases()[0];
  assert.strictEqual(r.status, 'dead');
  assert.match(r.last_error, /401/);
  assert.strictEqual(r.next_attempt_at, null);

  fake.reset(); okMessage();
  release().requeue(r.id, { userId: null, actorLabel: 'finance@test' });
  assert.strictEqual(rel(r.id).status, 'pending');
  assert.strictEqual(rel(r.id).attempts, 0);
  await release().dispatchDue();
  assert.strictEqual(rel(r.id).status, 'sent');
});

test('max attempts exhausted → dead', async () => {
  seed(); setChat({ channel_id: 'ch_acme' });
  fake.on('POST', /\/messages$/, () => [500, { err: 'boom' }]);
  pay();
  const id = releases()[0].id;
  for (let i = 0; i < config.RELEASE_MAX_ATTEMPTS; i++) {
    makeDue(id);
    await release().dispatchDue();
  }
  assert.strictEqual(rel(id).status, 'dead');
  assert.strictEqual(rel(id).attempts, config.RELEASE_MAX_ATTEMPTS);
});

test('404 on a cached channel clears the cache and re-resolves on retry', async () => {
  seed(); setChat();
  db.prepare(`UPDATE release_settings SET channel_id = 'ch_deleted' WHERE client_id = 1`).run();
  okChannel('ch_new');
  fake.on('POST', /ch_deleted\/messages$/, () => [404, { err: 'Channel not found' }]);
  okMessage();
  pay();
  await release().dispatchDue();
  const r = releases()[0];
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(release().getSettings(1).channel_id, null);
  makeDue(r.id);
  await release().dispatchDue();
  assert.strictEqual(rel(r.id).status, 'sent');
  assert.strictEqual(rel(r.id).target_id, 'ch_new');
});

test('later unlocks fold into the open release; after sending, only new files go out', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  const d2 = addDeliverable(1, 'Cutdown 15s');
  pay(); // unlocks both deliverables in one go
  const { manualUnlock } = require('../../src/lib/unlock');
  assert.strictEqual(releases().length, 1);
  await release().dispatchDue();
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM release_items').get().c, 2);

  // a third file is attached and manually unlocked later
  const d3 = addDeliverable(1, 'Social 9:16');
  manualUnlock(d3, { userId: null, reason: 'late add', actorLabel: 'cbo@test' });
  const rs = releases();
  assert.strictEqual(rs.length, 2);
  assert.strictEqual(rs[1].trigger, 'manual');
  await release().dispatchDue();
  const items = db.prepare('SELECT deliverable_id FROM release_items WHERE release_id = ?').all(rs[1].id);
  assert.deepStrictEqual(items.map((i) => i.deliverable_id), [d3]);
  const last = fake.requests.at(-1).body.content;
  assert.match(last, /Social 9:16/);
  assert.ok(!last.includes('Cutdown 15s'));
  assert.ok(d2);
});

test('resend includes every unlocked file with fresh links', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  pay();
  await release().dispatchDue();
  const r = release().requestResend(1, { userId: null, actorLabel: 'finance@test' });
  assert.ok(r.queued);
  await release().dispatchDue();
  const resent = rel(r.releaseId);
  assert.strictEqual(resent.status, 'sent');
  assert.match(fake.requests.at(-1).body.content, /Fresh download links: INV-2026-00001/);
});

test('relock cancels a queued release and nothing is posted', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  pay();
  const { relock } = require('../../src/lib/unlock');
  relock(1, { reason: 'chargeback' });
  const r = releases()[0];
  assert.strictEqual(r.status, 'cancelled');
  assert.match(r.last_error, /chargeback/);
  await release().dispatchDue();
  assert.strictEqual(fake.requests.length, 0);
});

test('task-comment destination posts plain text to the v2 task endpoint', async () => {
  seed();
  assert.ok(release().saveSettings(1, { destination: 'task_comment', task_id: '86abc123' }).ok);
  fake.on('POST', /\/api\/v2\/task\/86abc123\/comment$/, () => [200, { id: '458', hist_id: 'x' }]);
  pay();
  await release().dispatchDue();
  const r = releases()[0];
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(r.external_id, '458');
  const c = fake.requests[0].body;
  assert.strictEqual(c.notify_all, true);
  assert.match(c.comment_text, /Brand film — final \\?\[?v3/);
  assert.match(c.comment_text, /: http:\/\/localhost:3000\/download\//, 'markdown links flattened to "title: url"');
  assert.ok(!c.comment_text.includes('**'));
});

test('shadow mode without a shadow channel: composed and logged, no links, no API calls', async () => {
  seed(); setChat();
  config.RELEASE_MODE = 'shadow';
  pay();
  await release().dispatchDue();
  const r = releases()[0];
  assert.strictEqual(r.status, 'shadowed');
  assert.strictEqual(r.mode, 'shadow');
  assert.strictEqual(r.destination, 'log_only');
  assert.match(r.message_preview, /Shadow mode — NOT sent to the client/);
  assert.match(r.message_preview, /list 901234 chat channel/);
  assert.strictEqual(fake.requests.length, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM asset_links').get().c, 0);
});

test('shadow mode with a shadow channel posts there, never to the client', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  config.RELEASE_MODE = 'shadow';
  config.CLICKUP_SHADOW_CHANNEL_ID = 'ch_finance_shadow';
  pay();
  await release().dispatchDue();
  assert.strictEqual(releases()[0].status, 'shadowed');
  assert.strictEqual(fake.requests.length, 1);
  assert.match(fake.requests[0].url, /ch_finance_shadow\/messages$/);
  assert.match(fake.requests[0].body.content, /^\*\*\[Shadow mode/);
});

test('shadowed releases do not count as delivered when going live', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  config.RELEASE_MODE = 'shadow';
  pay();
  await release().dispatchDue();
  config.RELEASE_MODE = 'live';
  const r = release().requestResend(1, { actorLabel: 'finance@test' });
  await release().dispatchDue();
  assert.strictEqual(rel(r.releaseId).status, 'sent');
});

test('RELEASE_MODE=off queues nothing', () => {
  seed();
  config.RELEASE_MODE = 'off';
  pay();
  assert.strictEqual(releases().length, 0);
  config.RELEASE_MODE = 'live';
});

test('a release interrupted mid-send is recovered and retried', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  pay();
  const id = releases()[0].id;
  db.prepare(`UPDATE releases SET status = 'sending', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
  await release().dispatchDue(); // recovers to failed (due now) and sends in the same run
  assert.strictEqual(rel(id).status, 'sent');
});

test('settings validation', () => {
  seed();
  const s = release();
  assert.strictEqual(s.saveSettings(1, { destination: 'chat' }).ok, false);
  assert.strictEqual(s.saveSettings(1, { destination: 'chat', location_id: '123' }).ok, false, 'type required');
  assert.strictEqual(s.saveSettings(1, { destination: 'task_comment' }).ok, false);
  assert.strictEqual(s.saveSettings(1, { destination: 'chat', channel_id: 'bad id!' }).ok, false);
  assert.strictEqual(s.saveSettings(1, { destination: 'chat', channel_id: 'c1', link_ttl_hours: '0' }).ok, false);
  assert.strictEqual(s.saveSettings(1, { destination: 'chat', channel_id: 'c1', link_ttl_hours: '72' }).ok, true);
  // changing the location drops a stale cached channel
  s.saveSettings(1, { destination: 'chat', location_type: 'list', location_id: 'L1' });
  db.prepare(`UPDATE release_settings SET channel_id = 'resolved_for_L1'`).run();
  s.saveSettings(1, { destination: 'chat', location_type: 'list', location_id: 'L2', channel_id: 'resolved_for_L1' });
  assert.strictEqual(s.getSettings(1).channel_id, null);
});

test('per-client link lifetime is honoured', async () => {
  seed(); setChat({ channel_id: 'ch_acme', link_ttl_hours: '48' }); okMessage();
  pay();
  await release().dispatchDue();
  const link = db.prepare('SELECT * FROM asset_links').get();
  const hours = (new Date(link.expires_at) - new Date(link.issued_at)) / 3600_000;
  assert.ok(Math.abs(hours - 48) < 0.01, `expected 48h, got ${hours}`);
});

test('backoff grows and is capped', () => {
  const { backoffMs } = release();
  assert.ok(backoffMs(1) >= 24_000 && backoffMs(1) <= 36_000);
  assert.ok(backoffMs(4) > backoffMs(1));
  assert.ok(backoffMs(40) <= 6 * 3600_000 * 1.2);
});

// ── Daily finance digest ─────────────────────────────────────────────────────

test('digest summarises what is waiting on finance', async () => {
  seed(); setChat({ channel_id: 'ch_acme' });
  fake.on('POST', /\/messages$/, () => [401, { err: 'nope' }]);
  pay(); // auto-applies, release dies on 401
  await release().dispatchDue();
  // an unmatched payment and an overdue invoice
  const now = nowIso();
  db.prepare(`INSERT INTO payments (provider, provider_payment_id, amount, currency, payment_date, received_at, status, source, created_at, updated_at)
              VALUES ('skydo','orph-1',12345,'USD','2026-12-01',?, 'orphan','csv_import',?,?)`).run(now, now, now);
  db.prepare(`INSERT INTO invoices (invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
              VALUES ('INV-2026-00009',1,'USD',99900,'sent','2026-01-01','2025-12-01',?,?)`).run(now, now);
  const { build } = require('../../src/lib/digest');
  const { markdown } = build();
  assert.match(markdown, /\*\*Finance digest — /);
  assert.match(markdown, /Unmatched payments:\*\* 1/);
  assert.match(markdown, /Client releases needing attention:\*\* 1 \(1 dead\)/);
  assert.match(markdown, /Overdue:\*\* 1 invoice\(s\) — \$999\.00/);
  assert.match(markdown, /1 matched automatically/);
});

test('digest with nothing pending says so', () => {
  seed();
  const { markdown } = require('../../src/lib/digest').build();
  assert.match(markdown, /No payments or client releases need attention/);
});

test('digest tick: disabled, too early, not configured, posts once per local day', async () => {
  seed();
  const digest = require('../../src/lib/digest');
  digest._resetForTest();
  const saved = { en: config.DIGEST_ENABLED, t: config.DIGEST_TIME, ch: config.CLICKUP_FINANCE_CHANNEL_ID };
  try {
    config.DIGEST_ENABLED = false;
    assert.strictEqual(await digest.tick(), 'disabled');
    config.DIGEST_ENABLED = true;
    config.DIGEST_TIME = '09:30';
    // 03:00 UTC = 08:30 IST → too early; 04:30 UTC = 10:00 IST → due
    assert.strictEqual(await digest.tick(new Date('2026-12-16T03:00:00Z')), 'too_early');
    config.CLICKUP_FINANCE_CHANNEL_ID = '';
    assert.strictEqual(await digest.tick(new Date('2026-12-16T04:30:00Z')), 'not_configured');
    assert.strictEqual(await digest.tick(new Date('2026-12-16T04:31:00Z')), 'backing_off');
    digest._resetForTest();
    config.CLICKUP_FINANCE_CHANNEL_ID = 'ch_fin';
    okMessage();
    assert.strictEqual(await digest.tick(new Date('2026-12-16T04:30:00Z')), 'posted');
    assert.match(fake.requests.at(-1).url, /ch_fin\/messages$/);
    assert.strictEqual(await digest.tick(new Date('2026-12-16T10:00:00Z')), 'already_sent');
    // next IST day (00:30 IST on the 17th is still before 09:30)
    assert.strictEqual(await digest.tick(new Date('2026-12-16T19:00:00Z')), 'too_early');
  } finally {
    config.DIGEST_ENABLED = saved.en; config.DIGEST_TIME = saved.t; config.CLICKUP_FINANCE_CHANNEL_ID = saved.ch;
  }
});

test('manual release on an unpaid invoice does not thank the client for a payment', async () => {
  seed(); setChat({ channel_id: 'ch_acme' }); okMessage();
  const { manualUnlock } = require('../../src/lib/unlock');
  const d = db.prepare('SELECT id FROM deliverables WHERE invoice_id = 1').get().id;
  manualUnlock(d, { userId: null, reason: 'milestone 1 release', actorLabel: 'cbo@test' });
  await release().dispatchDue();
  const content = fake.requests.at(-1).body.content;
  assert.match(content, /Final files ready: INV-2026-00001/);
  assert.ok(!/received your payment/.test(content));
});
