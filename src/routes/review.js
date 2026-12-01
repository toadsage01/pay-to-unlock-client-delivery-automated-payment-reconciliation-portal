'use strict';
// src/routes/review.js — review work-system routes (the Frame.io-alternative
// learning build). Staff-side file/share management + public share-link pages
// + signed media serving. Conventions mirror pages.js/portal.js.

const fs = require('node:fs');
const path = require('node:path');
const { page } = require('./layout');
const { esc } = require('../lib/util');
const { getDb } = require('../lib/db');
const config = require('../lib/config');
const review = require('../lib/review');

function requireStaff(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!['admin', 'finance', 'cbo', 'viewer'].includes(req.user.role)) {
    return res.redirect('/portal');
  }
  next();
}

// ── Staff: files list + detail ───────────────────────────────────────────────

function filesPage(req, res) {
  const db = getDb();
  const files = db.prepare(`SELECT f.*, c.name AS client_name,
    (SELECT COUNT(*) FROM review_comments c2 WHERE c2.file_id = f.id) AS comment_count
    FROM review_files f LEFT JOIN clients c ON c.id = f.client_id
    ORDER BY f.id DESC LIMIT 200`).all();
  const rows = files.map(f => `
    <tr>
      <td><a href="/review-files/${f.id}">${esc(f.name)}</a></td>
      <td>${esc(f.client_name || '—')}</td>
      <td>${esc(f.project)}</td>
      <td>${f.fps} fps</td>
      <td><span class="badge badge-${f.status}">${esc(f.status)}</span></td>
      <td>${approvalBadge(f.approval)}</td>
      <td>${f.comment_count}</td>
      <td>${esc((f.created_at || '').slice(0, 10))}</td>
    </tr>`).join('');
  const body = `
  <h1>Review files</h1>
  <p class="muted">Upload lifecycle: created → uploaded → ready. Approval gates the release automation.</p>
  <table class="table">
    <thead><tr><th>Name</th><th>Client</th><th>Project</th><th>FPS</th><th>Status</th><th>Approval</th><th>Comments</th><th>Added</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8" class="muted">No files yet.</td></tr>'}</tbody>
  </table>`;
  res.html(page({ title: 'Review files', user: req.user, body, activeNav: 'review-files' }));
}

