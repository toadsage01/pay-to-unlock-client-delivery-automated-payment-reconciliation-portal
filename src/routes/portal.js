'use strict';
// src/routes/portal.js — client-facing portal: see invoices, previews, and
// download clean deliverables once unlocked (pay-to-unlock, client side).

const { page } = require('./layout');
const { esc, fmtMoney } = require('../lib/util');
const { getDb } = require('../lib/db');
const { createAssetLink, verifyAssetLink, recordDownload } = require('../lib/assets');
const config = require('../lib/config');

function requireClient(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'client' && !req.user.client_id) {
    // staff without client scope → their own area
    return res.redirect('/dashboard');
  }
  next();
}

function portalHome(req, res) {
  const db = getDb();
  const clientId = req.user.client_id;
  const invs = db.prepare(`
    SELECT i.*,
      (SELECT COUNT(*) FROM deliverables d WHERE d.invoice_id = i.id) AS del_count,
      (SELECT COUNT(*) FROM deliverables d WHERE d.invoice_id = i.id AND d.status = 'unlocked') AS unlocked_count
    FROM invoices i WHERE i.client_id = ? ORDER BY i.id DESC`).all(clientId);

  const cards = invs.map((i) => {
    const locked = i.del_count > i.unlocked_count;
    const state = i.status === 'paid' || i.status === 'overpaid'
      ? '<span class="badge badge-good">Paid — thank you</span>'
      : i.status === 'partially_paid'
        ? '<span class="badge badge-warn">Partially paid</span>'
        : `<span class="badge badge-neutral">Awaiting payment · due ${esc(i.due_date)}</span>`;
    return `
    <div class="portal-card card">
      <div class="portal-card-head">
        <h3>${esc(i.invoice_no)}</h3>${state}
      </div>
      <p class="muted">${esc(i.description || 'Deliverables')}</p>
      <dl class="kv">
        <dt>Amount</dt><dd>${fmtMoney(i.amount_due, i.currency)}</dd>
        ${i.amount_settled > 0 ? `<dt>Received</dt><dd>${fmtMoney(i.amount_settled, i.currency)}</dd>` : ''}
        ${i.status !== 'paid' && i.status !== 'overpaid' ? `<dt>Balance</dt><dd><strong>${fmtMoney(i.amount_due - i.amount_settled, i.currency)}</strong></dd>` : ''}
      </dl>
      <div class="portal-card-foot">
        <a class="btn" href="/portal/invoices/${i.id}">View deliverables (${i.unlocked_count}/${i.del_count} unlocked)</a>
      </div>
    </div>`;
  }).join('');

  const body = `
<h1>Your deliveries</h1>
<p class="muted">Final files unlock automatically the moment your payment is confirmed
by our finance system. Until then, watermarked previews are available.</p>
<div class="portal-grid">${cards || '<p class="muted">No invoices yet.</p>'}</div>`;
  res.html(page({ title: 'My deliveries', user: withClientCsrf(req), body, activeNav: 'portal' }));
}

function portalInvoice(req, res) {
  const db = getDb();
  const inv = db.prepare(`SELECT * FROM invoices WHERE id = ? AND client_id = ?`)
    .get(req.params.id, req.user.client_id);
  if (!inv) return res.status(404).html(page({ title: 'Not found', user: withClientCsrf(req), body: '<h1>Not found</h1>' }));
  const dels = db.prepare('SELECT * FROM deliverables WHERE invoice_id = ? ORDER BY id').all(inv.id);

  const cards = dels.map((d) => {
    if (d.status === 'unlocked') {
      return `
      <div class="card portal-card">
        <div class="portal-card-head"><h3>${esc(d.title)}</h3><span class="badge badge-good">Unlocked</span></div>
        <video controls preload="metadata" width="100%">
          <source src="/portal/deliverables/${d.id}/stream" type="video/mp4">
        </video>
        <div class="portal-card-foot">
          <form method="post" action="/portal/deliverables/${d.id}/download" class="inline-form">
            <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
            <button class="btn btn-primary" type="submit">Download final file</button>
          </form>
        </div>
      </div>`;
    }
    return `
    <div class="card portal-card">
      <div class="portal-card-head"><h3>${esc(d.title)}</h3><span class="badge badge-neutral">Locked — payment pending</span></div>
      ${d.kind === 'video' && d.preview_path && d.preview_path !== d.clean_path ? `
      <video controls preload="metadata" width="100%">
        <source src="/portal/deliverables/${d.id}/preview" type="video/mp4">
      </video>` : '<p class="muted">No preview for this file type.</p>'}
      <p class="muted small">${d.kind === 'video' ? 'This is a watermarked preview. ' : ''}The clean master unlocks automatically once payment for
      ${esc(inv.invoice_no)} is confirmed.</p>
    </div>`;
  }).join('');

  const paid = inv.status === 'paid' || inv.status === 'overpaid';
  const body = `
<h1>${esc(inv.invoice_no)}</h1>
<p>${paid ? '<span class="badge badge-good">Paid in full</span>' :
   `<span class="badge badge-neutral">Balance: ${fmtMoney(inv.amount_due - inv.amount_settled, inv.currency)}</span>`}</p>
<div class="portal-grid">${cards || '<p class="muted">No deliverables attached yet.</p>'}</div>`;
  res.html(page({ title: inv.invoice_no, user: withClientCsrf(req), body, activeNav: 'portal' }));
}

