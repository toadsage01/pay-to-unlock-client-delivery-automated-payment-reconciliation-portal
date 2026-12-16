'use strict';
// src/routes/clients.js — client detail: virtual accounts + ClickUp release
// destination. Replaces the "register VAs via SQL" step in the runbook.

const { page } = require('./layout');
const { esc, fmtMoney } = require('../lib/util');
const { getDb } = require('../lib/db');
const { can } = require('../lib/rbac');
const { withCsrf } = require('./pages');
const clientsLib = require('../lib/clients');
const release = require('../lib/release');
const clickup = require('../integrations/clickup');
const config = require('../lib/config');
const { flashFromQuery } = require('./flash');

function forbidden(req, res, perm) {
  return res.status(403).html(page({ title: 'Forbidden', user: withCsrf(req),
    body: `<h1>403</h1><p>Missing permission <code>${esc(perm)}</code>.</p>` }));
}

function loadClient(id) {
  return getDb().prepare('SELECT * FROM clients WHERE id = ?').get(Number(id));
}

function clientDetail(req, res, { errors = [], form = null } = {}) {
  const db = getDb();
  const c = loadClient(req.params.id);
  if (!c) return res.status(404).html(page({ title: 'Not found', user: withCsrf(req), body: '<h1>Client not found</h1>' }));
  const vas = db.prepare(`SELECT va.*, (SELECT COUNT(*) FROM payments p WHERE p.va_id = va.id) AS payments
    FROM virtual_accounts va WHERE va.client_id = ? ORDER BY va.status, va.provider, va.currency`).all(c.id);
  const invoices = db.prepare(`SELECT * FROM invoices WHERE client_id = ? ORDER BY id DESC LIMIT 15`).all(c.id);
  const s = release.getSettings(c.id);
  const recent = db.prepare(`SELECT r.*, i.invoice_no FROM releases r JOIN invoices i ON i.id = r.invoice_id
    WHERE r.client_id = ? ORDER BY r.id DESC LIMIT 10`).all(c.id);
  const csrf = esc(req.session.csrf_token);
  const canEdit = can(req.user, 'client.edit');

  const vaRows = vas.map((v) => `
    <tr class="${v.status === 'inactive' ? 'muted' : ''}">
      <td>${esc(v.provider)}</td><td>${esc(v.currency)}</td>
      <td><code>${esc(v.va_number)}</code></td><td>${esc(v.va_label || '—')}</td>
      <td class="num">${v.payments}</td>
      <td><span class="badge badge-${v.status === 'active' ? 'good' : 'neutral'}">${esc(v.status)}</span></td>
      <td>${canEdit ? `
        <form method="post" action="/clients/${c.id}/vas/${v.id}/status" class="inline-form">
          <input type="hidden" name="_csrf" value="${csrf}">
          <input type="hidden" name="active" value="${v.status === 'active' ? '0' : '1'}">
          <button class="btn btn-sm">${v.status === 'active' ? 'Deactivate' : 'Reactivate'}</button>
        </form>` : ''}</td>
    </tr>`).join('');

  const f = form || {
    destination: s?.destination || 'chat', location_type: s?.location_type || 'list',
    location_id: s?.location_id || '', channel_id: (s && !s.location_id && s.channel_id) || '', task_id: s?.task_id || '',
    enabled: s ? String(s.enabled) : '1', link_ttl_hours: s?.link_ttl_hours ?? '',
  };
  const sel = (a, b) => (String(a) === String(b) ? ' selected' : '');

  const statusLine = !s
    ? '<p class="flash flash-warn">No release destination yet. Paid deliverables for this client will wait as <strong>blocked</strong> until one is saved.</p>'
    : `<p class="muted">Currently: <strong>${esc(release.describeTarget(s))}</strong>${s.channel_id && s.location_id ? ` · resolved channel <code>${esc(s.channel_id)}</code>` : ''}</p>`;

  const releaseRows = recent.map((r) => `
    <tr><td><a href="/invoices/${r.invoice_id}">${esc(r.invoice_no)}</a></td>
      <td>${esc(r.trigger)}</td>
      <td><span class="badge badge-${release.STATUS_BADGE[r.status]}">${esc(r.status)}</span></td>
      <td class="muted small">${esc((r.sent_at || r.updated_at).slice(0, 16).replace('T', ' '))}</td>
      <td class="muted small">${esc(r.last_error || '')}</td></tr>`).join('');

  const invRows = invoices.map((i) => `
    <tr><td><a href="/invoices/${i.id}">${esc(i.invoice_no)}</a></td>
      <td class="num">${fmtMoney(i.amount_due, i.currency)}</td>
      <td>${esc(i.status)}</td><td>${esc(i.due_date)}</td></tr>`).join('');

  const errHtml = errors.length
    ? `<div class="flash flash-error">${errors.map(esc).join('<br>')}</div>` : '';

  const body = `
<p class="muted"><a href="/clients">← Clients</a></p>
<h1>${esc(c.name)} <span class="muted small">${esc(c.company || '')}</span></h1>
${errHtml}
<div class="grid-2">
  <section class="card">
    <h2>Virtual accounts</h2>
    <p class="muted small">Payments into these accounts are attributed to ${esc(c.name)} automatically.
    Registering an account also re-checks earlier payments into it that couldn't be attributed.</p>
    <table class="table">
      <thead><tr><th>Provider</th><th>CCY</th><th>Account</th><th>Label</th><th class="num">Payments</th><th>Status</th><th></th></tr></thead>
      <tbody>${vaRows || '<tr><td colspan="7" class="muted">None registered — payments will rely on references and names only</td></tr>'}</tbody>
    </table>
    ${canEdit ? `
    <h3>Register an account</h3>
    <form method="post" action="/clients/${c.id}/vas" class="stack">
      <input type="hidden" name="_csrf" value="${csrf}">
      <div class="grid-2">
        <label>Provider <select name="provider">
          <option value="skydo">Skydo</option><option value="infinity">Infinity</option><option value="manual">Other / bank</option>
        </select></label>
        <label>Currency <select name="currency">
          ${['USD', 'EUR', 'GBP', 'SGD', 'AUD', 'CAD', 'INR'].map((x) => `<option${sel(x, c.billing_currency)}>${x}</option>`).join('')}
        </select></label>
        <label>Account number <input name="va_number" required placeholder="e.g. SKY-EUR-88012345"></label>
        <label>Label <input name="va_label" placeholder="e.g. SEPA (EUR)"></label>
      </div>
      <button class="btn btn-primary" type="submit">Register account</button>
    </form>` : ''}
  </section>

  <section class="card">
    <h2>Release to client (ClickUp)</h2>
    <p class="muted small">When a payment unlocks this client's files, the download links are posted here automatically.
    Mode: <strong>${esc(config.RELEASE_MODE)}</strong>${config.RELEASE_MODE === 'shadow' ? ' — nothing reaches the client yet' : ''}
    ${clickup.isConfigured() ? '' : ' · <span class="badge badge-warn">ClickUp API not configured</span>'}</p>
    ${statusLine}
    ${canEdit ? `
    <form method="post" action="/clients/${c.id}/release-settings" class="stack">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>Post as
        <select name="destination">
          <option value="chat"${sel(f.destination, 'chat')}>Chat message in the project channel</option>
          <option value="task_comment"${sel(f.destination, 'task_comment')}>Comment on a task (fallback)</option>
        </select></label>
      <div class="grid-2">
        <label>Channel lives on a
          <select name="location_type">
            <option value="list"${sel(f.location_type, 'list')}>List</option>
            <option value="folder"${sel(f.location_type, 'folder')}>Folder</option>
            <option value="space"${sel(f.location_type, 'space')}>Space</option>
          </select></label>
        <label>…with id <input name="location_id" value="${esc(f.location_id)}" placeholder="e.g. 901234567"></label>
        <label>…or a channel id <input name="channel_id" value="${esc(f.channel_id)}" placeholder="only if the channel isn't tied to a List/Folder/Space"></label>
        <label>Task id (task-comment mode) <input name="task_id" value="${esc(f.task_id)}" placeholder="e.g. 86abc123"></label>
        <label>Link lifetime (hours) <input name="link_ttl_hours" value="${esc(f.link_ttl_hours)}" placeholder="${config.RELEASE_LINK_TTL_HOURS} (default)" inputmode="numeric"></label>
        <label>Automatic release
          <select name="enabled">
            <option value="1"${sel(f.enabled, '1')}>On</option>
            <option value="0"${sel(f.enabled, '0')}>Off — finance sends manually</option>
          </select></label>
      </div>
      <p class="muted small">The id is the number in the ClickUp URL of the List/Folder/Space whose channel the client is in
      (e.g. <code>app.clickup.com/9001/v/li/<strong>901234567</strong></code>).</p>
      <div class="toolbar">
        <button class="btn btn-primary" type="submit">Save destination</button>
      </div>
    </form>
    ${s && s.destination === 'chat' && s.location_id ? `
    <form method="post" action="/clients/${c.id}/release-settings/verify" class="inline-form">
      <input type="hidden" name="_csrf" value="${csrf}">
      <button class="btn btn-sm" type="submit">Check channel (posts nothing)</button>
    </form>` : ''}` : ''}
    <h3>Recent releases</h3>
    <table class="table">
      <thead><tr><th>Invoice</th><th>Trigger</th><th>Status</th><th>When</th><th>Note</th></tr></thead>
      <tbody>${releaseRows || '<tr><td colspan="5" class="muted">None yet</td></tr>'}</tbody>
    </table>
  </section>
</div>
<section class="card">
  <h2>Invoices</h2>
  <table class="table">
    <thead><tr><th>Invoice</th><th class="num">Amount</th><th>Status</th><th>Due</th></tr></thead>
    <tbody>${invRows || '<tr><td colspan="4" class="muted">None</td></tr>'}</tbody>
  </table>
</section>`;
  res.status(errors.length ? 400 : 200).html(page({ title: c.name, user: withCsrf(req), body,
    activeNav: 'clients', flash: flashFromQuery(req.query) }));
}

