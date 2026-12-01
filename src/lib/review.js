'use strict';
// src/lib/review.js — review subsystem for the personal work system (the
// Frame.io-alternative learning build). Applies the load-bearing Frame.io facts
// (docs/FRAMEIO_DISSECTION.md) on the repo's existing conventions:
//   • uploads = files with explicit state machine (created → uploaded →
//     ready), original stored in uploads/review/<file-id>, never proxied
//     through the app for playback (range-served with signed URLs)
//   • comments are frame-denominated integers (client computes frames from
//     fps; timecode strings accepted only as an input convenience)
//   • anchor {x,y} normalized 0–1; annotation geometry as JSON string
//   • share links are first-class resources with per-share toggles
//     (commenting, download, watermark), passphrase, expiry, version stack
//     visibility — mirroring the Frame.io Shares resource
// REA-inspired patterns (docs/REA_STUDY.md): every mutation writes an audit
// evidence row; list endpoints are bounded; failures are tagged.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getDb } = require('./db');
const { audit } = require('./audit');
const { KEYS, hmacSha256Hex } = require('./crypto');

// ── File state machine: created → uploaded → ready ─────────────────────────
// (mirrors Frame.io: created | uploaded | transcoded/ready; we add 'error')
const FILE_STATES = ['created', 'uploaded', 'ready', 'error'];

// Allowed per-share toggles — mirrors Frame.io shares/create field names.
const SHARE_TOGGLE_FIELDS = ['commenting_enabled', 'downloading_enabled', 'watermark'];

// ── API-contract-ish guards (REA "contract as single source of truth" lite) ──

function validateAnnoInt(n, max, label, errors) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 0 || v > max) errors.push(`invalid ${label}`);
  return Number.isInteger(v) ? v : 0;
}

// comment payload: text + timestamp(frame) + duration(frames) + anchor(0..1)
function validateCommentInput(input) {
  const errors = [];
  const text = String(input.text || '').trim();
  if (!text) errors.push('text required');
  if (text.length > 2000) errors.push('text too long (max 2000)');
  const timestamp = validateAnnoInt(input.timestamp, 10 ** 9, 'timestamp (frame number)', errors);
  const duration = input.duration == null ? 0
    : validateAnnoInt(input.duration, 10 ** 6, 'duration (frames)', errors);
  let anchor = { x: 0.5, y: 0.5 };
  if (input.anchor && typeof input.anchor === 'object') {
    const x = Number(input.anchor.x), y = Number(input.anchor.y);
    if (!Number.isFinite(x) || x < 0 || x > 1 || !Number.isFinite(y) || y < 0 || y > 1) {
      errors.push('anchor must be within 0–1');
    } else anchor = { x, y };
  }
  let annotation = null;
  if (input.annotation && typeof input.annotation !== 'object') {
    errors.push('annotation must be an object of geometry');
  } else if (input.annotation) {
    annotation = JSON.stringify(input.annotation);
  }
  const name = String(input.name || '').trim().slice(0, 120) || null; // reviewer name
  return { errors, value: { text, timestamp, duration, anchor, annotation, name } };
}

// timecode "HH:MM:SS:FF" → frame number (convenience input only; server stores
// integers — "store frames, render timecodes" per the dissection doc)
function timecodeToFrames(tc, fps) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2}):(\d{1,3})$/.exec(String(tc || ''));
  if (!m) throw new Error('timecode must look like HH:MM:SS:FF');
  const [h, mi, s, f] = m.slice(1).map(Number);
  if (f >= fps) throw new Error(`frame ${f} out of range for ${fps}fps`);
  return ((h * 60 + mi) * 60 + s) * fps + f;
}

// ── Files ─────────────────────────────────────────────────────────────────────

function createReviewFile({ client_id, project, name, size, fps, mime }) {
  const db = getDb();
  const sizeNum = Number(size);
  if (!Number.isInteger(sizeNum) || sizeNum <= 0 || sizeNum > 4 * 1024 ** 3) throw new Error('invalid size');
  if (!fpsMap().includes(fps)) throw new Error('unsupported fps');
  const now = new Date().toISOString();
  const info = db.prepare(`INSERT INTO review_files (client_id, project, name, size, fps, mime, status, created_at, updated_at)
                           VALUES (?,?,?,?,?,?, 'created', ?, ?)`).run(
    client_id ?? null, project || 'default', String(name).slice(0, 255), sizeNum, fps, String(mime || 'video/mp4').slice(0, 100), now, now);
  audit({ action: 'review.file_created', entityType: 'review_file', entityId: Number(info.lastInsertRowid),
          after: { name, size: sizeNum, fps, status: 'created' } });
  return db.prepare('SELECT * FROM review_files WHERE id = ?').get(info.lastInsertRowid);
}

