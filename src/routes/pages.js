'use strict';
// src/routes/pages.js — staff dashboard + invoices + payments + clients + audit.

const { page } = require('./layout');
const { esc, fmtMoney } = require('../lib/util');
const { getDb } = require('../lib/db');
const { can } = require('../lib/rbac');

function requireStaff(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!['admin', 'finance', 'cbo', 'viewer'].includes(req.user.role)) {
    return res.redirect('/portal');
  }
  next();
}

function requirePerm(perm) {
  return (req, res, next) => {
    if (!req.user) return res.redirect('/login');
    if (!can(req.user, perm)) {
      return res.status(403).html(page({ title: 'Forbidden', user: req.user,
        body: '<h1>403</h1><p>You do not have permission for this action.</p>' }));
    }
    next();
  };
}

// ── Dashboard ─────────────────────────────────────────────────────────────────

function dashboard(req, res) {
  const db = getDb();
  // Receivables are kept per currency: summing USD + EUR + GBP minor units
  // into one number (and labelling it INR) was meaningless.
  const perCcy = (where) => {
    const rows = db.prepare(`SELECT currency, COUNT(*) c, SUM(amount_due - amount_settled) v
      FROM invoices WHERE ${where} GROUP BY currency ORDER BY SUM(amount_due - amount_settled) DESC`).all();
    return { c: rows.reduce((a, r) => a + r.c, 0), rows };
  };
  const ccyLines = (x) => (x.rows.length
    ? x.rows.map((r) => `<div>${fmtMoney(r.v, r.currency)}</div>`).join('') : fmtMoney(0, 'INR'));
  const kpis = {
    openInvoices: perCcy(`status IN ('sent','partially_paid')`),
    overdue: perCcy(`status IN ('sent','partially_paid') AND due_date < date('now')`),
    releaseAttention: db.prepare(`SELECT COUNT(*) c FROM releases WHERE status IN ('blocked','dead','failed')`).get(),
    released30: db.prepare(`SELECT COUNT(*) c FROM releases WHERE status = 'sent' AND sent_at > datetime('now','-30 days')`).get(),
    reviewQueue: db.prepare(`SELECT COUNT(*) c FROM payments WHERE status = 'review'`).get(),
    unmatched: db.prepare(`SELECT COUNT(*) c FROM payments WHERE status = 'orphan'`).get(),
    unlocked30: db.prepare(`SELECT COUNT(*) c FROM unlocks WHERE unlocked_at > datetime('now','-30 days')`).get(),
    autoMatch30: db.prepare(`SELECT COUNT(*) c FROM allocations WHERE auto_applied = 1 AND decided_at > datetime('now','-30 days')`).get(),
    human30: db.prepare(`SELECT COUNT(*) c FROM allocations WHERE auto_applied = 0 AND decided_at > datetime('now','-30 days')`).get(),
    collected30: db.prepare(`SELECT COALESCE(SUM(settled_inr),0) v FROM payments
      WHERE payment_date >= date('now','-30 days')`).get(),
  };
  const recentPayments = db.prepare(`
    SELECT p.*, c.name AS client_name FROM payments p LEFT JOIN clients c ON c.id = p.client_id
    ORDER BY p.id DESC LIMIT 8`).all();
  const recentAudit = db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT 10`).all();

  const rows = recentPayments.map((p) => `
    <tr>
      <td><a href="/payments/${p.id}">${esc(p.provider)}/${esc(p.provider_payment_id || p.id)}</a></td>
      <td>${esc(p.client_name || p.payer_name || '—')}</td>
      <td class="num">${fmtMoney(p.amount, p.currency)}</td>
      <td>${esc(p.payment_date)}</td>
      <td><span class="badge badge-${statusBadge(p.status)}">${esc(p.status)}</span></td>
    </tr>`).join('');

  const auditRows = recentAudit.map((a) => `
    <tr><td class="muted">${esc(a.occurred_at.slice(0, 19).replace('T', ' '))}</td>
    <td>${esc(a.actor_label || a.actor_type)}</td>
    <td><code>${esc(a.action)}</code></td>
    <td>${esc(a.entity_type)}#${esc(a.entity_id ?? '')}</td></tr>`).join('');

  const body = `
<h1>Finance dashboard</h1>
<div class="kpi-grid">
  <div class="kpi"><div class="kpi-label">Open receivables</div>
    <div class="kpi-value kpi-multi">${ccyLines(kpis.openInvoices)}</div>
    <div class="kpi-sub">${kpis.openInvoices.c} invoices</div></div>
  <div class="kpi ${kpis.overdue.c > 0 ? 'kpi-warn' : ''}"><div class="kpi-label">Overdue</div>
    <div class="kpi-value kpi-multi">${ccyLines(kpis.overdue)}</div>
    <div class="kpi-sub">${kpis.overdue.c} invoices</div></div>
  <div class="kpi"><div class="kpi-label">Collected (30d, INR settled)</div>
    <div class="kpi-value">${fmtMoney(kpis.collected30.v, 'INR')}</div>
    <div class="kpi-sub">&nbsp;</div></div>
  <div class="kpi ${kpis.reviewQueue.c > 0 ? 'kpi-warn' : ''}"><div class="kpi-label">Review queue</div>
    <div class="kpi-value">${kpis.reviewQueue.c}</div>
    <div class="kpi-sub">payments</div></div>
  <div class="kpi ${kpis.unmatched.c > 0 ? 'kpi-warn' : ''}"><div class="kpi-label">Unmatched</div>
    <div class="kpi-value">${kpis.unmatched.c}</div>
    <div class="kpi-sub">orphans</div></div>
  <div class="kpi kpi-good"><div class="kpi-label">Auto-matched (30d)</div>
    <div class="kpi-value">${kpis.autoMatch30.c}</div>
    <div class="kpi-sub">vs ${kpis.human30.c} manual</div></div>
  <div class="kpi kpi-good"><div class="kpi-label">Deliverables unlocked (30d)</div>
    <div class="kpi-value">${kpis.unlocked30.c}</div>
    <div class="kpi-sub">${kpis.released30.c} release(s) sent to clients</div></div>
  <a class="kpi kpi-link ${kpis.releaseAttention.c > 0 ? 'kpi-warn' : ''}" href="/releases"><div class="kpi-label">Releases needing attention</div>
    <div class="kpi-value">${kpis.releaseAttention.c}</div>
    <div class="kpi-sub">blocked / failed / dead</div></a>
</div>
${can(req.user, 'digest.post') ? `
<form method="post" action="/digest/post" class="inline-form" style="margin-bottom:1rem">
  <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
  <button class="btn btn-sm" type="submit">Post today's finance digest</button>
</form>` : ''}

<div class="grid-2">
  <section class="card">
    <h2>Recent payments</h2>
    <table class="table">
      <thead><tr><th>Payment</th><th>Client</th><th class="num">Amount</th><th>Date</th><th>Status</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="muted">No payments yet</td></tr>'}</tbody>
    </table>
  </section>
  <section class="card">
    <h2>Audit trail (latest)</h2>
    <table class="table">
      <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th></tr></thead>
      <tbody>${auditRows || '<tr><td colspan="4" class="muted">Empty</td></tr>'}</tbody>
    </table>
  </section>
</div>`;
  res.html(page({ title: 'Dashboard', user: withCsrf(req), body, activeNav: 'dashboard',
    flash: require('./flash').flashFromQuery(req.query) }));
}

