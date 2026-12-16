'use strict';
// src/lib/http.js — tiny HTTP framework: router, body parsing, responses,
// security headers, cookies, CSRF, request logging.

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const config = require('./config');
const log = require('./logger');
const { getSession, SESSION_COOKIE } = require('./auth');

// ── Security headers on every response ───────────────────────────────────────

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
    "img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'");
  if (config.isProd()) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
}

// ── Request wrapper ───────────────────────────────────────────────────────────

class Req {
  constructor(req) {
    this.raw = req;
    this.method = req.method;
    const base = `http://${req.headers.host || 'localhost'}`;
    this.url = new URL(req.url, base);
    this.pathname = decodeURIComponent(this.url.pathname);
    this.query = Object.fromEntries(this.url.searchParams.entries());
    this.headers = req.headers;
    this.params = {};
    this.ip = req.socket.remoteAddress || 'unknown';
    this.session = null;
    this.user = null;
    this.body = null; // parsed JSON / form
    this.rawBody = null; // Buffer (webhooks need raw bytes)
  }
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ── Responses ─────────────────────────────────────────────────────────────────

class Res {
  constructor(res) { this.raw = res; this.statusCode = 200; }
  status(c) { this.statusCode = c; return this; }
  json(obj) {
    applySecurityHeaders(this.raw);
    this.raw.writeHead(this.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    this.raw.end(JSON.stringify(obj));
  }
  html(body, extraHeaders = {}) {
    applySecurityHeaders(this.raw);
    this.raw.writeHead(this.statusCode, {
      'Content-Type': 'text/html; charset=utf-8', ...extraHeaders,
    });
    this.raw.end(body);
  }
  text(body, contentType = 'text/plain; charset=utf-8') {
    applySecurityHeaders(this.raw);
    this.raw.writeHead(this.statusCode, { 'Content-Type': contentType });
    this.raw.end(body);
  }
  redirect(location, { clearCookie = null } = {}) {
    applySecurityHeaders(this.raw);
    const headers = { Location: location };
    if (clearCookie) {
      headers['Set-Cookie'] = `${clearCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
    }
    this.raw.writeHead(302, headers);
    this.raw.end();
  }
  streamFile(filePath, { contentType, downloadName, range } = {}) {
    const fs = require('node:fs');
    applySecurityHeaders(this.raw);
    if (!fs.existsSync(filePath)) {
      this.statusCode = 404; this.json({ error: 'not found' }); return;
    }
    const stat = fs.statSync(filePath);
    let start = 0, end = stat.size - 1, code = 200;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1]) start = Number(m[1]);
        if (m[2]) end = Number(m[2]);
        if (start > end || start >= stat.size) {
          this.raw.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          this.raw.end(); return;
        }
        end = Math.min(end, stat.size - 1);
        code = 206;
      }
    }
    const stream = fs.createReadStream(filePath, { start, end });
    const headers = {
      'Content-Type': contentType || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    };
    if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    if (downloadName) headers['Content-Disposition'] =
      `attachment; filename="${downloadName.replace(/["\\]/g, '')}"`;
    this.raw.writeHead(code, headers);
    stream.pipe(this.raw);
  }
}

// ── Router ────────────────────────────────────────────────────────────────────

class Router {
  constructor() { this.routes = []; }
  add(method, pattern, ...handlers) {
    // pattern: /api/invoices/:id — params named
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:[A-Za-z0-9_]+/g, (m) => {
      keys.push(m.slice(1));
      return '([^/]+)';
    }) + '/?$');
    this.routes.push({ method, regex, keys, handlers });
  }
  get(p, ...h) { this.add('GET', p, ...h); }
  post(p, ...h) { this.add('POST', p, ...h); }
  put(p, ...h) { this.add('PUT', p, ...h); }
  delete(p, ...h) { this.add('DELETE', p, ...h); }

  match(method, pathname) {
    for (const r of this.routes) {
      if (r.method !== method) continue;
      const m = r.regex.exec(pathname);
      if (m) {
        const params = {};
        r.keys.forEach((k, i) => { params[k] = m[i + 1]; });
        return { handlers: r.handlers, params };
      }
    }
    return null;
  }
}

// ── Cookies ───────────────────────────────────────────────────────────────────

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function sessionCookie(sessionId, { maxAgeSeconds = 8 * 3600 } = {}) {
  const flags = ['HttpOnly', 'SameSite=Lax', `Path=/`, `Max-Age=${maxAgeSeconds}`];
  if (config.isProd()) flags.push('Secure');
  return `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; ${flags.join('; ')}`;
}