async function addVa(req, res) {
  if (!can(req.user, 'client.edit')) return forbidden(req, res, 'client.edit');
  if (!loadClient(req.params.id)) return res.status(404).json({ error: 'client not found' });
  const r = clientsLib.addVirtualAccount(Number(req.params.id), req.body,
    { userId: req.user.id, actorLabel: req.user.email });
  if (!r.ok) return clientDetail(req, res, { errors: r.errors });
  const q = r.backfilled
    ? `?msg=va_added_backfill&n=${r.backfilled}&m=${r.recon.auto_applied || 0}` : '?msg=va_added';
  res.redirect(`/clients/${req.params.id}${q}`);
}

async function vaStatus(req, res) {
  if (!can(req.user, 'client.edit')) return forbidden(req, res, 'client.edit');
  const va = getDb().prepare('SELECT * FROM virtual_accounts WHERE id = ? AND client_id = ?')
    .get(Number(req.params.vaId), Number(req.params.id));
  if (!va) return res.status(404).json({ error: 'account not found' });
  clientsLib.setVirtualAccountStatus(va.id, req.body.active === '1',
    { userId: req.user.id, actorLabel: req.user.email });
  res.redirect(`/clients/${req.params.id}`);
}

async function saveReleaseSettings(req, res) {
  if (!can(req.user, 'client.edit')) return forbidden(req, res, 'client.edit');
  if (!loadClient(req.params.id)) return res.status(404).json({ error: 'client not found' });
  const r = release.saveSettings(Number(req.params.id), req.body, { userId: req.user.id, actorLabel: req.user.email });
  if (!r.ok) return clientDetail(req, res, { errors: r.errors, form: req.body });
  if (r.unblocked) release.dispatchDue().catch(() => {});
  res.redirect(`/clients/${req.params.id}?msg=${r.unblocked ? 'release_saved_unblocked' : 'release_saved'}&n=${r.unblocked || 0}`);
}

async function verifyReleaseSettings(req, res) {
  if (!can(req.user, 'client.edit')) return forbidden(req, res, 'client.edit');
  if (!loadClient(req.params.id)) return res.status(404).json({ error: 'client not found' });
  const r = await release.verifyDestination(Number(req.params.id), { userId: req.user.id, actorLabel: req.user.email });
  if (!r.ok) return clientDetail(req, res, { errors: [`Channel check failed: ${r.error}`] });
  res.redirect(`/clients/${req.params.id}?msg=release_verified`);
}

module.exports = { clientDetail, addVa, vaStatus, saveReleaseSettings, verifyReleaseSettings };