function statusBadge(s) {
  return { allocated: 'good', matched: 'good', review: 'warn', orphan: 'bad',
           unallocated: 'neutral', refunded: 'bad', reversed: 'bad' }[s] || 'neutral';
}

// ── Invoices ──────────────────────────────────────────────────────────────────

function invoicesPage(req, res) {
  const db = getDb();
  const status = req.query.status || '';
  const rows = db.prepare(`
    SELECT i.*, c.name AS client_name,
      (SELECT COUNT(*) FROM deliverables d WHERE d.invoice_id = i.id) AS deliverable_count,
      (SELECT COUNT(*) FROM deliverables d WHERE d.invoice_id = i.id AND d.status='unlocked') AS unlocked_count
    FROM invoices i JOIN clients c ON c.id = i.client_id
    ${status ? "WHERE i.status = ?" : ''}
    ORDER BY i.id DESC LIMIT 200`).all(...(status ? [status] : []));

  const trs = rows.map((i) => `
    <tr>
      <td><a href="/invoices/${i.id}">${esc(i.invoice_no)}</a></td>
      <td>${esc(i.client_name)}</td>
      <td class="num">${fmtMoney(i.amount_due, i.currency)}</td>
      <td class="num">${fmtMoney(i.amount_settled, i.currency)}</td>
      <td>${esc(i.due_date)}</td>
      <td><span class="badge badge-${invoiceBadge(i.status)}">${esc(i.status)}</span></td>
      <td class="num">${i.deliverable_count ? `${i.unlocked_count}/${i.deliverable_count}` : '—'}</td>
    </tr>`).join('');

  const filters = ['', 'sent', 'partially_paid', 'paid', 'overpaid', 'void']
    .map((f) => `<a class="chip ${status === f ? 'chip-active' : ''}" href="/invoices${f ? `?status=${f}` : ''}">${f === '' ? 'All' : esc(f)}</a>`).join(' ');

  const canCreate = can(req.user, 'invoice.create');
  const body = `
<h1>Invoices</h1>
<div class="toolbar">${filters}${canCreate ? '<a class="btn btn-primary" href="/invoices/new">New invoice</a>' : ''}</div>
<div class="card">
<table class="table">
  <thead><tr><th>Invoice</th><th>Client</th><th class="num">Due</th><th class="num">Settled</th><th>Due date</th><th>Status</th><th>Unlocked</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="7" class="muted">No invoices</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Invoices', user: withCsrf(req), body, activeNav: 'invoices' }));
}

function invoiceBadge(s) {
  return { paid: 'good', overpaid: 'warn', partially_paid: 'warn', sent: 'neutral',
           draft: 'neutral', void: 'bad', uncollectible: 'bad' }[s] || 'neutral';
}

function invoiceDetail(req, res) {
  const db = getDb();
  const inv = db.prepare(`SELECT i.*, c.name AS client_name FROM invoices i
                          JOIN clients c ON c.id = i.client_id WHERE i.id = ?`).get(req.params.id);
  if (!inv) return res.status(404).html(page({ title: 'Not found', user: withCsrf(req), body: '<h1>Invoice not found</h1>' }));
  const dels = db.prepare('SELECT * FROM deliverables WHERE invoice_id = ?').all(inv.id);
  const allocs = db.prepare(`
    SELECT a.*, p.provider, p.provider_payment_id, p.currency AS pay_currency
    FROM allocations a JOIN payments p ON p.id = a.payment_id WHERE a.invoice_id = ?`).all(inv.id);
  const history = db.prepare(`SELECT * FROM audit_log WHERE entity_type='invoice' AND entity_id=? ORDER BY id DESC LIMIT 20`).all(inv.id);

  const delRows = dels.map((d) => `
    <tr>
      <td>${esc(d.title)}</td><td>${esc(d.kind)}</td>
      <td>${d.duration_seconds ? Number(d.duration_seconds).toFixed(0) + 's' : '—'}</td>
      <td><span class="badge badge-${d.status === 'unlocked' ? 'good' : 'neutral'}">${esc(d.status)}</span></td>
      <td>
        ${d.preview_path ? `<a class="btn btn-sm" href="/deliverables/${d.id}/preview">Preview</a>` : ''}
        ${d.status === 'unlocked' && can(req.user, 'asset.link')
          ? `<form method="post" action="/deliverables/${d.id}/link" class="inline-form">
             <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
             <button class="btn btn-sm btn-primary">Get clean link</button></form>` : ''}
        ${d.status === 'locked' && can(req.user, 'deliverable.unlock')
          ? `<form method="post" action="/deliverables/${d.id}/unlock" class="inline-form">
             <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
             <input type="hidden" name="reason" value="manual unlock from invoice page">
             <button class="btn btn-sm btn-warn">Manual unlock</button></form>` : ''}
      </td>
    </tr>`).join('');

  const allocRows = allocs.map((a) => `
    <tr><td><a href="/payments/${a.payment_id}">${esc(a.provider)}${a.provider_payment_id ? ' / ' + esc(a.provider_payment_id) : ''}</a></td>
    <td class="num">${fmtMoney(a.amount, inv.currency)}</td>
    <td>${a.auto_applied ? '<span class="badge badge-good">auto</span>' : '<span class="badge badge-neutral">human</span>'}</td>
    <td class="muted">${esc(a.decided_at.slice(0, 19).replace('T', ' '))}</td></tr>`).join('');

  const histRows = history.map((h) => `
    <tr><td class="muted">${esc(h.occurred_at.slice(0, 19).replace('T', ' '))}</td>
    <td>${esc(h.actor_label || h.actor_type)}</td><td><code>${esc(h.action)}</code></td></tr>`).join('');

  const body = `
<h1>${esc(inv.invoice_no)} <span class="badge badge-${invoiceBadge(inv.status)}">${esc(inv.status)}</span></h1>
<div class="grid-2">
  <section class="card">
    <h2>Details</h2>
    <dl class="kv">
      <dt>Client</dt><dd><a href="/clients/${inv.client_id}">${esc(inv.client_name)}</a></dd>
      <dt>Amount due</dt><dd>${fmtMoney(inv.amount_due, inv.currency)}</dd>
      <dt>Settled</dt><dd>${fmtMoney(inv.amount_settled, inv.currency)}</dd>
      <dt>Outstanding</dt><dd><strong>${fmtMoney(inv.amount_due - inv.amount_settled, inv.currency)}</strong></dd>
      <dt>Issued</dt><dd>${esc(inv.issued_at.slice(0, 10))}</dd>
      <dt>Due date</dt><dd>${esc(inv.due_date)}</dd>
      <dt>Purpose code</dt><dd>${esc(inv.purpose_code || '—')}</dd>
      <dt>Description</dt><dd>${esc(inv.description || '—')}</dd>
    </dl>
    ${can(req.user, 'deliverable.upload') ? `
    <h3>Attach deliverable</h3>
    <form method="post" action="/invoices/${inv.id}/deliverables?_csrf=${encodeURIComponent(req.session.csrf_token)}" enctype="multipart/form-data" class="stack">
      <label>Title <input type="text" name="title" required placeholder="Final cut — Brand film v3"></label>
      <label>Video file <input type="file" name="file" accept="video/*" required></label>
      <button class="btn btn-primary" type="submit">Upload & watermark preview</button>
    </form>` : ''}
  </section>
  <section class="card">
    <h2>Deliverables (pay-to-unlock)</h2>
    <table class="table">
      <thead><tr><th>Title</th><th>Kind</th><th>Length</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>${delRows || '<tr><td colspan="5" class="muted">None attached</td></tr>'}</tbody>
    </table>
    <h2>Allocations</h2>
    <table class="table">
      <thead><tr><th>Payment</th><th class="num">Amount</th><th>Mode</th><th>When</th></tr></thead>
      <tbody>${allocRows || '<tr><td colspan="4" class="muted">None</td></tr>'}</tbody>
    </table>
    ${require('./releases').invoiceSection(req, inv)}
    <h2>History</h2>
    <table class="table">
      <thead><tr><th>When</th><th>Actor</th><th>Action</th></tr></thead>
      <tbody>${histRows || '<tr><td colspan="3" class="muted">None</td></tr>'}</tbody>
    </table>
  </section>
</div>`;
  res.html(page({ title: inv.invoice_no, user: withCsrf(req), body, activeNav: 'invoices',
    flash: require('./flash').flashFromQuery(req.query) }));
}

// ── Payments ──────────────────────────────────────────────────────────────────

function paymentsPage(req, res) {
  const db = getDb();
  const status = req.query.status || '';
  const rows = db.prepare(`
    SELECT p.*, c.name AS client_name FROM payments p LEFT JOIN clients c ON c.id = p.client_id
    ${status ? 'WHERE p.status = ?' : ''} ORDER BY p.id DESC LIMIT 200`).all(...(status ? [status] : []));
  const trs = rows.map((p) => `
    <tr>
      <td><a href="/payments/${p.id}">${esc(p.provider)}${p.provider_payment_id ? ' / ' + esc(p.provider_payment_id) : '#' + p.id}</a></td>
      <td>${esc(p.client_name || p.payer_name || '—')}</td>
      <td class="num">${fmtMoney(p.amount, p.currency)}</td>
      ${p.settled_inr !== null ? `<td class="num">${fmtMoney(p.settled_inr, 'INR')}</td>` : '<td class="muted">—</td>'}
      <td>${esc(p.payment_date)}</td>
      <td><span class="badge badge-${statusBadge(p.status)}">${esc(p.status)}</span></td>
      <td class="muted">${esc(p.source)}</td>
    </tr>`).join('');
  const filters = ['', 'unallocated', 'review', 'allocated', 'orphan']
    .map((f) => `<a class="chip ${status === f ? 'chip-active' : ''}" href="/payments${f ? `?status=${f}` : ''}">${f === '' ? 'All' : esc(f)}</a>`).join(' ');
  const body = `
<h1>Payments</h1>
<div class="toolbar">${filters}
  ${can(req.user, 'payment.import') ? '<a class="btn" href="/payments/import">Import export (.xlsx / .csv)</a>' : ''}
  ${can(req.user, 'payment.manual') ? '<a class="btn" href="/payments/manual">Manual entry</a>' : ''}
  ${can(req.user, 'recon.run') ? `<form method="post" action="/recon/run" class="inline-form">
      <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
      <button class="btn btn-primary">Run reconciliation</button></form>` : ''}
</div>
<div class="card">
<table class="table">
  <thead><tr><th>Payment</th><th>Client</th><th class="num">Amount</th><th class="num">INR settled</th><th>Date</th><th>Status</th><th>Source</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="7" class="muted">No payments</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Payments', user: withCsrf(req), body, activeNav: 'payments' }));
}

