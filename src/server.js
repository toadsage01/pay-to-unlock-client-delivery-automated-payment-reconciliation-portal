'use strict';
// src/server.js — entry point: routes, static files, bootstrap, start.

const fs = require('node:fs');
const path = require('node:path');
const config = require('./lib/config');
const { getDb } = require('./lib/db');
const { Router, createServer, sessionCookie, applySecurityHeaders } = require('./lib/http');
const { attemptLogin, hashPassword, findUserByEmail } = require('./lib/auth');
const { audit } = require('./lib/audit');
const log = require('./lib/logger');

const authPages = require('./routes/auth-pages');
const pages = require('./routes/pages');
const actions = require('./routes/actions');
const portal = require('./routes/portal');
const clientRoutes = require('./routes/clients');
const releaseRoutes = require('./routes/releases');
const release = require('./lib/release');
const scheduler = require('./lib/scheduler');

// ── Bootstrap admin on first boot ────────────────────────────────────────────

function bootstrapAdmin() {
  const db = getDb();
  const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (count > 0) return;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users (email, name, role, password_hash, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run(config.BOOTSTRAP_ADMIN_EMAIL, 'Administrator', 'admin',
         hashPassword(config.BOOTSTRAP_ADMIN_PASSWORD || 'Admin#Dev123'),
         'active', now, now);
  log.info('bootstrap admin created', { email: config.BOOTSTRAP_ADMIN_EMAIL });
  audit({ action: 'user.bootstrap_admin', entityType: 'user', entityId: 1,
          after: { email: config.BOOTSTRAP_ADMIN_EMAIL, role: 'admin' } });
}

// ── Static files (css/js only, from public/) ─────────────────────────────────

const MIME = {
  '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  const publicDir = path.join(config.ROOT, 'public');
  const rel = req.pathname.replace(/^\/(css|js)\//, '');
  const file = path.normalize(path.join(publicDir, req.pathname.split('/')[1], rel));
  if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return res.status(404).text('not found');
  }
  const ct = MIME[path.extname(file)] || 'application/octet-stream';
  applySecurityHeaders(res.raw);
  res.raw.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=300' });
  fs.createReadStream(file).pipe(res.raw);
}

// ── Routes ────────────────────────────────────────────────────────────────────

const router = new Router();

// Public
router.get('/', (req, res) => res.redirect(req.user ? (req.user.role === 'client' ? '/portal' : '/dashboard') : '/login'));
router.get('/login', (req, res) => res.html(authPages.loginPage()));
router.post('/login', authPages.postLogin);
router.post('/logout', authPages.postLogout);

// Health (for load balancers; no info leak)
router.get('/healthz', (req, res) => res.json({ ok: true }));

// Webhooks (HMAC-authed, CSRF-exempt, JSON)
router.post('/webhooks/:provider', (req, res) => {
  const providers = { skydo: require('./providers/skydo'), infinity: require('./providers/infinity') };
  const p = providers[req.params.provider];
  if (!p) return res.status(404).json({ error: 'unknown provider' });
  const result = p.handleWebhook({ rawBody: req.rawBody.toString('utf8'), headers: req.headers });
  res.status(result.status).json(result.body);
});

// Staff pages
router.get('/dashboard', pages.requireStaff, pages.dashboard);
router.get('/invoices', pages.requireStaff, pages.invoicesPage);
router.get('/invoices/new', pages.requireStaff, actions.newInvoicePage);
router.get('/invoices/:id', pages.requireStaff, pages.invoiceDetail);
router.get('/payments', pages.requireStaff, pages.paymentsPage);
// Literal paths must be registered before /payments/:id (first match wins).
router.get('/payments/import', pages.requireStaff, actions.importPage);
router.get('/payments/manual', pages.requireStaff, actions.manualPage);
router.get('/payments/:id', pages.requireStaff, pages.paymentDetail);
router.get('/review', pages.requireStaff, pages.reviewQueuePage);
router.get('/clients', pages.requireStaff, pages.clientsPage);
router.get('/clients/:id', pages.requireStaff, clientRoutes.clientDetail);
router.get('/releases', pages.requireStaff, releaseRoutes.releasesPage);
router.get('/audit', pages.requireStaff, pages.auditPage);

// Staff actions
router.post('/invoices', pages.requireStaff, actions.createInvoice);
router.post('/invoices/:id/deliverables', pages.requireStaff, actions.uploadDeliverable);
router.post('/deliverables/:id/unlock', pages.requireStaff, actions.unlockDeliverable);
router.post('/deliverables/:id/link', pages.requireStaff, actions.getCleanLink);
router.post('/recon/run', pages.requireStaff, actions.runRecon);
router.post('/review/:id/accept', pages.requireStaff, actions.acceptMatch);
router.post('/review/:id/reject', pages.requireStaff, actions.rejectMatch);
router.post('/clients', pages.requireStaff, actions.createClient);
router.post('/clients/:id/vas', pages.requireStaff, clientRoutes.addVa);
router.post('/clients/:id/vas/:vaId/status', pages.requireStaff, clientRoutes.vaStatus);
router.post('/clients/:id/release-settings', pages.requireStaff, clientRoutes.saveReleaseSettings);
router.post('/clients/:id/release-settings/verify', pages.requireStaff, clientRoutes.verifyReleaseSettings);
router.post('/releases/:id/retry', pages.requireStaff, releaseRoutes.retryAction);
router.post('/invoices/:id/release', pages.requireStaff, releaseRoutes.resendAction);
router.get('/deliverables/:id/preview', pages.requireStaff, pages.streamStaffPreview);
router.post('/digest/post', pages.requireStaff, actions.postDigestNow);
router.post('/payments/import', pages.requireStaff, actions.importCsv);
router.post('/payments/manual', pages.requireStaff, actions.createManual);

// Client portal
router.get('/portal', portal.requireClient, portal.portalHome);
router.get('/portal/invoices', portal.requireClient, portal.portalInvoices);
router.get('/portal/invoices/:id', portal.requireClient, portal.portalInvoice);
router.get('/portal/deliverables/:id/preview', portal.requireClient, portal.streamPreview);
router.get('/portal/deliverables/:id/stream', portal.requireClient, portal.streamClean);
router.post('/portal/deliverables/:id/download', portal.requireClient, portal.downloadClean);

// Token download (public, HMAC-authed)
router.get('/download/:token', portal.tokenDownload);

// ── Review work system (Frame.io-alternative learning build) ────────────────
const reviewRoutes = require('./routes/review');
router.get('/review-files', reviewRoutes.requireStaff, reviewRoutes.filesPage);
router.get('/review-files/:id', reviewRoutes.requireStaff, reviewRoutes.fileDetail);
router.post('/review-files', reviewRoutes.requireStaff, reviewRoutes.createFileAction);
router.post('/review-files/:id/uploaded', reviewRoutes.requireStaff, reviewRoutes.markUploadedAction);
router.post('/review-files/:id/ready', reviewRoutes.requireStaff, reviewRoutes.markReadyAction);
router.post('/review-files/:id/approval', reviewRoutes.requireStaff, reviewRoutes.approvalAction);
router.post('/review-files/:id/comments/:commentId/resolve', reviewRoutes.requireStaff, reviewRoutes.resolveCommentAction);
router.post('/review-files/:id/shares', reviewRoutes.requireStaff, reviewRoutes.createShareAction);
router.post('/review-files/:id/shares/:shareId/revoke', reviewRoutes.requireStaff, reviewRoutes.revokeShareAction);
// Public share-link pages + media (HMAC-signed, short TTL)
router.get('/r/:slug', reviewRoutes.sharePage);
router.post('/r/:slug/pass', reviewRoutes.sharePassAction);
router.post('/r/:slug/comments', reviewRoutes.postShareComment);
router.get('/media/:token', reviewRoutes.serveMedia);

// Static
router.get('/css/app.css', serveStatic);
router.get('/js/app.js', serveStatic);

// ── Start ─────────────────────────────────────────────────────────────────────

bootstrapAdmin();

const server = createServer({ router });
server.listen(config.PORT, () => {
  log.info('portal listening', { port: config.PORT, env: config.NODE_ENV });
  // Background jobs (no-ops under NODE_ENV=test; tests drive them directly).
  release.startWorker();
  scheduler.start();
});
server.on('close', () => { release.stopWorker(); scheduler.stop(); });

module.exports = { server, router };
