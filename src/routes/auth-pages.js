'use strict';
// src/routes/auth-pages.js — login (with 2FA step), logout.

const { page } = require('./layout');
const { esc } = require('../lib/util');
const { attemptLogin } = require('../lib/auth');
const { sessionCookie } = require('../lib/http');
const { audit } = require('../lib/audit');
const log = require('../lib/logger');

function loginPage({ error = null, needsTotp = false, email = '' } = {}) {
  const body = `
<div class="login-wrap">
  <div class="login-card">
    <h1>Sign in</h1>
    <p class="muted">Pay-to-unlock client delivery & payment reconciliation portal</p>
    ${error ? `<div class="flash flash-error">${esc(error)}</div>` : ''}
    <form method="post" action="/login" class="stack">
      <label>Email
        <input type="email" name="email" required autofocus value="${esc(email)}"
               autocomplete="username" placeholder="you@company.com">
      </label>
      ${needsTotp ? `
      <label>Two-factor code
        <input type="text" name="totp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6"
               required autofocus autocomplete="one-time-code" placeholder="123456">
      </label>` : ''}
      <label>Password
        <input type="password" name="password" required autocomplete="current-password"
               ${needsTotp ? '' : 'autofocus'}>
      </label>
      <button class="btn btn-primary" type="submit">Sign in</button>
    </form>
    <p class="muted small">Access is restricted to authorised staff and clients.
    All activity is logged and audited.</p>
  </div>
</div>`;
  return page({ title: 'Sign in', user: null, body });
}

async function postLogin(req, res) {
  const { email, password, totp } = req.body || {};
  const r = attemptLogin({
    email: String(email || ''), password: String(password || ''),
    totpCode: totp ? String(totp) : null,
    ip: req.ip, userAgent: req.headers['user-agent'],
  });
  if (!r.ok) {
    if (r.needsTotp) {
      return res.status(200)
        .html(loginPage({ needsTotp: true, email: String(email || ''), error: r.error }));
    }
    return res.status(401).html(loginPage({ error: r.error, email: String(email || '') }));
  }
  audit({ actorType: 'user', actorId: r.user.id, actorLabel: r.user.email,
          action: 'auth.login', entityType: 'user', entityId: r.user.id, ip: req.ip });
  const dest = r.user.role === 'client' ? '/portal' : '/dashboard';
  res.raw.writeHead(302, {
    Location: dest,
    'Set-Cookie': sessionCookie(r.session.id),
  });
  res.raw.end();
}

async function postLogout(req, res) {
  if (req.session) {
    const { destroySession } = require('../lib/auth');
    audit({ actorType: 'user', actorId: req.user?.id, actorLabel: req.user?.email,
            action: 'auth.logout', entityType: 'user', entityId: req.user?.id, ip: req.ip });
    destroySession(req.session.id);
  }
  res.redirect('/login', { clearCookie: 'portal_session' });
}

module.exports = { loginPage, postLogin, postLogout };
