'use strict';
// src/routes/layout.js — server-rendered layout shell (no client framework).

const { esc } = require('../lib/util');
const config = require('../lib/config');

/**
 * page({ title, user, body, activeNav })
 */
function page({ title, user, body, activeNav = '', flash = null }) {
  const nav = user ? navHtml(user, activeNav) : '';
  const flashHtml = flash ? `<div class="flash flash-${esc(flash.type)}">${esc(flash.msg)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Recon Portal</title>
<link rel="stylesheet" href="/css/app.css">
</head>
<body>
${nav}
<main class="container">
${flashHtml}
${body}
</main>
<footer class="footer">
  <span>Pay-to-Unlock Client Delivery Portal</span>
  <span class="muted">${esc(config.NODE_ENV)} environment</span>
</footer>
<script src="/js/app.js" defer></script>
</body>
</html>`;
}

function navHtml(user, active) {
  const isStaff = ['admin', 'finance', 'cbo', 'viewer'].includes(user.role);
  const links = [];
  if (isStaff) {
    links.push(['/dashboard', 'Dashboard', 'dashboard']);
    links.push(['/invoices', 'Invoices', 'invoices']);
    links.push(['/payments', 'Payments', 'payments']);
    links.push(['/review', 'Review queue', 'review']);
    links.push(['/releases', 'Releases', 'releases']);
    links.push(['/clients', 'Clients', 'clients']);
    links.push(['/audit', 'Audit log', 'audit']);
  } else if (user.role === 'client') {
    links.push(['/portal', 'My deliveries', 'portal']);
    links.push(['/portal/invoices', 'My invoices', 'portal-invoices']);
  }
  const items = links.map(([href, label, key]) =>
    `<a href="${href}" class="nav-link ${active === key ? 'active' : ''}">${esc(label)}</a>`).join('');
  return `<header class="topbar">
  <div class="topbar-inner">
    <a href="/" class="brand"><span class="brand-mark">₹</span> ReconPortal</a>
    <nav class="nav">${items}</nav>
    <div class="nav-right">
      <span class="muted">${esc(user.name)} · ${esc(user.role.toUpperCase())}</span>
      <form method="post" action="/logout" class="inline-form">
        <input type="hidden" name="_csrf" value="${esc(user.csrfToken || '')}">
        <button class="btn btn-ghost btn-sm" type="submit">Sign out</button>
      </form>
    </div>
  </div>
</header>`;
}

module.exports = { page };