// ── CSRF ──────────────────────────────────────────────────────────────────────

function csrfOk(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  // Webhook endpoints authenticate via HMAC, not cookies → exempt
  if (req.pathname.startsWith('/webhooks/')) return true;
  if (!req.session) return true; // unauthenticated (login) handled by route
  // Multipart bodies are streamed to disk by the route (uploads can be GBs),
  // so the token can't come from the body: forms carry it in the action URL
  // (?_csrf=…) instead. The query is never logged (only pathname is).
  const token = (req.body && req.body._csrf) || req.headers['x-csrf-token']
    || (req.multipart ? req.query._csrf : undefined);
  if (!token || typeof token !== 'string') return false;
  const a = Buffer.from(token), b = Buffer.from(req.session.csrf_token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Server ────────────────────────────────────────────────────────────────────

function createServer({ router, onError = null }) {
  return http.createServer(async (incoming, outgoing) => {
    const req = new Req(incoming);
    const res = new Res(outgoing);
    const started = Date.now();
    try {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[SESSION_COOKIE]) {
        const sess = getSession(cookies[SESSION_COOKIE]);
        if (sess) {
          req.session = sess;
          const db = require('./db').getDb();
          req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
        }
      }
      const matched = router.match(req.method, req.pathname);
      if (!matched) {
        res.status(404);
        if (req.pathname.startsWith('/api/')) return res.json({ error: 'not found' });
        return res.html(notFoundPage());
      }
      req.params = matched.params;

      // parse body for non-GET
      const isMultipart = /^multipart\/form-data/i.test(req.headers['content-type'] || '');
      if (isMultipart) {
        // Leave the stream unread: the route handler parses it (parseMultipart)
        // with its own size limit, after CSRF has been checked below.
        req.multipart = true;
        req.body = {};
      } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const raw = await readBody(incoming);
        req.rawBody = raw;
        const ct = (req.headers['content-type'] || '').split(';')[0].trim();
        if (ct === 'application/json') {
          try { req.body = JSON.parse(raw.toString('utf8') || '{}'); }
          catch { return res.status(400).json({ error: 'invalid JSON body' }); }
        } else if (ct === 'application/x-www-form-urlencoded') {
          const params = new URLSearchParams(raw.toString('utf8'));
          req.body = {};
          for (const [k, v] of params.entries()) req.body[k] = v;
        } else {
          req.body = {};
        }
      }

      if (!csrfOk(req)) {
        return res.status(403).json({ error: 'CSRF validation failed' });
      }

      let i = 0;
      const next = async (err) => {
        if (err) throw err;
        const h = matched.handlers[i++];
        if (!h) return;
        await h(req, res, next);
      };
      await next();

      log.info('http', { method: req.method, path: req.pathname, status: res.statusCode,
                         ms: Date.now() - started, user: req.user?.email || null });
    } catch (e) {
      const status = e.statusCode || 500;
      log.error('http error', { method: req.method, path: req.pathname, status,
                                error: e.message, stack: config.isDev() ? e.stack : undefined });
      if (outgoing.headersSent) { outgoing.destroy(); return; }
      if (onError) return onError(e, req, res);
      res.status(status);
      if (req.pathname.startsWith('/api/') || (req.headers.accept || '').includes('application/json')) {
        res.json({ error: status === 500 && !config.isDev() ? 'internal error' : e.message });
      } else {
        res.html(errorPage(status, config.isDev() ? e : null));
      }
    }
  });
}

// ── Minimal error pages (no template dependency) ──────────────────────────────

function notFoundPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Not found</title></head>
<body style="font-family:system-ui;padding:3rem"><h1>404 — Not found</h1>
<p><a href="/">Back to portal</a></p></body></html>`;
}

function errorPage(status, err) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Error</title></head>
<body style="font-family:system-ui;padding:3rem"><h1>${status} — Something went wrong</h1>
${err ? `<pre style="background:#f6f6f6;padding:1rem;overflow:auto">${String(err.stack || err.message).replace(/</g, '&lt;')}</pre>` : ''}
<p><a href="/">Back to portal</a></p></body></html>`;
}

module.exports = {
  Router, Req, Res, createServer, applySecurityHeaders,
  parseCookies, sessionCookie, csrfOk, readBody,
};