function fileDetail(req, res) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(req.params.id);
  if (!f) return res.status(404).html(page({ title: 'Not found', user: req.user, body: '<h1>File not found</h1>' }));
  const comments = review.listComments(f.id);
  const shares = db.prepare('SELECT * FROM review_shares WHERE file_id = ? ORDER BY id DESC').all(f.id);
  const csrf = req.user.csrfToken || '';
  const commentRows = comments.map(c => `
    <tr>
      <td>#${c.id}</td>
      <td>${esc((c.author_name || (c.user_id ? 'staff#' + c.user_id : 'reviewer')))}</td>
      <td>frame ${c.timestamp}${c.duration ? ` (+${c.duration}f range)` : ''}</td>
      <td>@(${c.anchor_x.toFixed(2)}, ${c.anchor_y.toFixed(2)})</td>
      <td>${esc(c.text)}</td>
      <td><span class="badge badge-${c.status === 'resolved' ? 'approved' : 'sent'}">${esc(c.status)}</span></td>
      <td>
        ${c.status === 'open' ? `<form method="post" action="/review-files/${f.id}/comments/${c.id}/resolve" class="inline-form">
          <input type="hidden" name="_csrf" value="${esc(csrf)}">
          <button class="btn btn-sm" type="submit">Resolve</button></form>` : ''}
      </td>
    </tr>`).join('');
  const shareRows = shares.map(s => `
    <tr>
      <td><a href="/r/${esc(s.slug)}">/r/${esc(s.slug)}</a></td>
      <td>${s.commenting_enabled ? 'on' : 'off'}</td>
      <td>${s.downloading_enabled ? 'on' : 'off'}</td>
      <td>${s.watermark ? 'on' : 'off'}</td>
      <td>${esc((s.expires_at || '').slice(0, 10))}</td>
      <td>${s.view_count} views</td>
      <td>${s.status === 'active' ? `<form method="post" action="/review-files/${f.id}/shares/${s.id}/revoke" class="inline-form">
          <input type="hidden" name="_csrf" value="${esc(csrf)}">
          <button class="btn btn-sm" type="submit">Revoke</button></form>` : '<span class="muted">revoked</span>'}
      </td>
    </tr>`).join('');
  const body = `
  <h1>${esc(f.name)}</h1>
  <p class="muted">${f.fps} fps · ${esc(f.mime)} · status <b>${esc(f.status)}</b> · approval ${approvalBadge(f.approval)}
     · version ${f.version}${f.version_group ? ` in stack ${esc(f.version_group)}` : ''}</p>

  ${playerHtml(f)}

  <h2>Comments (${comments.length})</h2>
  <table class="table">
    <thead><tr><th>#</th><th>By</th><th>Position</th><th>Anchor</th><th>Text</th><th>Status</th><th></th></tr></thead>
    <tbody>${commentRows || '<tr><td colspan="7" class="muted">No comments.</td></tr>'}</tbody>
  </table>

  <h2>Approve / request changes</h2>
  <form method="post" action="/review-files/${f.id}/approval" class="stack">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <label>Note <input name="note" placeholder="optional note"></label>
    <div class="btn-row">
      <button class="btn btn-primary" name="decision" value="approved">Approve</button>
      <button class="btn" name="decision" value="changes_requested">Request changes</button>
    </div>
  </form>

  <h2>Shares</h2>
  <table class="table">
    <thead><tr><th>Link</th><th>Commenting</th><th>Download</th><th>Watermark</th><th>Expires</th><th>Views</th><th></th></tr></thead>
    <tbody>${shareRows || '<tr><td colspan="7" class="muted">No shares.</td></tr>'}</tbody>
  </table>

  <h2>Create share</h2>
  <form method="post" action="/review-files/${f.id}/shares" class="stack">
    <input type="hidden" name="_csrf" value="${esc(csrf)}">
    <label>Passphrase (optional) <input name="passphrase" type="password" placeholder="leave blank for none"></label>
    <label>Expires in days <input name="expires_days" type="number" value="7" min="1" max="90"></label>
    <label><input type="checkbox" name="commenting_enabled" checked> Commenting enabled</label>
    <label><input type="checkbox" name="downloading_enabled" checked> Downloading enabled</label>
    <label><input type="checkbox" name="watermark"> Watermarked playback</label>
    <button class="btn btn-primary" type="submit">Create share link</button>
  </form>`;
  res.html(page({ title: f.name, user: req.user, body, activeNav: 'review-files' }));
}

function playerHtml(f) {
  if (f.status !== 'ready') {
    return `<div class="muted">Player available when status is ready (currently ${esc(f.status)}).</div>`;
  }
  const link = review.mediaLink(f.id, { watermark: false });
  return `
  <video controls preload="metadata" class="review-player"
         src="/media/${esc(link.token)}" data-file-id="${f.id}" data-fps="${f.fps}"></video>
  <div class="muted small">Signed playback URL (15-min TTL), never proxied through the app.</div>`;
}

function approvalBadge(a) {
  const cls = a === 'approved' ? 'approved' : a === 'changes_requested' ? 'overdue' : 'sent';
  return `<span class="badge badge-${cls}">${esc(a)}</span>`;
}

// ── Staff actions ─────────────────────────────────────────────────────────────

function createFileAction(req, res) {
  try {
    const f = review.createReviewFile({
      client_id: req.body.client_id || null,
      project: req.body.project || 'default',
      name: req.body.name, size: req.body.size, fps: Number(req.body.fps) || 30,
      mime: req.body.mime || 'video/mp4',
    });
    req.session.flash = { type: 'ok', msg: `File ${f.name} created (state: created).` };
    res.redirect(`/review-files/${f.id}`);
  } catch (e) {
    req.session.flash = { type: 'err', msg: `Create failed: ${e.message}` };
    res.redirect('/review-files');
  }
}

function markUploadedAction(req, res) {
  try {
    review.markFileUploaded(req.params.id);
    req.session.flash = { type: 'ok', msg: 'Marked uploaded.' };
  } catch (e) {
    req.session.flash = { type: 'err', msg: e.message };
  }
  res.redirect(`/review-files/${req.params.id}`);
}

