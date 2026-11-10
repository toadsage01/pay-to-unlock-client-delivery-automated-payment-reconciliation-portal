'use strict';
// test/integration/e2e.test.js — full HTTP-level end-to-end tests.
// Boots a real server on an ephemeral port against a fresh DB, then:
//   • webhook security (signature, timestamp, duplicate, unknown provider)
//   • full happy path: invoice → upload → locked preview → pay → unlock → download
//   • CSRF enforcement, RBAC, login lockout
//   • CSV import (Skydo + Infinity formats)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = 'data/test-e2e.db';
process.env.UPLOAD_DIR = 'uploads-test';
process.env.ASSET_DIR = 'assets-test';
process.env.LOG_FILE = 'logs/test-e2e.log';

const ROOT = path.resolve(__dirname, '..', '..');
const TEST_DB = path.join(ROOT, 'data', 'test-e2e.db');

// CRITICAL ORDERING: env vars must be final BEFORE any src module is
// required (config loads once, at first require). We use a random high
// port; if it's taken, tests fail loudly and a rerun picks a new one.
process.env.PORT = String(20000 + Math.floor(Math.random() * 20000));
process.env.BOOTSTRAP_ADMIN_EMAIL = 'admin@e2e.test';
process.env.BOOTSTRAP_ADMIN_PASSWORD = 'Admin#E2E123';

// CRITICAL: delete the test DB BEFORE any src module (incl. server.js) is
// required — otherwise the server opens the old file and we get a split
// brain between the server's handle and the test's fresh DB.
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

let server, port = Number(process.env.PORT), db;
const { signWebhook } = require('../helpers');

function resetDb() {
  const { resetDbForTest } = require('../../src/lib/db');
  resetDbForTest();
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  return require('../../src/lib/db').getDb();
}

test.before(async () => {
  server = require('../../src/server.js');
  db = require('../../src/lib/db').getDb();
  await new Promise((res) => {
    const t = setInterval(() => {
      if (server.server.listening) { clearInterval(t); res(); }
    }, 50);
  });
});

test.after(() => {
  server.server.close();
});

// ── helpers ──────────────────────────────────────────────────────────────────

const BASE = () => `http://127.0.0.1:${port}`;
const { KEYS } = require('../../src/lib/crypto');

async function http(path, opts = {}) {
  const r = await fetch(BASE() + path, { redirect: 'manual', ...opts });
  return r;
}

function makeUser(email, role, clientId = null) {
  const { hashPassword } = require('../../src/lib/auth');
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return existing.id;
  const r = db.prepare(`INSERT INTO users (email, name, role, client_id, password_hash, status, created_at, updated_at)
              VALUES (?,?,?,?,?,'active',?,?)`)
    .run(email, email.split('@')[0], role, clientId, hashPassword('Pass#E2E1'), now, now);
  return Number(r.lastInsertRowid);
}

function makeClient(name, ccy) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM clients WHERE name = ?').get(name);
  if (existing) return existing.id;
  const r = db.prepare(`INSERT INTO clients (name, billing_currency, status, created_at, updated_at)
    VALUES (?,?, 'active', ?, ?)`).run(name, ccy, now, now);
  return Number(r.lastInsertRowid);
}

function makeInvoice(clientId, ccy, amountMinor, invoiceNo) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM invoices WHERE invoice_no = ?').get(invoiceNo);
  if (existing) return existing.id;
  const r = db.prepare(`INSERT INTO invoices (invoice_no, client_id, currency, amount_due, status,
    due_date, issued_at, created_at, updated_at) VALUES (?,?,?,?, 'sent','2026-12-01','2026-11-01',?,?)`)
    .run(invoiceNo, clientId, ccy, amountMinor, now, now);
  return Number(r.lastInsertRowid);
}

function makeVa(clientId, provider, ccy, number) {
  const now = new Date().toISOString();
  const existing = db.prepare(`SELECT id FROM virtual_accounts WHERE provider=? AND va_number=? AND currency=?`)
    .get(provider, number, ccy);
  if (existing) return existing.id;
  const r = db.prepare(`INSERT INTO virtual_accounts (client_id, provider, currency, va_number, status, created_at)
    VALUES (?,?,?,?,'active',?)`).run(clientId, provider, ccy, number, now);
  return Number(r.lastInsertRowid);
}

async function login(email, password = 'Pass#E2E1') {
  const r = await http('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}`,
  });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return cookie;
}

async function getCsrf(cookie, pathName = '/dashboard') {
  const r = await http(pathName, { headers: { Cookie: cookie } });
  const html = await r.text();
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  return m ? m[1] : null;
}

function webhookBody(data, eventId = `evt-${Math.random().toString(36).slice(2)}`) {
  const body = JSON.stringify({ type: 'payment.credited', event_id: eventId, data });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signWebhook(KEYS.webhook, ts, body);
  return { body, ts, sig, eventId };
}

