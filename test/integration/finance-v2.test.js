'use strict';
// test/integration/finance-v2.test.js — the finance team's flows, driven the
// way a browser drives them (real HTTP, real multipart, real CSRF tokens):
//   • import page reachable; .csv and .xlsx uploads through the form
//   • deliverable upload through the form + staff preview
//   • client page: register a VA → stuck payment matches → files unlock →
//     release composed (shadow) → visible on invoice + /releases
//   • release destination validation, RBAC on release actions
//   • dashboard per-currency receivables, flash whitelist, digest fallback
//   • non-video deliverables never stream to a client while locked

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = 'data/test-v2.db';
process.env.UPLOAD_DIR = 'uploads-test';
process.env.ASSET_DIR = 'assets-test';
process.env.LOG_FILE = 'logs/test-v2.log';
process.env.PORT = String(20000 + Math.floor(Math.random() * 20000));
process.env.BOOTSTRAP_ADMIN_EMAIL = 'admin@v2.test';
process.env.BOOTSTRAP_ADMIN_PASSWORD = 'Admin#V2test1';
process.env.RELEASE_MODE = 'shadow';

const ROOT = path.resolve(__dirname, '..', '..');
const TEST_DB = path.join(ROOT, 'data', 'test-v2.db');
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);

const { makeDemoVideo } = require('../helpers');
let server, db;
const port = Number(process.env.PORT);
const BASE = `http://127.0.0.1:${port}`;

test.before(async () => {
  server = require('../../src/server.js');
  db = require('../../src/lib/db').getDb();
  await new Promise((res) => {
    const t = setInterval(() => { if (server.server.listening) { clearInterval(t); res(); } }, 25);
  });
});
test.after(() => server.server.close());

// ── helpers ──────────────────────────────────────────────────────────────────
const http = (p, opts = {}) => fetch(BASE + p, { redirect: 'manual', ...opts });
const now = () => new Date().toISOString();

function makeUser(email, role) {
  const { hashPassword } = require('../../src/lib/auth');
  const ex = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (ex) return ex.id;
  return Number(db.prepare(`INSERT INTO users (email, name, role, password_hash, status, created_at, updated_at)
    VALUES (?,?,?,?, 'active', ?, ?)`).run(email, email.split('@')[0], role, hashPassword('Pass#V2test1'), now(), now()).lastInsertRowid);
}
async function login(email, password = 'Pass#V2test1') {
  const r = await http('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}` });
  return (r.headers.get('set-cookie') || '').split(';')[0];
}
async function page(cookie, p) {
  const r = await http(p, { headers: { Cookie: cookie } });
  const text = await r.text();
  const m = /name="_csrf" value="([^"]+)"/.exec(text);
  return { status: r.status, text, csrf: m ? m[1] : null, location: r.headers.get('location') };
}
async function post(cookie, p, fields) {
  const { csrf } = await page(cookie, '/dashboard');
  const body = new URLSearchParams({ ...fields, _csrf: csrf }).toString();
  const r = await http(p, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  return { status: r.status, location: r.headers.get('location'), text: await r.text() };
}
/** Submit a multipart form exactly like the rendered <form> does (token in the action URL). */
async function postMultipart(cookie, actionPath, fields, files, { withToken = true } = {}) {
  const { csrf } = await page(cookie, '/dashboard');
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const [k, { data, name }] of Object.entries(files)) fd.append(k, new Blob([data]), name);
  const url = withToken ? `${actionPath}${actionPath.includes('?') ? '&' : '?'}_csrf=${encodeURIComponent(csrf)}` : actionPath;
  const r = await http(url, { method: 'POST', headers: { Cookie: cookie }, body: fd });
  return { status: r.status, location: r.headers.get('location'), text: await r.text() };
}
function makeClient(name, ccy) {
  return Number(db.prepare(`INSERT INTO clients (name, billing_currency, status, created_at, updated_at)
    VALUES (?,?, 'active', ?, ?)`).run(name, ccy, now(), now()).lastInsertRowid);
}
function makeInvoice(clientId, ccy, minor, no, due = '2026-12-31') {
  return Number(db.prepare(`INSERT INTO invoices (invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
    VALUES (?,?,?,?, 'sent', ?, '2026-12-01', ?, ?)`).run(no, clientId, ccy, minor, due, now(), now()).lastInsertRowid);
}

let admin;
test('setup: staff session', async () => {
  admin = await login('admin@v2.test', 'Admin#V2test1');
  assert.ok(admin.startsWith('rp_') || admin.includes('='), 'got a session cookie');
});

// ── import ───────────────────────────────────────────────────────────────────