function paymentDetail(req, res) {
  const db = getDb();
  const p = db.prepare(`SELECT p.*, c.name AS client_name, va.va_number, va.provider AS va_provider
    FROM payments p LEFT JOIN clients c ON c.id = p.client_id
    LEFT JOIN virtual_accounts va ON va.id = p.va_id WHERE p.id = ?`).get(req.params.id);
  if (!p) return res.status(404).html(page({ title: 'Not found', user: withCsrf(req), body: '<h1>Payment not found</h1>' }));
  const cands = db.prepare(`SELECT mc.*, i.invoice_no, i.currency AS inv_currency, i.amount_due, i.amount_settled
    FROM match_candidates mc LEFT JOIN invoices i ON i.id = mc.invoice_id
    WHERE mc.payment_id = ? ORDER BY mc.confidence DESC`).all(p.id);
  const allocs = db.prepare(`SELECT a.*, i.invoice_no FROM allocations a
    JOIN invoices i ON i.id = a.invoice_id WHERE a.payment_id = ?`).all(p.id);

  const candRows = cands.map((c) => `
    <tr>
      <td>${c.invoice_no ? `<a href="/invoices/${c.invoice_id}">${esc(c.invoice_no)}</a>` : '—'}</td>
      <td><code>${esc(c.rule)}</code></td>
      <td class="num">${(c.confidence * 100).toFixed(0)}%</td>
      <td><span class="badge badge-${c.status === 'accepted' ? 'good' : c.status === 'rejected' ? 'bad' : 'neutral'}">${esc(c.status)}</span></td>
      <td>
        ${c.status === 'suggested' && can(req.user, 'recon.review') ? `
        <form method="post" action="/review/${p.id}/accept" class="inline-form">
          <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
          <input type="hidden" name="candidate_id" value="${c.id}">
          <button class="btn btn-sm btn-primary">Accept match</button>
        </form>` : ''}
      </td>
      <td class="muted small">${esc(shorten(c.detail, 90))}</td>
    </tr>`).join('');

  const allocRows = allocs.map((a) => `
    <tr><td><a href="/invoices/${a.invoice_id}">${esc(a.invoice_no)}</a></td>
    <td class="num">${fmtMoney(a.amount, p.currency)}</td>
    <td>${a.auto_applied ? 'auto' : 'human'}</td>
    <td class="muted">${esc(a.decided_at.slice(0, 19).replace('T', ' '))}</td></tr>`).join('');

  const body = `
<h1>Payment ${esc(p.provider)}${p.provider_payment_id ? ' / ' + esc(p.provider_payment_id) : '#' + p.id}</h1>
<div class="grid-2">
  <section class="card">
    <h2>Details</h2>
    <dl class="kv">
      <dt>Status</dt><dd><span class="badge badge-${statusBadge(p.status)}">${esc(p.status)}</span></dd>
      <dt>Amount</dt><dd>${fmtMoney(p.amount, p.currency)}</dd>
      ${p.settled_inr !== null ? `<dt>INR settled</dt><dd>${fmtMoney(p.settled_inr, 'INR')}</dd>` : ''}
      ${p.fx_rate ? `<dt>FX rate</dt><dd>${p.fx_rate} INR/${esc(p.currency)}</dd>` : ''}
      ${p.fee_minor !== null ? `<dt>Provider fee</dt><dd>${fmtMoney(p.fee_minor, p.currency)}</dd>` : ''}
      <dt>Payer</dt><dd>${esc(p.payer_name || '—')}</dd>
      <dt>Reference</dt><dd>${esc(p.payer_reference || '—')}</dd>
      <dt>Value date</dt><dd>${esc(p.payment_date)}</dd>
      <dt>Virtual account</dt><dd>${esc(p.va_number ? `${p.va_number} (${p.va_provider})` : '—')}</dd>
      <dt>Client</dt><dd>${esc(p.client_name || 'unresolved')}</dd>
      <dt>FIRA</dt><dd>${esc(p.fira_ref || '—')}</dd>
      <dt>Source</dt><dd>${esc(p.source)}</dd>
    </dl>
    ${p.status === 'orphan' && can(req.user, 'recon.review') ? `
    <form method="post" action="/review/${p.id}/reject" class="inline-form">
      <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
      <input type="hidden" name="note" value="confirmed orphan by reviewer">
      <button class="btn btn-sm">Mark reviewed (orphan)</button>
    </form>` : ''}
  </section>
  <section class="card">
    <h2>Match candidates</h2>
    <table class="table">
      <thead><tr><th>Invoice</th><th>Rule</th><th>Confidence</th><th>Status</th><th></th><th>Why</th></tr></thead>
      <tbody>${candRows || '<tr><td colspan="6" class="muted">No candidates generated yet</td></tr>'}</tbody>
    </table>
    <h2>Allocations</h2>
    <table class="table">
      <thead><tr><th>Invoice</th><th class="num">Amount</th><th>Mode</th><th>When</th></tr></thead>
      <tbody>${allocRows || '<tr><td colspan="4" class="muted">None</td></tr>'}</tbody>
    </table>
  </section>
</div>`;
  res.html(page({ title: 'Payment', user: withCsrf(req), body, activeNav: 'payments' }));
}