async function postWebhook(provider, { body, ts, sig, eventId }) {
  return http(`/webhooks/${provider}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Portal-Signature': sig,
      'X-Portal-Timestamp': ts,
      'X-Portal-Event-Id': eventId,
    },
    body,
  });
}

// ── webhook security ─────────────────────────────────────────────────────────

test('webhook: unknown provider → 404', async () => {
  const { body, ts, sig, eventId } = webhookBody({ amount: '10.00', currency: 'USD', payment_date: '2026-11-10', va_number: 'X' });
  const r = await http('/webhooks/nonexistent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Portal-Signature': sig, 'X-Portal-Timestamp': ts, 'X-Portal-Event-Id': eventId },
    body,
  });
  assert.strictEqual(r.status, 404);
});

test('webhook: bad signature → 401, nothing ingested', async () => {
  const { body, ts, eventId } = webhookBody({ amount: '10.00', currency: 'USD', payment_date: '2026-11-10', payer_name: 'X' });
  const r = await postWebhook('skydo', { body, ts, sig: 'deadbeef'.repeat(8), eventId });
  assert.strictEqual(r.status, 401);
  const j = await r.json();
  assert.match(JSON.stringify(j), /signature mismatch/);
});

test('webhook: stale timestamp → 401 (replay guard)', async () => {
  const { body, sig, eventId } = webhookBody({ amount: '10.00', currency: 'USD', payment_date: '2026-11-10', payer_name: 'X' });
  const stale = String(Math.floor(Date.now() / 1000) - 9999);
  const r = await postWebhook('skydo', { body, ts: stale, sig, eventId });
  assert.strictEqual(r.status, 401);
});

test('webhook: valid + duplicate event-id → first 201, second duplicate', async () => {
  const clientId = makeClient('DupTest', 'USD');
  makeInvoice(clientId, 'USD', 50000, 'INV-2026-90001');
  const { body, ts, sig, eventId } = webhookBody({
    payment_id: 'DUP-1', va_number: null, amount: '500.00', currency: 'USD',
    payer_reference: 'INV-2026-90001', payer_name: 'DupTest', payment_date: '2026-11-10',
  });
  const r1 = await postWebhook('skydo', { body, ts, sig, eventId });
  assert.strictEqual(r1.status, 201);
  const j1 = await r1.json();
  assert.strictEqual(j1.recon, 'auto_applied');
  const r2 = await postWebhook('skydo', { body, ts, sig, eventId });
  assert.strictEqual(r2.status, 200);
  const j2 = await r2.json();
  assert.strictEqual(j2.duplicate, true);
  // only one payment row
  assert.strictEqual(db.prepare(`SELECT COUNT(*) c FROM payments WHERE provider='skydo' AND provider_payment_id='DUP-1'`).get().c, 1);
});

// ── auth + RBAC + CSRF ───────────────────────────────────────────────────────

test('login: wrong password → 401, right password → session + redirect', async () => {
  makeUser('viewer@e2e.test', 'viewer');
  const bad = await http('/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'email=viewer@e2e.test&password=wrong',
  });
  assert.strictEqual(bad.status, 401);
  const good = await http('/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'email=viewer@e2e.test&password=Pass#E2E1',
  });
  assert.strictEqual(good.status, 302);
  assert.match(good.headers.get('location'), /dashboard/);
});

test('RBAC: viewer cannot create invoices (403 via API-style POST)', async () => {
  const cookie = await login('viewer@e2e.test');
  const csrf = await getCsrf(cookie);
  const r = await http('/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: `_csrf=${encodeURIComponent(csrf)}&client_id=1&currency=USD&amount=100&due_date=2026-12-01`,
  });
  assert.strictEqual(r.status, 403);
});

test('RBAC: unauthenticated dashboard → redirect to login', async () => {
  const r = await http('/dashboard');
  assert.strictEqual(r.status, 302);
  assert.match(r.headers.get('location'), /login/);
});

test('CSRF: POST without token → 403', async () => {
  const cookie = await login('admin@e2e.test', 'Admin#E2E123');
  const r = await http('/clients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: 'name=CSRF+Test&billing_currency=USD',
  });
  assert.strictEqual(r.status, 403);
});

test('CSRF: POST with valid token → works', async () => {
  const cookie = await login('admin@e2e.test', 'Admin#E2E123');
  const csrf = await getCsrf(cookie);
  const r = await http('/clients', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: `name=CSRF+OK&billing_currency=USD&_csrf=${encodeURIComponent(csrf)}`,
  });
  assert.strictEqual(r.status, 302);
  assert.ok(db.prepare('SELECT id FROM clients WHERE name = ?').get('CSRF OK'));
});

// ── the core business flow: pay-to-unlock ────────────────────────────────────

test('E2E: invoice → deliverable locked → pay via webhook → unlocked → client downloads clean', async () => {
  const { ingestDeliverable } = require('../../src/lib/assets');

  // setup: client + VA + invoice + deliverable + client user
  const clientId = makeClient('PayUnlock Studios', 'USD');
  makeVa(clientId, 'skydo', 'USD', 'E2E-VA-1');
  const invId = makeInvoice(clientId, 'USD', 250000, 'INV-2026-91001'); // $2,500
  makeUser('client@payunlock.test', 'client', clientId);

  // make a tiny real video and ingest (watermarks it)
  const tmp = path.join(ROOT, 'uploads-test', 'e2e-master.mp4');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', tmp], { stdio: 'pipe' });
  const ing = await ingestDeliverable({
    invoiceId: invId, title: 'E2E Final Film', kind: 'video', tmpPath: tmp, originalName: 'master.mp4',
  });
  const delId = ing.deliverableId;

  // locked: clean stream must 404 for client, preview must 200
  let cookie = await login('client@payunlock.test');
  const streamR = await http(`/portal/deliverables/${delId}/stream`, { headers: { Cookie: cookie } });
  assert.strictEqual(streamR.status, 404); // not unlocked → not found
  const previewR = await http(`/portal/deliverables/${delId}/preview`, { headers: { Cookie: cookie } });
  assert.strictEqual(previewR.status, 200);
  assert.strictEqual(previewR.headers.get('content-type'), 'video/mp4');

  // pay: webhook with exact reference
  const { body, ts, sig, eventId } = webhookBody({
    payment_id: 'E2E-PAY-1', va_number: 'E2E-VA-1', amount: '2500.00', currency: 'USD',
    payer_reference: 'INV-2026-91001', payer_name: 'PayUnlock Studios',
    payment_date: '2026-11-10', settled_inr: '215750.00', fx_rate: '86.3',
  });
  const wr = await postWebhook('skydo', { body, ts, sig, eventId });
  assert.strictEqual(wr.status, 201);
  const wj = await wr.json();
  assert.strictEqual(wj.recon, 'auto_applied');

  // invoice paid, deliverable unlocked
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id = ?').get(invId).status, 'paid');
  assert.strictEqual(db.prepare('SELECT status FROM deliverables WHERE id = ?').get(delId).status, 'unlocked');

  // client can now stream clean + mint a signed download link
  const streamR2 = await http(`/portal/deliverables/${delId}/stream`, { headers: { Cookie: cookie } });
  assert.strictEqual(streamR2.status, 200);

  const csrf = await getCsrf(cookie, `/portal/invoices/${invId}`);
  const dl = await http(`/portal/deliverables/${delId}/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: `_csrf=${encodeURIComponent(csrf)}`,
  });
  assert.strictEqual(dl.status, 302);
  const link = dl.headers.get('location');
  assert.match(link, /^\/download\/\d+\.\d+\.[A-Z0-9]+\.[0-9a-f]{64}$/);

  // download the clean file via the signed token (no session needed)
  const dlR = await http(link);
  assert.strictEqual(dlR.status, 200);
  const buf = Buffer.from(await dlR.arrayBuffer());
  assert.ok(buf.length > 10000, 'clean file body should be non-trivial');
  assert.strictEqual(dlR.headers.get('content-type'), 'video/mp4');
  assert.match(dlR.headers.get('content-disposition') || '', /attachment/);

  // tampered token → 403
  const bad = await http(link + '0');
  assert.strictEqual(bad.status, 403);

  // download event audited
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM download_events WHERE deliverable_id = ?').get(delId).c, 1);
});