function markReadyAction(req, res) {
  try {
    review.markFileReady(req.params.id);
    req.session.flash = { type: 'ok', msg: 'Marked ready — player + shares unlocked.' };
  } catch (e) {
    req.session.flash = { type: 'err', msg: e.message };
  }
  res.redirect(`/review-files/${req.params.id}`);
}

function createShareAction(req, res) {
  const toggles = {
    commenting_enabled: req.body.commenting_enabled !== undefined,
    downloading_enabled: req.body.downloading_enabled !== undefined,
    watermark: req.body.watermark !== undefined,
  };
  try {
    const s = review.createShare({
      file_id: Number(req.params.id),
      creator_user_id: req.user.id,
      passphrase: req.body.passphrase || null,
      expires_days: Number(req.body.expires_days) || 7,
      toggles,
    });
    req.session.flash = { type: 'ok', msg: `Share created: /r/${s.slug}` };
  } catch (e) {
    req.session.flash = { type: 'err', msg: e.message };
  }
  res.redirect(`/review-files/${req.params.id}`);
}

function revokeShareAction(req, res) {
  const db = getDb();
  db.prepare(`UPDATE review_shares SET status = 'revoked' WHERE id = ? AND file_id = ?`)
    .run(req.params.shareId, req.params.id);
  req.session.flash = { type: 'ok', msg: 'Share revoked.' };
  res.redirect(`/review-files/${req.params.id}`);
}

function resolveCommentAction(req, res) {
  try {
    review.setCommentStatus(req.params.commentId, { completed: true, completer_user_id: req.user.id });
    req.session.flash = { type: 'ok', msg: 'Comment resolved.' };
  } catch (e) {
    req.session.flash = { type: 'err', msg: e.message };
  }
  res.redirect(`/review-files/${req.params.id}`);
}

function approvalAction(req, res) {
  try {
    review.setFileApproval(req.params.id, { decision: req.body.decision, user_id: req.user.id, note: req.body.note });
    req.session.flash = { type: 'ok', msg: `Decision recorded: ${req.body.decision}` };
  } catch (e) {
    req.session.flash = { type: 'err', msg: e.message };
  }
  res.redirect(`/review-files/${req.params.id}`);
}

// ── Public share pages (/r/<slug>) ───────────────────────────────────────────

function sharePage(req, res) {
  const db = getDb();
  const s = review.getShareBySlug(req.params.slug);
  if (!s) return res.status(404).html(shareShell('Link not found or revoked.', 'Not found'));
  if (new Date(s.expires_at) < new Date()) {
    return res.status(410).html(shareShell('This link has expired.', 'Expired'));
  }
  if (s.passphrase_hash && req.query.p !== s.passphrase_hash) {
    // Passphrase gate: ?p=<sha256> query set after POST form; constant-time compare
    return sharePassphrasePage(req, res, s);
  }
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(s.file_id);
  db.prepare('UPDATE review_shares SET view_count = view_count + 1 WHERE id = ?').run(s.id);
  recordViewEvent(s.file_id, s.id, 'viewed', req);
  const media = review.mediaLink(f.id, { watermark: !!s.watermark });
  const downloadBtn = s.downloading_enabled
    ? `<a class="btn btn-primary" href="/media/${esc(media.token)}" download>Download</a>` : '';
  const commentForm = s.commenting_enabled ? `
  <h2>Leave a comment</h2>
  <form method="post" action="/r/${esc(s.slug)}/comments" class="stack">
    <label>Your name <input name="name" required maxlength="120"></label>
    <label>Comment <textarea name="text" required maxlength="2000" rows="3"
      placeholder="Pause the video where you mean the comment; the frame number is captured automatically."></textarea></label>
    <label>Frame number (auto-filled by player) <input name="timestamp" type="number" min="0" required value="0"></label>
    <button class="btn btn-primary" type="submit">Post comment</button>
  </form>` : '<p class="muted">Commenting is disabled for this link.</p>';
  const body = `
  <h1>${esc(f.name)}</h1>
  <p class="muted">Version ${f.version} · ${f.fps} fps${s.watermark ? ' · watermarked playback' : ''}</p>
  ${playerHtml(f)}
  ${downloadBtn}
  ${commentForm}`;
  res.html(sharePageShell(body, f.name));
}

