#!/usr/bin/env node
'use strict';
// scripts/seed.js — create demo data (development/demo only).
// Usage: node scripts/seed.js [--force]   (deletes existing DB first)

const fs = require('node:fs');
const path = require('node:path');
const config = require('../src/lib/config');

const argForce = process.argv.includes('--force');
if (config.isProd() && !argForce) {
  console.error('Refusing to seed in production (use --force to override).');
  process.exit(1);
}
if (argForce && fs.existsSync(config.DB_PATH)) {
  for (const f of [config.DB_PATH, `${config.DB_PATH}-wal`, `${config.DB_PATH}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

const { getDb } = require('../src/lib/db');
const { hashPassword } = require('../src/lib/auth');
const { toMinor, nowIso } = require('../src/lib/util');
const { audit } = require('../src/lib/audit');

(async function main() {

const db = getDb();
const now = nowIso();

// users
const users = [
  { email: 'admin@example.com', name: 'Asha Admin', role: 'admin', pass: 'Admin#Demo123' },
  { email: 'finance@example.com', name: 'Firoz Finance', role: 'finance', pass: 'Finance#Demo123' },
  { email: 'cbo@example.com', name: 'Chhaya CBO', role: 'cbo', pass: 'Cbo#Demo123' },
  { email: 'client@acme.example', name: 'Acme Studios (client)', role: 'client', pass: 'Client#Demo123' },
];
const userIds = {};
for (const u of users) {
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(u.email);
  if (exists) { userIds[u.role] = exists.id; continue; }
  const r = db.prepare(`INSERT INTO users (email, name, role, password_hash, status, created_at, updated_at)
    VALUES (?,?,?,?,'active',?,?)`).run(u.email, u.name, u.role, hashPassword(u.pass), now, now);
  userIds[u.role] = Number(r.lastInsertRowid);
}

// clients
const clients = [
  { name: 'Acme Studios', company: 'Acme Studios GmbH', email: 'ap@acme.example', country: 'DE', ccy: 'EUR' },
  { name: 'BlueRock Media', company: 'BlueRock Media Inc', email: 'ap@bluerock.example', country: 'US', ccy: 'USD' },
  { name: 'Kinji Productions', company: 'Kinji Pte Ltd', email: 'finance@kinji.example', country: 'SG', ccy: 'SGD' },
];
const clientIds = [];
for (const c of clients) {
  const exists = db.prepare('SELECT id FROM clients WHERE name = ?').get(c.name);
  if (exists) { clientIds.push(exists.id); continue; }
  const r = db.prepare(`INSERT INTO clients (name, company, email, country, billing_currency, status, created_at, updated_at)
    VALUES (?,?,?,?,?,'active',?,?)`).run(c.name, c.company, c.email, c.country, c.ccy, now, now);
  clientIds.push(Number(r.lastInsertRowid));
}

// link client user to Acme
db.prepare('UPDATE users SET client_id = ? WHERE role = ?').run(clientIds[0], 'client');

// virtual accounts
const vas = [
  { client: 0, provider: 'skydo', ccy: 'EUR', va: 'SKY-EUR-88012345', label: 'SEPA Berlin' },
  { client: 0, provider: 'skydo', ccy: 'USD', va: 'SKY-USD-88012399', label: 'ACH New York' },
  { client: 1, provider: 'skydo', ccy: 'USD', va: 'SKY-USD-99887711', label: 'ACH New York' },
  { client: 1, provider: 'infinity', ccy: 'USD', va: 'INF-USD-55210001', label: 'Global Account' },
  { client: 2, provider: 'infinity', ccy: 'SGD', va: 'INF-SGD-55210002', label: 'Global Account' },
];
for (const v of vas) {
  const exists = db.prepare('SELECT id FROM virtual_accounts WHERE provider=? AND va_number=? AND currency=?')
    .get(v.provider, v.va, v.ccy);
  if (!exists) {
    db.prepare(`INSERT INTO virtual_accounts (client_id, provider, currency, va_number, va_label, status, created_at)
      VALUES (?,?,?,?,?,'active',?)`).run(clientIds[v.client], v.provider, v.ccy, v.va, v.label, now);
  }
}

// invoices
const invSpec = [
  { c: 0, ccy: 'EUR', amount: '4500.00', due: '2026-11-20', desc: 'Brand film — 90s hero cut' },
  { c: 0, ccy: 'EUR', amount: '2800.00', due: '2026-11-05', desc: 'Social cutdowns pack (6x)' },
  { c: 1, ccy: 'USD', amount: '7200.00', due: '2026-11-15', desc: 'Product launch video + BTS' },
  { c: 1, ccy: 'USD', amount: '1500.00', due: '2026-10-30', desc: 'Motion graphics retainer Oct' },
  { c: 2, ccy: 'SGD', amount: '3900.00', due: '2026-12-01', desc: 'Event recap film' },
];
const invIds = [];
let seq = 1;
for (const s of invSpec) {
  const y = new Date().getUTCFullYear();
  const invoiceNo = `INV-${y}-${String(seq++).padStart(5, '0')}`;
  const exists = db.prepare('SELECT id FROM invoices WHERE invoice_no = ?').get(invoiceNo);
  if (exists) { invIds.push(exists.id); continue; }
  const r = db.prepare(`INSERT INTO invoices (invoice_no, client_id, currency, amount_due, amount_settled,
    status, due_date, description, purpose_code, issued_at, created_at, updated_at)
    VALUES (?,?,?,?,0,'sent',?,?,?,?,?,?)`)
    .run(invoiceNo, clientIds[s.c], s.ccy, toMinor(s.amount), s.due, s.desc, 'P1006', '2026-10-28', now, now);
  invIds.push(Number(r.lastInsertRowid));
}

// a paid invoice with deliverable for portal demo
const paid = db.prepare('SELECT id FROM invoices WHERE description = ?').get('Product launch video + BTS');
if (paid && !db.prepare('SELECT id FROM deliverables WHERE invoice_id = ?').get(paid.id)) {
  // generate a small demo video and watermark it
  const demoDir = path.join(config.ROOT, 'tmp-demo');
  fs.mkdirSync(demoDir, { recursive: true });
  const src = path.join(demoDir, 'demo.mp4');
  const { execFileSync } = require('node:child_process');
  try {
    execFileSync(config.FFMPEG_PATH, ['-y', '-f', 'lavfi', '-i',
      'testsrc2=size=640x360:rate=24:duration=5', '-f', 'lavfi', '-i',
      'sine=frequency=440:duration=5', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-shortest', src],
      { stdio: 'pipe' });
    const { ingestDeliverable } = require('../src/lib/assets');
    const ing = await ingestDeliverable({ invoiceId: paid.id, title: 'Product launch film — FINAL',
      kind: 'video', tmpPath: src, originalName: 'demo.mp4' });
    console.log('demo deliverable id', ing.deliverableId);
  } catch (e) {
    console.warn('ffmpeg demo video failed, skipping asset:', e.message.slice(0, 200));
  }
}

audit({ actorType: 'system', actorLabel: 'seed', action: 'system.seed', entityType: 'system', entityId: null,
        after: { clients: clients.length, invoices: invSpec.length } });

console.log('Seed complete.');
console.log('Logins:');
for (const u of users) console.log(`  ${u.role.padEnd(8)} ${u.email} / ${u.pass}`);

})().catch((e) => { console.error(e); process.exit(1); });