test('Import and manual-entry pages are reachable (were shadowed by /payments/:id)', async () => {
  const imp = await page(admin, '/payments/import');
  assert.strictEqual(imp.status, 200);
  assert.match(imp.text, /Import provider export/);
  assert.match(imp.text, /action="\/payments\/import\?_csrf=/);
  const man = await page(admin, '/payments/manual');
  assert.strictEqual(man.status, 200);
  assert.match(man.text, /Manual payment entry/);
});

test('CSV import through the form: works with the URL token, 403 without', async () => {
  const c = makeClient('Formtest Ltd', 'USD');
  const inv = makeInvoice(c, 'USD', 25000, 'INV-2026-70001');
  const csv = 'payment_id,date,amount,currency,payer_name,reference\nFORM-1,2026-12-10,250.00,USD,Formtest Ltd,INV-2026-70001\n';
  const denied = await postMultipart(admin, '/payments/import', { provider: 'skydo' }, { file: { data: csv, name: 'x.csv' } }, { withToken: false });
  assert.strictEqual(denied.status, 403);
  const ok = await postMultipart(admin, '/payments/import', { provider: 'skydo' }, { file: { data: csv, name: 'x.csv' } });
  assert.strictEqual(ok.status, 200, ok.text.slice(0, 300));
  assert.match(ok.text, /Imported<\/dt><dd>1</);
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id = ?').get(inv).status, 'paid');
});

test('Skydo Excel export imports directly through the form', async () => {
  const fixture = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'skydo-payment-report.xlsx'));
  const r = await postMultipart(admin, '/payments/import', { provider: 'skydo' }, { file: { data: fixture, name: 'report.xlsx' } });
  assert.strictEqual(r.status, 200, r.text.slice(0, 300));
  assert.match(r.text, /Imported<\/dt><dd>2</);
  assert.match(r.text, /Not incoming payments<\/dt><dd>2 /);
  assert.match(r.text, /Row 9: invalid payment_date/);
  assert.strictEqual(db.prepare(`SELECT COUNT(*) c FROM payments WHERE provider_payment_id LIKE 'SKY-TX-%'`).get().c, 2);
});

test('a broken spreadsheet gives a readable error page, not a crash', async () => {
  const junk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]);
  const r = await postMultipart(admin, '/payments/import', { provider: 'skydo' }, { file: { data: junk, name: 'bad.xlsx' } });
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Import failed/);
});

// ── deliverables + client setup → release ────────────────────────────────────

let studio, studioInv, delId;
test('deliverable upload through the form watermarks a locked preview; staff preview streams', async () => {
  studio = makeClient('Northwind Studio', 'EUR');
  studioInv = makeInvoice(studio, 'EUR', 300000, 'INV-2026-70002');
  const video = fs.readFileSync(makeDemoVideo(path.join(ROOT, 'uploads-test'), 'v2demo.mp4', 1));
  const r = await postMultipart(admin, `/invoices/${studioInv}/deliverables`, { title: 'Launch film — final' },
    { file: { data: video, name: 'launch.mp4' } });
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const d = db.prepare('SELECT * FROM deliverables WHERE invoice_id = ?').get(studioInv);
  assert.strictEqual(d.status, 'locked');
  assert.ok(d.preview_path && d.preview_path !== d.clean_path);
  delId = d.id;
  const pv = await http(`/deliverables/${d.id}/preview`, { headers: { Cookie: admin, Range: 'bytes=0-99' } });
  assert.strictEqual(pv.status, 206);
  assert.strictEqual(pv.headers.get('content-type'), 'video/mp4');
});

test('a payment into an unregistered VA is stuck → registering the VA on the client page matches it and unlocks', async () => {
  const skydo = require('../../src/providers/skydo');
  const recon = require('../../src/lib/recon');
  const { paymentId } = skydo.insertPayment({
    provider: 'skydo', providerPaymentId: 'VA-LATE-1', vaNumber: 'SKY-EUR-77700001', amount: 300000, currency: 'EUR',
    settledInr: null, fxRate: null, fee: null, payerName: 'NW Holdings BV', payerReference: 'March retainer',
    payerCountry: 'NL', paymentDate: '2026-12-12', firaRef: null, raw: { va_number: 'SKY-EUR-77700001' },
  });
  assert.strictEqual(recon.processPayment(paymentId).outcome, 'unmatched');

  const pg = await page(admin, `/clients/${studio}`);
  assert.strictEqual(pg.status, 200);
  assert.match(pg.text, /No release destination yet/);
  const r = await post(admin, `/clients/${studio}/vas`, { provider: 'skydo', currency: 'EUR', va_number: 'SKY-EUR-77700001', va_label: 'SEPA' });
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  assert.match(r.location, /msg=va_added_backfill&n=1&m=1/);
  const after = await page(admin, r.location);
  assert.match(after.text, /1 earlier payment\(s\) into it were re-checked; 1 matched an invoice automatically/);

  assert.strictEqual(db.prepare('SELECT status FROM payments WHERE id = ?').get(paymentId).status, 'allocated');
  assert.strictEqual(db.prepare('SELECT status FROM deliverables WHERE id = ?').get(delId).status, 'unlocked');
  const rel = db.prepare('SELECT * FROM releases WHERE invoice_id = ?').get(studioInv);
  assert.strictEqual(rel.status, 'pending');

  const dup = await post(admin, `/clients/${studio}/vas`, { provider: 'skydo', currency: 'EUR', va_number: 'SKY-EUR-77700001' });
  assert.strictEqual(dup.status, 400);
  assert.match(dup.text, /already registered for this client/);
});