function markFileUploaded(id) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(id);
  if (!f) throw new Error('file not found');
  if (f.status !== 'created') throw new Error(`cannot upload: status is ${f.status}`);
  markFileState(id, 'uploaded');
  return db.prepare('SELECT * FROM review_files WHERE id = ?').get(id);
  function markFileState(id, status) {
    db.prepare('UPDATE review_files SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
    audit({ action: 'review.file_state', entityType: 'review_file', entityId: id,
            before: { status: f.status }, after: { status } });
  }
}

function markFileReady(id) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(id);
  if (!f) throw new Error('file not found');
  if (f.status !== 'uploaded') throw new Error(`cannot ready: status is ${f.status}`);
  db.prepare('UPDATE review_files SET status = ?, updated_at = ? WHERE id = ?').run('ready', new Date().toISOString(), id);
  audit({ action: 'review.file_state', entityType: 'review_file', entityId: id,
          before: { status: f.status }, after: { status: 'ready' } });
  return db.prepare('SELECT * FROM review_files WHERE id = ?').get(id);
}

function fpsMap() { return [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120].map(f => f); }

// ── Shares (first-class resource, per-share toggles) ─────────────────────────

function createShare({ file_id, creator_user_id, passphrase, expires_days = 7,
                       toggles = {}, show_all_versions = false }) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(file_id);
  if (!f) throw new Error('file not found');
  if (f.status !== 'ready') throw new Error(`cannot share: file status is ${f.status}`);
  const bad = Object.keys(toggles).filter(k => !SHARE_TOGGLE_FIELDS.includes(k));
  if (bad.length) throw new Error(`unknown toggles: ${bad.join(', ')}`);
  const now = new Date().toISOString();
  const slug = crypto.randomBytes(9).toString('base64url');
  const exp = new Date(Date.now() + Math.min(Math.max(Number(expires_days) || 7, 1), 90) * 86400000).toISOString();
  const row = {
    commenting_enabled: toggles.commenting_enabled === false ? 0 : 1,
    downloading_enabled: toggles.downloading_enabled === false ? 0 : 1,
    watermark: toggles.watermark === true ? 1 : 0,
  };
  const info = db.prepare(`INSERT INTO review_shares (file_id, creator_user_id, slug, passphrase_hash,
                           commenting_enabled, downloading_enabled, watermark, show_all_versions, status, expires_at, created_at)
                           VALUES (?,?,?,?,?,?,?,?, 'active', ?, ?)`).run(
    file_id, creator_user_id || null, slug,
    passphrase ? crypto.createHash('sha256').update(String(passphrase)).digest('hex') : null,
    row.commenting_enabled, row.downloading_enabled, row.watermark,
    show_all_versions ? 1 : 0, exp, now);
  audit({ action: 'review.share_created', entityType: 'review_share', entityId: Number(info.lastInsertRowid),
          after: { file_id, expires_at: exp, ...row } });
  return db.prepare('SELECT * FROM review_shares WHERE id = ?').get(info.lastInsertRowid);
}

function getShareBySlug(slug) {
  return getDb().prepare('SELECT * FROM review_shares WHERE slug = ? AND status = ?').get(slug, 'active');
}

// media link (Frame.io-style): signed short-lived URL for the original or
// watermarked rendition; playback never proxies through the app.
// Token shape mirrors assets.js: `${id}.${rendition}.${exp}.${rnd}.${sig}`
function mediaLink(fileId, { watermark = false, ttlSeconds = 900 } = {}) {
  const f = getDb().prepare('SELECT * FROM review_files WHERE id = ?').get(fileId);
  if (!f) throw new Error('file not found');
  const exp = Date.now() + ttlSeconds * 1000;
  const rnd = crypto.randomBytes(9).toString('base64url');
  const rendition = watermark ? 'wm' : 'clean';
  const token = `${fileId}.${rendition}.${exp}.${rnd}`;
  const sig = hmacSha256Hex(KEYS.link, token);
  return { token: `${token}.${sig}`, expiresAt: new Date(exp).toISOString(), rendition };
}

function verifyMediaToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 5) return { ok: false, reason: 'malformed' };
  const [fId, rendition, exp, rnd, sig] = parts;
  const expected = hmacSha256Hex(KEYS.link, `${fId}.${rendition}.${exp}.${rnd}`);
  const a = Buffer.from(sig, 'hex'); const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad signature' };
  if (Number(exp) < Date.now()) return { ok: false, reason: 'expired' };
  const f = getDb().prepare('SELECT * FROM review_files WHERE id = ?').get(Number(fId));
  if (!f) return { ok: false, reason: 'not found' };
  if (f.status !== 'ready') return { ok: false, reason: `not ready (${f.status})` };
  return { ok: true, file: f, rendition };
}

