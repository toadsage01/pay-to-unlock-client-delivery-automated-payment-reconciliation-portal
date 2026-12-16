'use strict';
// src/routes/actions.js — mutating form handlers (POST).

const { getDb } = require('../lib/db');
const { esc, fmtMoney, toMinor, isValidCurrency, newInvoiceNo, nowIso } = require('../lib/util');
const { audit } = require('../lib/audit');
const { can } = require('../lib/rbac');
const { page } = require('./layout');
const { ingestDeliverable, createAssetLink } = require('../lib/assets');
const { deliverUnlock, manualUnlock } = require('../lib/unlock');
const recon = require('../lib/recon');
const manual = require('../providers/manual');
const skydo = require('../providers/skydo');
const infinity = require('../providers/infinity');
const log = require('../lib/logger');
const config = require('../lib/config');
const { withCsrf } = require('./pages');

function forbidden(req, res, perm) {
  return res.status(403).html(page({ title: 'Forbidden', user: withCsrf(req),
    body: `<h1>403</h1><p>Missing permission <code>${esc(perm)}</code>.</p>` }));
}

// Multipart parsing for file uploads (video masters).
async function parseMultipart(req, saveDir, maxBytes = 2 * 1024 * 1024 * 1024) {
  const fs = require('node:fs');
  fs.mkdirSync(saveDir, { recursive: true });
  const ct = req.headers['content-type'] || '';
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!m) throw Object.assign(new Error('multipart form expected'), { statusCode: 400 });
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  const raw = await new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.raw.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(Object.assign(new Error('file too large'), { statusCode: 413 })); req.raw.destroy(); return; }
      chunks.push(c);
    });
    req.raw.on('end', () => resolve(Buffer.concat(chunks)));
    req.raw.on('error', reject);
  });

  const files = {}; const fields = {};
  let pos = 0;
  const findBoundary = (from) => raw.indexOf(boundary, from);
  let start = findBoundary(0);
  while (start !== -1) {
    const next = findBoundary(start + boundary.length);
    if (next === -1) break;
    // part = between end of boundary line and start of next
    const partStart = start + boundary.length;
    // skip CRLF after boundary
    let p = partStart;
    if (raw[p] === 0x0d && raw[p + 1] === 0x0a) p += 2;
    const partEnd = next - 2; // strip CRLF before next boundary
    const part = raw.subarray(p, partEnd);
    // split headers/body on blank line
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const body = part.subarray(headerEnd + 4);
      const nameM = /name="([^"]*)"/i.exec(headers);
      const fileM = /filename="([^"]*)"/i.exec(headers);
      if (fileM && nameM) {
        const tmp = `${saveDir}/${Date.now()}-${Math.random().toString(36).slice(2)}`;
        fs.writeFileSync(tmp, body);
        files[nameM[1]] = { path: tmp, filename: fileM[1], size: body.length };
      } else if (nameM) {
        fields[nameM[1]] = body.toString('utf8');
      }
    }
    start = next;
  }
  return { files, fields };
}

// ── Invoice creation ──────────────────────────────────────────────────────────

async function createInvoice(req, res) {
  if (!can(req.user, 'invoice.create')) return forbidden(req, res, 'invoice.create');
  const db = getDb();
  const { client_id, currency, amount, due_date, description, purpose_code } = req.body;
  const errors = [];
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(client_id));
  if (!client) errors.push('unknown client');
  const cur = String(currency || '').toUpperCase();
  if (!isValidCurrency(cur)) errors.push('invalid currency');
  let amt;
  try { amt = toMinor(amount); } catch { errors.push('invalid amount'); }
  if (amt !== undefined && !(amt > 0)) errors.push('amount must be positive');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(due_date || ''))) errors.push('due_date must be YYYY-MM-DD');
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  const now = nowIso();
  const seq = db.prepare(`SELECT COALESCE(MAX(id),0)+1 AS n FROM invoices`).get().n;
  const invoiceNo = newInvoiceNo(seq);
  const r = db.prepare(`INSERT INTO invoices (invoice_no, client_id, currency, amount_due,
    amount_settled, status, due_date, description, purpose_code, issued_at, created_at, updated_at)
    VALUES (?,?,?,?,0,'sent',?,?,?,?,?,?)`)
    .run(invoiceNo, client.id, cur, amt, due_date, description || null, purpose_code || null,
         now.slice(0, 10), now, now);
  const id = Number(r.lastInsertRowid);
  audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
          action: 'invoice.create', entityType: 'invoice', entityId: id,
          after: { invoiceNo, clientId: client.id, amount: amt, currency: cur } });
  res.redirect(`/invoices/${id}`);
}