test('release destination: validation errors re-render the form; valid save works', async () => {
  const bad = await post(admin, `/clients/${studio}/release-settings`, { destination: 'chat', location_type: 'list', location_id: '' });
  assert.strictEqual(bad.status, 400);
  assert.match(bad.text, /needs a Space\/Folder\/List id or a channel id/);
  const ok = await post(admin, `/clients/${studio}/release-settings`, { destination: 'chat', location_type: 'folder', location_id: '90150001', enabled: '1' });
  assert.strictEqual(ok.status, 302);
  const pg = await page(admin, `/clients/${studio}`);
  assert.match(pg.text, /folder 90150001 chat channel/);
});

test('shadow release is composed (no API configured → log only) and shown on invoice + /releases', async () => {
  await require('../../src/lib/release').dispatchDue();
  const rel = db.prepare('SELECT * FROM releases WHERE invoice_id = ?').get(studioInv);
  assert.strictEqual(rel.status, 'shadowed');
  assert.strictEqual(rel.destination, 'log_only');
  const inv = await page(admin, `/invoices/${studioInv}`);
  assert.match(inv.text, /Client release/);
  assert.match(inv.text, /shadowed/);
  assert.match(inv.text, /Launch film — final/);
  assert.match(inv.text, /Send links to client/, 'shadowed ≠ delivered, so the button offers a first send');
  const list = await page(admin, '/releases?status=shadowed');
  assert.match(list.text, /INV-2026-70002/);
  assert.match(list.text, /Northwind Studio/);
});

test('RBAC: viewer can read releases but not retry/resend or edit clients', async () => {
  makeUser('viewer@v2.test', 'viewer');
  const v = await login('viewer@v2.test');
  assert.strictEqual((await page(v, '/releases')).status, 200);
  const resend = await post(v, `/invoices/${studioInv}/release`, {});
  assert.strictEqual(resend.status, 403);
  const va = await post(v, `/clients/${studio}/vas`, { provider: 'skydo', currency: 'EUR', va_number: 'SKY-EUR-99999999' });
  assert.strictEqual(va.status, 403);
});

test('staff resend queues a fresh release', async () => {
  const r = await post(admin, `/invoices/${studioInv}/release`, {});
  assert.strictEqual(r.status, 302, r.text.slice(0, 200));
  assert.match(r.location, /msg=release_resend/);
  const rows = db.prepare('SELECT * FROM releases WHERE invoice_id = ? ORDER BY id').all(studioInv);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[1].trigger, 'resend');
});

// ── dashboard, flash, digest ─────────────────────────────────────────────────

test('dashboard shows receivables per currency, and the release tile', async () => {
  const c = makeClient('Mixed Co', 'GBP');
  makeInvoice(c, 'GBP', 123400, 'INV-2026-70003', '2026-01-15');
  const d = await page(admin, '/dashboard');
  assert.match(d.text, /£1,234\.00/);
  assert.match(d.text, /Releases needing attention/);
  assert.ok(!/Open receivables<\/div>\s*<div class="kpi-value">₹/.test(d.text), 'no mixed-currency INR total');
});

test('flash messages come only from the whitelist', async () => {
  const d = await page(admin, '/dashboard?msg=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
  assert.ok(!d.text.includes('<script>alert(1)'));
  const ok = await page(admin, `/clients/${studio}?msg=release_verified`);
  assert.match(ok.text, /Channel found and saved/);
});

test('digest without a finance channel renders on screen instead', async () => {
  const r = await post(admin, '/digest/post', {});
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Finance digest — /);
  assert.match(r.text, /No finance channel configured/);
});

// ── non-video pay-to-unlock leak ─────────────────────────────────────────────

test('non-video deliverable: no preview, and the clean file never streams to the client while locked', async () => {
  const c = makeClient('Docs Client', 'USD');
  const inv = makeInvoice(c, 'USD', 10000, 'INV-2026-70004');
  const r = await postMultipart(admin, `/invoices/${inv}/deliverables`, { title: 'Project files' },
    { file: { data: Buffer.from('PROJECT ARCHIVE BYTES'), name: 'project.zip' } });
  assert.strictEqual(r.status, 302, r.text.slice(0, 200));
  const d = db.prepare('SELECT * FROM deliverables WHERE invoice_id = ?').get(inv);
  assert.strictEqual(d.preview_path, null);
  // legacy row shape (preview == clean) must not stream either
  db.prepare('UPDATE deliverables SET preview_path = clean_path WHERE id = ?').run(d.id);
  const { hashPassword } = require('../../src/lib/auth');
  db.prepare(`INSERT INTO users (email, name, role, client_id, password_hash, status, created_at, updated_at)
    VALUES ('docs@client.test','Docs','client',?,?,'active',?,?)`).run(c, hashPassword('Pass#V2test1'), now(), now());
  const cl = await login('docs@client.test');
  const pv = await http(`/portal/deliverables/${d.id}/preview`, { headers: { Cookie: cl } });
  assert.strictEqual(pv.status, 404);
  assert.ok(!(await pv.text()).includes('PROJECT ARCHIVE BYTES'));
  const card = await page(cl, `/portal/invoices/${inv}`);
  assert.match(card.text, /No preview for this file type/);
});