// ── Comments (frame-denominated) ─────────────────────────────────────────────

function listComments(fileId, { limit = 100, since } = {}) {
  const db = getDb();
  const cap = Math.min(Number(limit) || 100, 200); // bounded lists (REA pattern)
  return db.prepare(`SELECT * FROM review_comments WHERE file_id = ? ${since ? 'AND id > ?' : ''}
                     ORDER BY id ASC LIMIT ?`).all(...(since ? [fileId, since, cap] : [fileId, cap]));
}

// Post a comment. Reviewer identity: share slug (unauthenticated client) or
// user id (internal). Anchored, frame-denominated, resolvable.
function postComment({ file_id, share_id = null, user_id = null, input }) {
  const db = getDb();
  const { errors, value } = validateCommentInput(input);
  if (errors.length) throw Object.assign(new Error(errors.join('; ')), { code: 'validation' });
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(file_id);
  if (!f) throw new Error('file not found');
  if (f.status !== 'ready') throw new Error(`cannot comment: file status is ${f.status}`);
  if (share_id) {
    const s = db.prepare('SELECT * FROM review_shares WHERE id = ?').get(share_id);
    if (!s || !s.commenting_enabled) throw new Error('commenting disabled for this share');
  }
  const now = new Date().toISOString();
  // timecode string convenience: convert to frames using the file's fps
  let timestamp = value.timestamp;
  if (input.timestamp_as_timecode) {
    timestamp = timecodeToFrames(input.timestamp_as_timecode, f.fps);
  }
  const info = db.prepare(`INSERT INTO review_comments (file_id, share_id, user_id, text, timestamp, duration,
                            anchor_x, anchor_y, annotation, author_name, status, created_at, updated_at)
                            VALUES (?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`)
    .run(file_id, share_id ?? null, user_id ?? null, value.text, timestamp, value.duration,
         value.anchor.x, value.anchor.y, value.annotation, value.name, now, now);
  audit({ action: 'review.comment_created', entityType: 'review_comment', entityId: Number(info.lastInsertRowid),
          after: { file_id, timestamp, duration: value.duration, status: 'open' } });
  return db.prepare('SELECT * FROM review_comments WHERE id = ?').get(info.lastInsertRowid);
}

// resolve/reopen a comment (Frame.io "completed" semantics)
function setCommentStatus(commentId, { completed = true, completer_user_id }) {
  const db = getDb();
  const c = db.prepare('SELECT * FROM review_comments WHERE id = ?').get(commentId);
  if (!c) throw new Error('comment not found');
  const status = completed ? 'resolved' : 'open';
  const now = new Date().toISOString();
  db.prepare(`UPDATE review_comments SET status = ?, completed_at = ?, completer_id = ?, updated_at = ?
              WHERE id = ?`).run(status, completed ? now : null, completer_user_id || null, now, commentId);
  audit({ action: 'review.comment_status', entityType: 'review_comment', entityId: commentId,
          before: { status: c.status }, after: { status } });
  return db.prepare('SELECT * FROM review_comments WHERE id = ?').get(commentId);
}

// ── Approvals (the pay-to-unlock bridge) ────────────────────────────────────

// Version-level approval state, audit-logged: 'pending' → 'approved' or
// 'changes_requested'. Approval is the signal the release automation waits for
// alongside payment confirmation.
function setFileApproval(fileId, { decision, user_id, note }) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM review_files WHERE id = ?').get(fileId);
  if (!f) throw new Error('file not found');
  if (!['approved', 'changes_requested', 'pending'].includes(decision)) {
    throw new Error('decision must be approved | changes_requested | pending');
  }
  const now = new Date().toISOString();
  db.prepare(`UPDATE review_files SET approval = ?, approval_note = ?, approved_at = ?, approver_id = ?, updated_at = ?
              WHERE id = ?`).run(decision, note ? String(note).slice(0, 500) : null,
                 decision === 'approved' ? now : null, user_id || null, now, fileId);
  audit({ action: 'review.approval', entityType: 'review_file', entityId: fileId,
          before: { approval: f.approval }, after: { approval: decision } });
  return db.prepare('SELECT * FROM review_files WHERE id = ?').get(fileId);
}

module.exports = {
  FILE_STATES, SHARE_TOGGLE_FIELDS,
  createReviewFile, markFileUploaded, markFileReady,
  validateCommentInput, timecodeToFrames,
  createShare, getShareBySlug, mediaLink, verifyMediaToken,
  listComments, postComment, setCommentStatus,
  setFileApproval,
};