function newInvoicePage(req, res) {
  if (!can(req.user, 'invoice.create')) return forbidden(req, res, 'invoice.create');
  const db = getDb();
  const clients = db.prepare('SELECT * FROM clients WHERE status = ? ORDER BY name').all('active');
  const options = clients.map((c) =>
    `<option value="${c.id}">${esc(c.name)} (${esc(c.billing_currency)})</option>`).join('');
  const body = `
<h1>New invoice</h1>
<section class="card">
<form method="post" action="/invoices" class="stack">
  <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
  <div class="grid-2">
    <label>Client <select name="client_id" required>${options}</select></label>
    <label>Currency <select name="currency">
      <option>USD</option><option>EUR</option><option>GBP</option>
      <option>SGD</option><option>AUD</option><option>CAD</option><option>INR</option>
    </select></label>
    <label>Amount <input name="amount" required placeholder="4500.00" inputmode="decimal"></label>
    <label>Due date <input type="date" name="due_date" required></label>
    <label>Purpose code (RBI) <input name="purpose_code" placeholder="P1006 (advertising)" value="P1006"></label>
  </div>
  <label>Description <input name="description" placeholder="Brand film — final deliverables"></label>
  <button class="btn btn-primary" type="submit">Create invoice</button>
</form>
</section>`;
  res.html(page({ title: 'New invoice', user: withCsrf(req), body, activeNav: 'invoices' }));
}

// ── Deliverable upload & unlock ───────────────────────────────────────────────

async function uploadDeliverable(req, res) {
  if (!can(req.user, 'deliverable.upload')) return forbidden(req, res, 'deliverable.upload');
  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'invoice not found' });

  const { files, fields } = await parseMultipart(req, config.UPLOAD_DIR);
  const f = files.file;
  const title = fields.title;
  if (!f || !title) return res.status(400).json({ error: 'title and file required' });

  const isVideo = /\.(mp4|mov|mkv|webm|m4v)$/i.test(f.filename);
  try {
    const result = await ingestDeliverable({
      invoiceId: inv.id, title, kind: isVideo ? 'video' : 'file',
      tmpPath: f.path, originalName: f.filename,
    });
    audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
            action: 'deliverable.upload', entityType: 'deliverable', entityId: result.deliverableId,
            after: { invoiceId: inv.id, title, filename: f.filename, size: result.size } });
    require('node:fs').unlink(f.path, () => {});
    res.redirect(`/invoices/${inv.id}`);
  } catch (e) {
    log.error('deliverable upload failed', { error: e.message, invoiceId: inv.id });
    res.status(500).json({ error: 'processing failed', detail: config.isDev() ? e.message : undefined });
  }
}

async function unlockDeliverable(req, res) {
  if (!can(req.user, 'deliverable.unlock')) return forbidden(req, res, 'deliverable.unlock');
  const db = getDb();
  const d = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'not found' });
  manualUnlock(d.id, { userId: req.user.id, reason: req.body?.reason || 'manual',
                       actorLabel: req.user.email });
  res.redirect(`/invoices/${d.invoice_id}`);
}

async function getCleanLink(req, res) {
  if (!can(req.user, 'asset.link')) return forbidden(req, res, 'asset.link');
  const db = getDb();
  const d = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'not found' });
  if (d.status !== 'unlocked') return res.status(409).json({ error: 'deliverable is locked' });
  try {
    const link = createAssetLink(d.id, { userId: req.user.id });
    audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
            action: 'asset.link_create', entityType: 'deliverable', entityId: d.id,
            after: { expiresAt: link.expiresAt } });
    // For staff: show the link. (Portal generates its own links on demand.)
    const body = `
<h1>Clean download link</h1>
<section class="card stack">
  <p>This signed link expires in 24 hours and is logged. Share it over a secure channel.</p>
  <code class="linkbox">${esc(`${config.BASE_URL}/download/${link.token}`)}</code>
  <a class="btn btn-primary" href="/download/${esc(link.token)}">Download now</a>
</section>`;
    res.html(page({ title: 'Clean link', user: withCsrf(req), body, activeNav: 'invoices' }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}

// ── Reconciliation actions ────────────────────────────────────────────────────

async function runRecon(req, res) {
  if (!can(req.user, 'recon.run')) return forbidden(req, res, 'recon.run');
  const summary = recon.runSweep();
  audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
          action: 'recon.run', entityType: 'system', entityId: null, after: summary });
  res.redirect('/payments');
}