function shorten(s, n) {
  if (!s) return '';
  const t = String(s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// ── Review queue ──────────────────────────────────────────────────────────────

function reviewQueuePage(req, res) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT p.*, c.name AS client_name FROM payments p LEFT JOIN clients c ON c.id = p.client_id
    WHERE p.status IN ('review','orphan') ORDER BY p.id DESC LIMIT 200`).all();
  const trs = rows.map((p) => {
    const cands = db.prepare(`SELECT mc.*, i.invoice_no, i.amount_due - i.amount_settled AS outstanding, i.currency AS inv_ccy
      FROM match_candidates mc LEFT JOIN invoices i ON i.id = mc.invoice_id
      WHERE mc.payment_id = ? AND mc.status = 'suggested' ORDER BY mc.confidence DESC LIMIT 3`).all(p.id);
    const candHtml = cands.map((c) => `
      <div class="cand">
        <div><a href="/invoices/${c.invoice_id}">${esc(c.invoice_no || '?')}</a>
          <span class="muted small">${fmtMoney(c.outstanding || 0, c.inv_ccy || 'INR')}</span></div>
        <span class="badge badge-neutral">${(c.confidence * 100).toFixed(0)}% · ${esc(c.rule)}</span>
        <form method="post" action="/review/${p.id}/accept" class="inline-form">
          <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
          <input type="hidden" name="candidate_id" value="${c.id}">
          <button class="btn btn-sm btn-primary">Accept</button>
        </form>
      </div>`).join('') || '<span class="muted small">no candidates</span>';
    return `
    <tr>
      <td><a href="/payments/${p.id}">${esc(p.provider)}${p.provider_payment_id ? ' / ' + esc(p.provider_payment_id) : '#' + p.id}</a><br>
          <span class="muted small">${esc(p.payer_name || '')} ${esc(p.payer_reference || '')}</span></td>
      <td class="num">${fmtMoney(p.amount, p.currency)}<br>
          ${p.settled_inr !== null ? `<span class="muted small">${fmtMoney(p.settled_inr, 'INR')} INR</span>` : ''}</td>
      <td>${esc(p.payment_date)}</td>
      <td><span class="badge badge-${statusBadge(p.status)}">${esc(p.status)}</span></td>
      <td>${candHtml}</td>
    </tr>`;
  }).join('');

  const body = `
<h1>Review queue</h1>
<p class="muted">Payments the engine could not confidently auto-match. Accept a candidate,
open the payment to allocate manually, or mark as orphan.</p>
<div class="card">
<table class="table">
  <thead><tr><th>Payment</th><th class="num">Amount</th><th>Date</th><th>Status</th><th>Candidates</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="5" class="muted">Queue is empty 🎉</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Review queue', user: withCsrf(req), body, activeNav: 'review' }));
}

// ── Clients ───────────────────────────────────────────────────────────────────

function clientsPage(req, res) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT c.*,
      (SELECT COUNT(*) FROM virtual_accounts va WHERE va.client_id = c.id AND va.status = 'active') AS va_count,
      (SELECT CASE WHEN rs.enabled = 0 THEN 'off' ELSE rs.destination END FROM release_settings rs WHERE rs.client_id = c.id) AS release_dest,
      (SELECT COUNT(*) FROM invoices i WHERE i.client_id = c.id AND i.status IN ('sent','partially_paid')) AS open_invoices,
      (SELECT COALESCE(SUM(i.amount_due - i.amount_settled),0) FROM invoices i
        WHERE i.client_id = c.id AND i.status IN ('sent','partially_paid') AND i.currency = c.billing_currency) AS open_value
    FROM clients c ORDER BY c.name`).all();
  const trs = rows.map((c) => `
    <tr>
      <td><a href="/clients/${c.id}">${esc(c.name)}</a></td>
      <td>${esc(c.company || '—')}</td>
      <td>${esc(c.country || '—')}</td>
      <td>${esc(c.billing_currency)}</td>
      <td class="num">${c.open_invoices}</td>
      <td class="num">${fmtMoney(c.open_value, c.billing_currency)}</td>
      <td class="num">${c.va_count || '<span class="badge badge-warn">0</span>'}</td>
      <td>${c.release_dest ? esc(c.release_dest === 'task_comment' ? 'task comment' : c.release_dest)
        : '<span class="badge badge-warn">not set</span>'}</td>
    </tr>`).join('');
  const canCreate = can(req.user, 'client.create');
  const body = `
<h1>Clients</h1>
${canCreate ? `
<section class="card">
  <h2>Add client</h2>
  <form method="post" action="/clients" class="stack">
    <input type="hidden" name="_csrf" value="${esc(req.session.csrf_token)}">
    <div class="grid-2">
      <label>Name <input name="name" required placeholder="Acme Studios"></label>
      <label>Company <input name="company" placeholder="Acme Studios GmbH"></label>
      <label>Email <input type="email" name="email" placeholder="ap@acme.example"></label>
      <label>Country <input name="country" maxlength="2" placeholder="DE"></label>
      <label>Billing currency
        <select name="billing_currency">
          <option>USD</option><option>EUR</option><option>GBP</option>
          <option>SGD</option><option>AUD</option><option>CAD</option><option>INR</option>
        </select></label>
    </div>
    <button class="btn btn-primary" type="submit">Add client</button>
  </form>
</section>` : ''}
<div class="card">
<table class="table">
  <thead><tr><th>Name</th><th>Company</th><th>Country</th><th>CCY</th><th class="num">Open inv.</th><th class="num">Open value</th>
    <th class="num">Accounts</th><th>ClickUp release</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="8" class="muted">No clients yet</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Clients', user: withCsrf(req), body, activeNav: 'clients' }));
}