function sharePassphrasePage(req, res, s) {
  const body = `
  <h1>Passphrase required</h1>
  <form method="post" action="/r/${esc(s.slug)}/pass" class="stack">
    <label>Passphrase <input name="passphrase" type="password" required></label>
    <button class="btn btn-primary" type="submit">Unlock</button>
  </form>`;
  res.html(sharePageShell(body, 'Passphrase required'));
}

function sharePassAction(req, res) {
  const s = review.getShareBySlug(req.params.slug);
  if (!s) return res.status(404).html(shareShell('Link not found.', 'Not found'));
  const candidate = require('node:crypto').createHash('sha256').update(String(req.body.passphrase || '')).digest('hex');
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(s.passphrase_hash || '', 'hex');
  if (a.length !== b.length || !require('node:crypto').timingSafeEqual(a, b)) {
    return res.html(sharePageShell('<h1>Wrong passphrase</h1><p class="flash flash-err">Try again.</p>', 'Wrong passphrase'));
  }
  res.redirect(`/r/${esc(s.slug)}?p=${candidate}`);
}

function postShareComment(req, res) {
  const s = review.getShareBySlug(req.params.slug);
  if (!s) return res.status(404).html(shareShell('Link not found.', 'Not found'));
  try {
    review.postComment({
      file_id: s.file_id, share_id: s.id, user_id: null,
      input: { ...req.body, timestamp: Number(req.body.timestamp) || 0 },
    });
    recordViewEvent(s.file_id, s.id, 'commented', req);
    res.redirect(`/r/${esc(s.slug)}${s.passphrase_hash ? `?p=${s.passphrase_hash}` : ''}`);
  } catch (e) {
    // Re-render with error (public page, no session flash)
    const body = `<h1>Comment failed</h1><p class="flash flash-err">${esc(e.message)}</p>
      <p><a class="btn" href="/r/${esc(s.slug)}">Back</a></p>`;
    res.html(sharePageShell(body, 'Error'));
  }
}

function shareShell(msg, title) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Review</title><link rel="stylesheet" href="/css/app.css"></head>
  <body><main class="container"><p class="flash flash-err">${esc(msg)}</p></main></body></html>`;
}

function sharePageShell(body, title) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Review</title><link rel="stylesheet" href="/css/app.css"></head>
  <body><main class="container">${body}</main></body></html>`;
}

function recordViewEvent(fileId, shareId, event, req) {
  getDb().prepare(`INSERT INTO review_view_events (file_id, share_id, event, viewer_name, ip, user_agent, created_at)
                   VALUES (?,?,?,?,?,?,?)`)
    .run(fileId, shareId, event, null, req.ip || null, req.headers['user-agent'] || null, new Date().toISOString());
}

// ── Media serving (signed token, direct stream, range requests) ─────────────

function serveMedia(req, res) {
  const v = review.verifyMediaToken(req.params.token);
  if (!v.ok) return res.status(403).text(`media link ${v.reason}`);
  const { file, rendition } = v;
  const rel = file.storage_path || `uploads/review/${file.id}`;
  const filePath = path.join(config.ROOT, rendition === 'wm' ? 'uploads/review-wm' : 'uploads/review', path.basename(rel));
  if (!fs.existsSync(filePath)) return res.status(404).text('file not found on disk');
  // Range support for <video> seeking; never load whole file into memory
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  applySecurity(res);
  res.raw.writeHead(200, {
    'Content-Type': file.mime || 'video/mp4',
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  });
  if (range) {
    const [start, end] = range.replace(/bytes=/, '').split('-');
    const s0 = Number(start) || 0;
    const s1 = Number(end) || stat.size - 1;
    res.raw.writeHead(206, {
      'Content-Range': `bytes ${s0}-${s1}/${stat.size}`,
      'Content-Length': s1 - s0 + 1,
    });
    fs.createReadStream(filePath, { start: s0, end: s1 }).pipe(res.raw);
  } else {
    fs.createReadStream(filePath).pipe(res.raw);
  }
}

function applySecurity(res) {
  try { require('../lib/http').applySecurityHeaders(res.raw); } catch { /* headers already set */ }
}

module.exports = {
  requireStaff,
  filesPage, fileDetail, playerHtml,
  createFileAction, markUploadedAction, markReadyAction,
  createShareAction, revokeShareAction, resolveCommentAction, approvalAction,
  sharePage, sharePassAction, postShareComment, serveMedia,
};