async function acceptMatch(req, res) {
  if (!can(req.user, 'recon.review')) return forbidden(req, res, 'recon.review');
  const paymentId = Number(req.params.id);
  const candidateId = Number(req.body.candidate_id);
  try {
    const result = recon.acceptCandidate(paymentId, candidateId, { userId: req.user.id });
    res.redirect(`/payments/${paymentId}`);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}

async function rejectMatch(req, res) {
  if (!can(req.user, 'recon.review')) return forbidden(req, res, 'recon.review');
  const paymentId = Number(req.params.id);
  recon.rejectPayment(paymentId, { userId: req.user.id, note: req.body?.note });
  res.redirect(`/payments/${paymentId}`);
}

// ── Clients ───────────────────────────────────────────────────────────────────

async function createClient(req, res) {
  if (!can(req.user, 'client.create')) return forbidden(req, res, 'client.create');
  const db = getDb();
  const { name, company, email, country, billing_currency } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name required' });
  const cur = String(billing_currency || 'USD').toUpperCase();
  if (!isValidCurrency(cur)) return res.status(400).json({ error: 'invalid currency' });
  const now = nowIso();
  const r = db.prepare(`INSERT INTO clients (name, company, email, country, billing_currency, status, created_at, updated_at)
                        VALUES (?,?,?,?,?,'active',?,?)`)
    .run(String(name).trim(), company || null, email || null,
         (country || '').toUpperCase().slice(0, 2) || null, cur, now, now);
  const id = Number(r.lastInsertRowid);
  audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
          action: 'client.create', entityType: 'client', entityId: id,
          after: { name, billingCurrency: cur } });
  res.redirect('/clients');
}

// ── Payment import (CSV) & manual entry ──────────────────────────────────────

function importPage(req, res) {
  if (!can(req.user, 'payment.import')) return forbidden(req, res, 'payment.import');
  const body = `
<h1>Import provider export</h1>
<p class="muted">Download the payments/transactions export from the Skydo or Infinity dashboard and upload it here
as-is — Excel (.xlsx) or CSV. Rows already imported (same payment id) are skipped automatically, as are
withdrawals and failed credits.</p>
<section class="card stack">
  <form method="post" action="/payments/import?_csrf=${encodeURIComponent(req.session.csrf_token)}" enctype="multipart/form-data" class="stack">
    <label>Provider
      <select name="provider"><option value="skydo">Skydo</option><option value="infinity">Infinity</option></select>
    </label>
    <label>Export file <input type="file" name="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required></label>
    <button class="btn btn-primary" type="submit">Import</button>
  </form>
</section>`;
  res.html(page({ title: 'Import CSV', user: withCsrf(req), body, activeNav: 'payments' }));
}

async function importCsv(req, res) {
  if (!can(req.user, 'payment.import')) return forbidden(req, res, 'payment.import');
  const { files, fields } = await parseMultipart(req, config.UPLOAD_DIR, 20 * 1024 * 1024);
  const f = files.file;
  if (!f) return res.status(400).json({ error: 'export file required' });
  const providerName = fields.provider === 'infinity' ? 'infinity' : 'skydo';
  const provider = providerName === 'infinity' ? infinity : skydo;
  const fs = require('node:fs');
  const buf = fs.readFileSync(f.path);
  fs.unlink(f.path, () => {});
  const xlsx = require('../lib/xlsx');
  let parsed;
  try {
    // Excel exports (Skydo's default) are read directly — no re-saving as CSV.
    parsed = xlsx.isXlsx(buf)
      ? provider.parseExportRows(xlsx.readFirstSheet(buf))
      : provider.parseExportCsv(buf.toString('utf8'));
  } catch (e) {
    return res.status(400).html(page({ title: 'Import failed', user: withCsrf(req), activeNav: 'payments',
      body: `<h1>Import failed</h1><section class="card stack"><p>${esc(e.message)}</p>
        <p class="muted">Upload the payments export as downloaded (.xlsx or .csv). Older .xls files must be re-saved as .xlsx.</p>
        <a class="btn" href="/payments/import">Try again</a></section>` }));
  }

  const db = getDb();
  let imported = 0, duplicates = 0;
  for (const p of parsed.payments) {
    const r = provider.insertPayment(p, { source: 'csv_import', userId: req.user.id });
    if (r.duplicate) duplicates += 1; else imported += 1;
  }
  // run reconciliation for the newly imported ones
  const summary = recon.runSweep();
  audit({ actorType: 'user', actorId: req.user.id, actorLabel: req.user.email,
          action: 'payment.import_csv', entityType: 'system', entityId: null,
          after: { provider: providerName, imported, duplicates, skipped: parsed.skipped || 0,
                   errors: parsed.errors.length, recon: summary } });
  const errList = parsed.errors.slice(0, 10).map((e) =>
    `<li>Row ${e.row}: ${esc(e.errors.join('; '))}</li>`).join('');
  const body = `
<h1>Import result</h1>
<section class="card stack">
  <dl class="kv">
    <dt>Provider</dt><dd>${esc(providerName)}</dd>
    <dt>Imported</dt><dd>${imported}</dd>
    <dt>Duplicates skipped</dt><dd>${duplicates}</dd>
    <dt>Not incoming payments</dt><dd>${parsed.skipped || 0} <span class="muted small">(withdrawals, payouts, failed)</span></dd>
    <dt>Invalid rows</dt><dd>${parsed.errors.length}</dd>
  </dl>
  <p class="muted">Reconciliation sweep: ${summary.auto_applied} auto-applied, ${summary.review} sent to review, ${summary.unmatched} unmatched.</p>
  ${parsed.errors.length ? `<details><summary>Show row errors</summary><ul>${errList}</ul></details>` : ''}
  <a class="btn btn-primary" href="/payments">Back to payments</a>
</section>`;
  res.html(page({ title: 'Import result', user: withCsrf(req), body, activeNav: 'payments' }));
}