// ── Audit ─────────────────────────────────────────────────────────────────────

function auditPage(req, res) {
  const db = getDb();
  const q = (req.query.q || '').trim();
  const rows = q
    ? db.prepare(`SELECT * FROM audit_log WHERE action LIKE ? OR actor_label LIKE ? ORDER BY id DESC LIMIT 200`)
        .all(`%${q}%`, `%${q}%`)
    : db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT 200`).all();
  const trs = rows.map((a) => `
    <tr>
      <td class="muted">${esc(a.occurred_at.slice(0, 19).replace('T', ' '))}</td>
      <td>${esc(a.actor_label || a.actor_type)}</td>
      <td><code>${esc(a.action)}</code></td>
      <td>${esc(a.entity_type)}#${esc(a.entity_id ?? '')}</td>
      <td class="small muted">${esc(shorten(a.after_json, 60))}</td>
    </tr>`).join('');
  const body = `
<h1>Audit log</h1>
<form method="get" action="/audit" class="toolbar">
  <input type="search" name="q" value="${esc(q)}" placeholder="Filter by action or actor…">
  <button class="btn" type="submit">Filter</button>
</form>
<div class="card">
<table class="table">
  <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead>
  <tbody>${trs || '<tr><td colspan="5" class="muted">Empty</td></tr>'}</tbody>
</table>
</div>`;
  res.html(page({ title: 'Audit log', user: withCsrf(req), body, activeNav: 'audit' }));
}

// Staff preview of the watermarked file (the invoice page's Preview button).
function streamStaffPreview(req, res) {
  if (!can(req.user, 'deliverable.read')) {
    return res.status(403).html(page({ title: 'Forbidden', user: withCsrf(req), body: '<h1>403</h1>' }));
  }
  const d = getDb().prepare('SELECT * FROM deliverables WHERE id = ?').get(req.params.id);
  if (!d || !d.preview_path) return res.status(404).json({ error: 'not found' });
  const ext = require('node:path').extname(d.preview_path).toLowerCase();
  const type = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4' }[ext]
    || 'application/octet-stream';
  res.streamFile(d.preview_path, { contentType: type, range: req.headers.range });
}

// helper: attach csrf to user object for layout
function withCsrf(req) {
  if (!req.user) return null;
  return { ...req.user, csrfToken: req.session ? req.session.csrf_token : '' };
}

module.exports = {
  requireStaff, requirePerm, dashboard, invoicesPage, invoiceDetail,
  paymentsPage, paymentDetail, reviewQueuePage, clientsPage, auditPage, withCsrf, streamStaffPreview,
};