test('E2E: CSV import (Skydo format) ingests + reconciles', async () => {
  const { csvRowsAsObjects } = require('../../src/providers/base');
  const clientId = makeClient('CSV Imports Ltd', 'EUR');
  makeVa(clientId, 'skydo', 'EUR', 'CSV-VA-1');
  makeInvoice(clientId, 'EUR', 120000, 'INV-2026-92001'); // €1,200
  makeInvoice(clientId, 'EUR', 80000, 'INV-2026-92002');  // €800

  const csv = [
    'Date,Amount,Currency,Virtual Account,Payer Name,Reference,Settled INR,FX Rate,Fee,FIRA,Payment ID',
    '2026-11-09,1200.00,EUR,CSV-VA-1,CSV Imports Ltd,INV-2026-92001,110520.00,92.1,6.00,FIRA-1,CSV-1',
    '2026-11-09,800.00,EUR,CSV-VA-1,CSV Imports Ltd,INV-2026-92002,73680.00,92.1,4.00,FIRA-2,CSV-2',
    'not-a-date,garbage,EUR,CSV-VA-1,,,,,,,', // bad row → error, not abort
    '2026-11-09,50.00,EUR,CSV-VA-1,CSV Imports Ltd,,,,,FIRA-3,CSV-3', // no ref → review
  ].join('\n');

  const skydo = require('../../src/providers/skydo');
  const parsed = skydo.parseExportCsv(csv);
  assert.strictEqual(parsed.payments.length, 3);
  assert.strictEqual(parsed.errors.length, 1);

  let imported = 0;
  for (const p of parsed.payments) {
    const r = skydo.insertPayment(p, { source: 'csv_import' });
    if (!r.duplicate) imported++;
  }
  assert.strictEqual(imported, 3);

  const recon = require('../../src/lib/recon');
  const summary = recon.runSweep();
  assert.strictEqual(summary.auto_applied, 2);   // the two referenced ones
  assert.ok(summary.review >= 1 || summary.unmatched >= 1); // the €50 with no ref

  assert.strictEqual(db.prepare(`SELECT status FROM invoices WHERE invoice_no='INV-2026-92001'`).get().status, 'paid');
  assert.strictEqual(db.prepare(`SELECT status FROM invoices WHERE invoice_no='INV-2026-92002'`).get().status, 'paid');

  // re-import the same CSV → all duplicates, no new rows
  const parsed2 = skydo.parseExportCsv(csv);
  let dupes = 0;
  for (const p of parsed2.payments) {
    const r = skydo.insertPayment(p, { source: 'csv_import' });
    if (r.duplicate) dupes++;
  }
  assert.strictEqual(dupes, 3);
});