function manualPage(req, res) {
  if (!can(req.user, 'payment.manual')) return forbidden(req, res, 'payment.manual');
  const db = getDb();
  const clients = db.prepare('SELECT * FROM clients ORDER BY name').all();
  const options = clients.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  const body = `
<h1>Manual payment entry</h1>
<p class="muted">For payments confirmed outside provider dashboards (e.g. direct bank credit).
Manual entries always go through review before allocation.</p>
<section class="card">
<form method="post" action="/payments/manual" class="stack">
  <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
  <div class="grid-2">
    <label>Client (if known) <select name="client_id"><option value="">— unknown —</option>${options}</select></label>
    <label>Currency <select name="currency">
      <option>USD</option><option>EUR</option><option>GBP</option><option>INR</option>
    </select></label>
    <label>Amount <input name="amount" required placeholder="2500.00" inputmode="decimal"></label>
    <label>Value date <input type="date" name="payment_date" required></label>
    <label>Payer name <input name="payer_name" placeholder="Acme Studios AP"></label>
    <label>Reference / narration <input name="payer_reference" placeholder="INV-2026-00012"></label>
  </div>
  <label>Note <input name="note" placeholder="Confirmed via bank statement 2026-11-08"></label>
  <button class="btn btn-primary" type="submit">Create (goes to review)</button>
</form>
</section>`;
  res.html(page({ title: 'Manual entry', user: withCsrf(req), body, activeNav: 'payments' }));
}

async function createManual(req, res) {
  if (!can(req.user, 'payment.manual')) return forbidden(req, res, 'payment.manual');
  const r = manual.createManualPayment({
    amount: req.body.amount, currency: req.body.currency,
    payerName: req.body.payer_name || null, payerReference: req.body.payer_reference || null,
    paymentDate: req.body.payment_date,
    clientId: req.body.client_id ? Number(req.body.client_id) : null,
    note: req.body.note || null,
  }, { userId: req.user.id, email: req.user.email });
  if (!r.ok) return res.status(400).json({ error: r.errors.join('; ') });
  res.redirect(`/payments/${r.paymentId}`);
}

// ── Finance digest (manual trigger) ──────────────────────────────────────────

async function postDigestNow(req, res) {
  if (!can(req.user, 'digest.post')) return forbidden(req, res, 'digest.post');
  const digest = require('../lib/digest');
  try {
    const r = await digest.post({ userId: req.user.id, actorLabel: req.user.email });
    if (r.posted) return res.redirect('/dashboard?msg=digest_posted');
    const body = `
<h1>Finance digest</h1>
<section class="card stack">
  <pre class="preview">${esc(r.markdown)}</pre>
  <a class="btn" href="/dashboard">Back to dashboard</a>
</section>`;
    return res.html(page({ title: 'Digest', user: withCsrf(req), body, activeNav: 'dashboard',
      flash: { type: 'warn', msg: 'No finance channel configured (CLICKUP_FINANCE_CHANNEL_ID / ClickUp API) — showing the digest here instead.' } }));
  } catch (e) {
    return res.status(502).json({ error: `digest post failed: ${e.message}` });
  }
}

module.exports = {
  postDigestNow,
  createInvoice, newInvoicePage, uploadDeliverable, unlockDeliverable, getCleanLink,
  runRecon, acceptMatch, rejectMatch, createClient,
  importPage, importCsv, manualPage, createManual, parseMultipart,
};