/** Stream preview (watermarked) to the owning client. Range-supported. */
function streamPreview(req, res) {
  const db = getDb();
  const d = db.prepare(`SELECT d.*, i.client_id FROM deliverables d
    JOIN invoices i ON i.id = d.invoice_id WHERE d.id = ? AND i.client_id = ?`)
    .get(req.params.id, req.user.client_id);
  if (!d) return res.status(404).json({ error: 'not found' });
  // Rows ingested before v2 stored the clean file as the preview of
  // non-video deliverables; never stream that while locked.
  if (!d.preview_path || (d.preview_path === d.clean_path && d.status !== 'unlocked')) {
    return res.status(404).json({ error: 'no preview' });
  }
  res.streamFile(d.preview_path, {
    contentType: mimeFor(d.preview_path),
    range: req.headers.range,
  });
}

/** Stream the clean file inline (for the unlocked player) with auth check. */
function streamClean(req, res) {
  const db = getDb();
  const d = db.prepare(`SELECT d.*, i.client_id FROM deliverables d
    JOIN invoices i ON i.id = d.invoice_id WHERE d.id = ? AND i.client_id = ? AND d.status = 'unlocked'`)
    .get(req.params.id, req.user.client_id);
  if (!d) return res.status(404).json({ error: 'not found' });
  res.streamFile(d.clean_path, {
    contentType: mimeFor(d.clean_path),
    range: req.headers.range,
  });
}

/** POST → mint a one-time signed link and redirect to it. */
function downloadClean(req, res) {
  const db = getDb();
  const d = db.prepare(`SELECT d.*, i.client_id FROM deliverables d
    JOIN invoices i ON i.id = d.invoice_id WHERE d.id = ? AND i.client_id = ? AND d.status = 'unlocked'`)
    .get(req.params.id, req.user.client_id);
  if (!d) return res.status(404).json({ error: 'not found' });
  const link = createAssetLink(d.id, { ttlSeconds: 3600, userId: req.user.id });
  res.redirect(`/download/${link.token}`);
}

/** Public (token-authed) download endpoint. */
function tokenDownload(req, res) {
  const v = verifyAssetLink(req.params.token);
  if (!v.ok) {
    return res.status(403).html(page({ title: 'Link invalid', user: null,
      body: `<h1>Download link invalid</h1><p>This link is ${esc(v.reason)}.
      Please request a fresh link from the portal.</p>` }));
  }
  const d = v.deliverable;
  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(d.invoice_id);
  recordDownload(v.link.id, d.id, inv.client_id, req.ip, req.headers['user-agent']);
  const dlName = `${d.title.replace(/[^A-Za-z0-9._-]+/g, '_')}${require('node:path').extname(d.clean_path)}`;
  res.streamFile(d.clean_path, { contentType: mimeFor(d.clean_path), downloadName: dlName });
}

function mimeFor(p) {
  const ext = require('node:path').extname(p).toLowerCase();
  return { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
           '.mkv': 'video/x-matroska', '.m4v': 'video/mp4' }[ext] || 'application/octet-stream';
}

function withClientCsrf(req) {
  return { ...req.user, csrfToken: req.session ? req.session.csrf_token : '' };
}

function portalInvoices(req, res) {
  const db = getDb();
  const invs = db.prepare(`SELECT * FROM invoices WHERE client_id = ? ORDER BY id DESC`).all(req.user.client_id);
  const trs = invs.map((i) => `
    <tr><td><a href="/portal/invoices/${i.id}">${esc(i.invoice_no)}</a></td>
    <td class="num">${fmtMoney(i.amount_due, i.currency)}</td>
    <td class="num">${fmtMoney(i.amount_settled, i.currency)}</td>
    <td>${esc(i.due_date)}</td>
    <td><span class="badge badge-${i.status === 'paid' || i.status === 'overpaid' ? 'good' : i.status === 'partially_paid' ? 'warn' : 'neutral'}">${esc(i.status)}</span></td></tr>`).join('');
  const body = `
<h1>My invoices</h1>
<div class="card">
<table class="table">
  <thead><tr><th>Invoice</th><th class="num">Amount</th><th class="num">Received</th><th>Due date</th><th>Status</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="5" class="muted">None</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'My invoices', user: withClientCsrf(req), body, activeNav: 'portal-invoices' }));
}

module.exports = {
  requireClient, portalHome, portalInvoice, streamPreview, streamClean,
  downloadClean, tokenDownload, portalInvoices,
};
