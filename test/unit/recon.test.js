'use strict';
// test/unit/recon.test.js — reconciliation rule cascade unit tests.

const test = require('node:test');
const assert = require('node:assert');
require('../helpers');

const { freshDb } = require('../helpers');
const { getDb } = require('../../src/lib/db');
const { hashPassword } = require('../../src/lib/auth');
const { nowIso } = require('../../src/lib/util');

let db;
function seed() {
  db = freshDb();
  const now = nowIso();
  const ins = (sql, ...args) => db.prepare(sql).run(...args);
  // client 1 "Acme" EUR, client 2 "BlueRock" USD
  ins(`INSERT INTO clients (id, name, company, billing_currency, status, created_at, updated_at)
       VALUES (1,'Acme Studios','Acme GmbH','EUR','active',?,?)`, now, now);
  ins(`INSERT INTO clients (id, name, company, billing_currency, status, created_at, updated_at)
       VALUES (2,'BlueRock Media','BlueRock Inc','USD','active',?,?)`, now, now);
  // VAs: Acme EUR (skydo), BlueRock USD (infinity)
  ins(`INSERT INTO virtual_accounts (id, client_id, provider, currency, va_number, status, created_at)
       VALUES (1,1,'skydo','EUR','VA-ACME-EUR','active',?)`, now);
  ins(`INSERT INTO virtual_accounts (id, client_id, provider, currency, va_number, status, created_at)
       VALUES (2,2,'infinity','USD','VA-BLUE-USD','active',?)`, now);
  // invoices
  ins(`INSERT INTO invoices (id, invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
       VALUES (1,'INV-2026-00001',1,'EUR',450000,'sent','2026-11-20','2026-10-28',?,?)`, now, now);
  ins(`INSERT INTO invoices (id, invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
       VALUES (2,'INV-2026-00002',1,'EUR',280000,'sent','2026-11-05','2026-10-28',?,?)`, now, now);
  ins(`INSERT INTO invoices (id, invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
       VALUES (3,'INV-2026-00003',2,'USD',720000,'sent','2026-11-15','2026-10-28',?,?)`, now, now);
}

function addPayment(fields) {
  const now = nowIso();
  const r = db.prepare(`INSERT INTO payments (provider, provider_payment_id, va_id, client_id,
    amount, currency, settled_inr, fx_rate, payer_name, payer_reference, payment_date,
    received_at, status, raw_payload, source, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'webhook', ?, ?)`)
    .run(fields.provider || 'skydo', fields.pid || `P${Math.floor(Math.random() * 1e9)}`,
         fields.va_id ?? null, fields.client_id ?? null, fields.amount, fields.currency || 'EUR',
         fields.settled_inr ?? null, fields.fx_rate ?? null, fields.payer_name ?? null,
         fields.payer_reference ?? null, fields.payment_date || '2026-11-10', now,
         'unallocated', '{}', now, now);
  return Number(r.lastInsertRowid);
}

test('R1: exact reference + exact amount → auto-apply, invoice paid', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR',
                           payer_reference: 'INV-2026-00001', payer_name: 'Acme Studios' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  const inv = db.prepare('SELECT * FROM invoices WHERE id = 1').get();
  assert.strictEqual(inv.status, 'paid');
  assert.strictEqual(inv.amount_settled, 450000);
  const pay = db.prepare('SELECT status FROM payments WHERE id = ?').get(pid);
  assert.strictEqual(pay.status, 'allocated');
});

test('R2: reference with small FX difference within tolerance → auto-apply', () => {
  seed();
  const recon = require('../../src/lib/recon');
  // 4500.00 due; 4498.50 paid (1.50 EUR short = within 0.5%+2 EUR band)
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 449850, currency: 'EUR',
                           payer_reference: 'INV 2026-00001' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=1').get().status, 'paid');
});

test('reference match, amount < 20% of outstanding → review (tiny payment, suspicious)', () => {
  seed();
  const recon = require('../../src/lib/recon');
  // 500 EUR against a 4500 EUR invoice = 11% → below the 20% auto-partial floor
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 50000, currency: 'EUR',
                           payer_reference: 'INV-2026-00001' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'review');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=1').get().status, 'sent');
});

test('R3: VA attribution + exact amount, no reference → auto-apply', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 280000, currency: 'EUR',
                           payer_reference: null });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=2').get().status, 'paid');
});

test('R5: partial payment (60%), no reference → review queue (human confirms attribution)', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 270000, currency: 'EUR',
                           payer_reference: null });
  const r = recon.processPayment(pid);
  // Money arrived with no reference; engine cannot confidently attribute a
  // partial amount → review (production-grounded 0.75 tier).
  assert.strictEqual(r.outcome, 'review');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=1').get().status, 'sent');
  assert.strictEqual(db.prepare('SELECT status FROM payments WHERE id=?').get(pid).status, 'review');

  // human accepts the top candidate → partial apply happens (user 99: no FK target, pass null)
  const cand = db.prepare('SELECT id FROM match_candidates WHERE payment_id = ? ORDER BY confidence DESC LIMIT 1').get(pid);
  recon.acceptCandidate(pid, cand.id, { userId: null });
  const inv = db.prepare('SELECT * FROM invoices WHERE id = 1').get();
  assert.strictEqual(inv.status, 'partially_paid');
  assert.strictEqual(inv.amount_settled, 270000);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM unlocks').get().c, 0);
});