test('E2E: Infinity CSV import + VA attribution', async () => {
  const clientId = makeClient('Infinity Import Co', 'SGD');
  makeVa(clientId, 'infinity', 'SGD', 'INF-VA-1');
  makeInvoice(clientId, 'SGD', 90000, 'INV-2026-93001');

  const csv = 'Date,Amount,Currency,Global Account,Remitter,Narration,INR Credited,Rate,Charges,FIRA\n' +
    '2026-11-08,900.00,SGD,INF-VA-1,Infinity Import Co,INV-2026-93001,55800.00,62.0,4.50,FIRA-INF-1\n';

  const infinity = require('../../src/providers/infinity');
  const parsed = infinity.parseExportCsv(csv);
  assert.strictEqual(parsed.payments.length, 1);
  const r = infinity.insertPayment(parsed.payments[0], { source: 'csv_import' });
  assert.strictEqual(r.duplicate, false);
  const recon = require('../../src/lib/recon');
  const outcome = recon.processPayment(r.paymentId);
  assert.strictEqual(outcome.outcome, 'auto_applied');
  assert.strictEqual(db.prepare(`SELECT status FROM invoices WHERE invoice_no='INV-2026-93001'`).get().status, 'paid');
});

test('E2E: manual unlock by CBO is audited; relock revokes links', async () => {
  makeUser('cbo@e2e.test', 'cbo');
  const clientId = makeClient('ManualTest Ltd', 'USD');
  const invId = makeInvoice(clientId, 'USD', 100000, 'INV-2026-94001');
  const { ingestDeliverable, createAssetLink } = require('../../src/lib/assets');
  const tmp = path.join(ROOT, 'uploads-test', 'manual.mp4');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', tmp], { stdio: 'pipe' });
  const ing = await ingestDeliverable({
    invoiceId: invId, title: 'Manual unlock test', kind: 'video', tmpPath: tmp, originalName: 'm.mp4',
  });

  // CBO manually unlocks via HTTP
  const cookie = await login('cbo@e2e.test');
  const csrf = await getCsrf(cookie, `/invoices/${invId}`);
  const r = await http(`/deliverables/${ing.deliverableId}/unlock`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: `_csrf=${encodeURIComponent(csrf)}&reason=cbo override — verbal confirmation`,
  });
  assert.strictEqual(r.status, 302);
  assert.strictEqual(db.prepare('SELECT status FROM deliverables WHERE id=?').get(ing.deliverableId).status, 'unlocked');

  // audit trail has the manual unlock with actor
  const auditRows = db.prepare(
    `SELECT * FROM audit_log WHERE action='deliverable.manual_unlock' AND entity_id=?`).all(ing.deliverableId);
  assert.strictEqual(auditRows.length, 1);
  assert.strictEqual(auditRows[0].actor_label, 'cbo@e2e.test');

  // mint a link, then relock (payment reversal simulation) → link revoked
  const link = createAssetLink(ing.deliverableId, { userId: null });
  const dlOk = await http(`/download/${link.token}`);
  assert.strictEqual(dlOk.status, 200);
  const { relock } = require('../../src/lib/unlock');
  relock(invId, { reason: 'test reversal' });
  const dlRevoked = await http(`/download/${link.token}`);
  assert.strictEqual(dlRevoked.status, 403);
});
