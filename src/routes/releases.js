'use strict';
// src/routes/releases.js — release log (what went to which client, when),
// plus the two human levers: retry a stuck release, resend fresh links.

const { page } = require('./layout');
const { esc } = require('../lib/util');
const { getDb } = require('../lib/db');
const { can } = require('../lib/rbac');
const release = require('../lib/release');
const config = require('../lib/config');
const { flashFromQuery } = require('./flash');

const withCsrf = (req) => require('./pages').withCsrf(req);

function forbidden(req, res, perm) {
  return res.status(403).html(page({ title: 'Forbidden', user: withCsrf(req),
    body: `<h1>403</h1><p>Missing permission <code>${esc(perm)}</code>.</p>` }));
}

const FILTERS = {
  attention: ['blocked', 'dead', 'failed'],
  queued: ['pending', 'sending'],
  sent: ['sent'],
  shadowed: ['shadowed'],
  all: null,
};

function when(iso) { return iso ? esc(iso.slice(0, 16).replace('T', ' ')) : '—'; }

function actionButtons(req, r) {
  if (!can(req.user, 'release.manage')) return '';
  const csrf = esc(req.session.csrf_token);
  const out = [];
  if (['failed', 'dead', 'blocked'].includes(r.status)) {
    out.push(`<form method="post" action="/releases/${r.id}/retry" class="inline-form">
      <input type="hidden" name="_csrf" value="${csrf}"><button class="btn btn-sm btn-primary">Retry now</button></form>`);
  }
  return out.join(' ');
}

/** Release table used on the invoice page and the /releases log. */
function releaseRows(req, rows, { showInvoice = false } = {}) {
  return rows.map((r) => `
    <tr>
      ${showInvoice ? `<td><a href="/invoices/${r.invoice_id}">${esc(r.invoice_no)}</a><div class="muted small">${esc(r.client_name || '')}</div></td>` : ''}
      <td>#${r.id} <span class="muted small">${esc(r.trigger)}</span></td>
      <td><span class="badge badge-${release.STATUS_BADGE[r.status] || 'neutral'}">${esc(r.status)}</span>
        ${r.mode ? `<div class="muted small">${esc(r.mode)}${r.destination ? ` · ${esc(r.destination.replace('_', ' '))}` : ''}</div>` : ''}</td>
      <td class="num">${r.attempts}</td>
      <td class="muted small">${r.sent_at ? `sent ${when(r.sent_at)}` : `updated ${when(r.updated_at)}`}
        ${r.status === 'failed' && r.next_attempt_at ? `<div>next try ${when(r.next_attempt_at)}</div>` : ''}
        ${r.link_expires_at ? `<div>links expire ${when(r.link_expires_at)}</div>` : ''}</td>
      <td class="small">${r.last_error ? esc(r.last_error) : ''}
        ${r.message_preview ? `<details><summary>Message</summary><pre class="preview">${esc(r.message_preview)}</pre></details>` : ''}</td>
      <td>${actionButtons(req, r)}</td>
    </tr>`).join('');
}

const TABLE_HEAD = (showInvoice) => `<thead><tr>${showInvoice ? '<th>Invoice</th>' : ''}<th>Release</th><th>Status</th>
  <th class="num">Tries</th><th>When</th><th>Detail</th><th></th></tr></thead>`;

/** Invoice-page section. */
function invoiceSection(req, inv) {
  if (!can(req.user, 'release.read')) return '';
  const rows = release.releasesForInvoice(inv.id);
  const unlocked = getDb().prepare(`SELECT COUNT(*) c FROM deliverables WHERE invoice_id = ? AND status = 'unlocked'`)
    .get(inv.id).c;
  const open = rows.some((r) => ['pending', 'sending', 'failed', 'blocked'].includes(r.status));
  const anySent = rows.some((r) => r.status === 'sent');
  const canSend = unlocked > 0 && !open && can(req.user, 'release.manage') && config.RELEASE_MODE !== 'off';
  return `
    <h2>Client release <span class="muted small">mode: ${esc(config.RELEASE_MODE)}</span></h2>
    ${rows.length ? `<table class="table">${TABLE_HEAD(false)}<tbody>${releaseRows(req, rows)}</tbody></table>`
      : `<p class="muted">${unlocked ? 'Nothing sent yet.' : 'Links go out automatically when the deliverables unlock.'}</p>`}
    ${canSend ? `
    <form method="post" action="/invoices/${inv.id}/release" class="inline-form">
      <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
      <button class="btn btn-sm">${anySent ? 'Resend fresh links' : 'Send links to client'}</button>
    </form>` : ''}`;
}

function releasesPage(req, res) {
  if (!can(req.user, 'release.read')) return forbidden(req, res, 'release.read');
  const db = getDb();
  const filter = Object.prototype.hasOwnProperty.call(FILTERS, req.query.status) ? req.query.status : 'attention';
  const statuses = FILTERS[filter];
  const where = statuses ? `WHERE r.status IN (${statuses.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT r.*, i.invoice_no, c.name AS client_name FROM releases r
    JOIN invoices i ON i.id = r.invoice_id JOIN clients c ON c.id = r.client_id
    ${where} ORDER BY r.id DESC LIMIT 200`).all(...(statuses || []));
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) c FROM releases GROUP BY status').all()
    .map((x) => [x.status, x.c]));
  const n = (list) => (list || Object.keys(counts)).reduce((a, s) => a + (counts[s] || 0), 0);
  const tabs = Object.keys(FILTERS).map((k) => `<a class="btn btn-sm ${k === filter ? 'btn-primary' : ''}"
    href="/releases?status=${k}">${esc(k)} (${n(FILTERS[k])})</a>`).join(' ');

  const body = `
<h1>Client releases</h1>
<p class="muted">Every time a payment unlocks files, the download links are posted to the client's ClickUp channel.
Mode: <strong>${esc(config.RELEASE_MODE)}</strong>.
${config.RELEASE_MODE === 'shadow' ? 'Shadow mode composes each message but never sends it to the client — compare with what you sent manually, then switch to live.' : ''}</p>
<div class="toolbar">${tabs}</div>
<div class="card">
<table class="table">${TABLE_HEAD(true)}
  <tbody>${releaseRows(req, rows, { showInvoice: true }) || `<tr><td colspan="7" class="muted">${filter === 'attention' ? 'Nothing needs attention.' : 'None'}</td></tr>`}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Releases', user: withCsrf(req), body, activeNav: 'releases', flash: flashFromQuery(req.query) }));
}

async function retryAction(req, res) {
  if (!can(req.user, 'release.manage')) return forbidden(req, res, 'release.manage');
  try {
    const r = release.requeue(Number(req.params.id), { userId: req.user.id, actorLabel: req.user.email });
    await release.dispatchDue();
    res.redirect(`/invoices/${r.invoiceId}?msg=release_requeued`);
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message });
  }
}

async function resendAction(req, res) {
  if (!can(req.user, 'release.manage')) return forbidden(req, res, 'release.manage');
  const invId = Number(req.params.id);
  if (!getDb().prepare('SELECT id FROM invoices WHERE id = ?').get(invId)) return res.status(404).json({ error: 'invoice not found' });
  try {
    release.requestResend(invId, { userId: req.user.id, actorLabel: req.user.email });
    await release.dispatchDue();
    res.redirect(`/invoices/${invId}?msg=release_resend`);
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message });
  }
}

module.exports = { releasesPage, retryAction, resendAction, invoiceSection };