test('partial payment WITH reference ≥20% → auto partial apply', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 270000, currency: 'EUR',
                           payer_reference: 'payment for INV-2026-00001' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  const inv = db.prepare('SELECT * FROM invoices WHERE id = 1').get();
  assert.strictEqual(inv.status, 'partially_paid');
  assert.strictEqual(inv.amount_settled, 270000);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM unlocks').get().c, 0);
});

test('R4: grouped payment = subset sum of two invoices → both allocated', () => {
  seed();
  const recon = require('../../src/lib/recon');
  // 4500 + 2800 = 7300 EUR
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 730000, currency: 'EUR',
                           payer_reference: null });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=1').get().status, 'paid');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=2').get().status, 'paid');
  const allocs = db.prepare('SELECT invoice_id, amount FROM allocations WHERE payment_id = ?').all(pid);
  assert.strictEqual(allocs.length, 2);
});

test('cross-currency: USD payment settles INR invoice via fx', () => {
  seed();
  // add an INR invoice for Acme: ₹372,400.00 = 37,240,000 paise
  db.prepare(`INSERT INTO invoices (id, invoice_no, client_id, currency, amount_due, status, due_date, issued_at, created_at, updated_at)
    VALUES (4,'INV-2026-00004',1,'INR',37240000,'sent','2026-11-25','2026-10-30',?,?)`).run(nowIso(), nowIso());
  const recon = require('../../src/lib/recon');
  // 4000 USD * 93.1 = ₹372,400 → exact match via FX
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 400000, currency: 'USD',
                           fx_rate: 93.1, payer_reference: 'INV-2026-00004' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=4').get().status, 'paid');
});

test('overpayment: allocates to outstanding, marks overpaid, unlocks', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 500000, currency: 'EUR',
                           payer_reference: 'INV-2026-00001' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  const inv = db.prepare('SELECT * FROM invoices WHERE id = 1').get();
  assert.strictEqual(inv.status, 'overpaid');
  assert.strictEqual(inv.amount_settled, 450000); // capped at outstanding
});

test('R6: no VA, unique amount + matching payer name → auto', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ client_id: null, va_id: null, amount: 720000, currency: 'USD',
                           payer_name: 'BlueRock Media Inc' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=3').get().status, 'paid');
});

test('no signal at all → unmatched/orphan', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ client_id: null, va_id: null, amount: 55000, currency: 'USD',
                           payer_name: 'Unknown Company Ltd' });
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'unmatched');
  assert.strictEqual(db.prepare('SELECT status FROM payments WHERE id=?').get(pid).status, 'orphan');
});

test('idempotency: processing an allocated payment again is a no-op', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR',
                           payer_reference: 'INV-2026-00001' });
  recon.processPayment(pid);
  const again = recon.processPayment(pid);
  assert.strictEqual(again.outcome, 'already_done');
  // no double allocation
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM allocations WHERE payment_id = ?').get(pid).c, 1);
});

test('second identical payment for same invoice goes to review (no double-apply)', () => {
  seed();
  const recon = require('../../src/lib/recon');
  const pid1 = addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR',
                            payer_reference: 'INV-2026-00001' });
  recon.processPayment(pid1);
  const pid2 = addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR',
                            payer_reference: 'INV-2026-00001' });
  const r2 = recon.processPayment(pid2);
  assert.strictEqual(r2.outcome, 'review');
  assert.strictEqual(db.prepare('SELECT amount_settled FROM invoices WHERE id=1').get().amount_settled, 450000);
});

test('fuzzy reference: one typo in invoice number still matches', () => {
  seed();
  const recon = require('../../src/lib/recon');
  // INV-2026-00001 with a typo → INV-2026-00002 is distance 1 too... use exact amount to disambiguate
  const pid = addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR',
                           payer_reference: 'INV-2026-000O1' }); // letter O for zero
  const r = recon.processPayment(pid);
  assert.strictEqual(r.outcome, 'auto_applied');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=1').get().status, 'paid');
});

test('runSweep processes pending payments in bulk', () => {
  seed();
  const recon = require('../../src/lib/recon');
  addPayment({ va_id: 1, client_id: 1, amount: 450000, currency: 'EUR', payer_reference: 'INV-2026-00001' });
  addPayment({ va_id: 2, client_id: 2, amount: 720000, currency: 'USD', payer_reference: 'INV-2026-00003' });
  addPayment({ client_id: null, amount: 10000, currency: 'USD', payer_name: 'Random Corp' });
  const summary = recon.runSweep();
  assert.strictEqual(summary.auto_applied, 2);
  assert.strictEqual(summary.unmatched, 1);
});
