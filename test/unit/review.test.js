'use strict';
// test/unit/review.test.js — review subsystem: state machine, frame-denominated
// comments, shares toggles, approvals, signed media links.
//
// Ordering matters: env must be final BEFORE any src module is required
// (config loads once). DB is reset between tests via resetDbForTest.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
process.env.DB_PATH = path.join(TMP, 'review.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.ASSET_DIR = path.join(TMP, 'assets');
process.env.LOG_FILE = path.join(TMP, 'test.log');

const { resetDbForTest, getDb } = require('../../src/lib/db');
const review = require('../../src/lib/review');

function freshDb() {
  resetDbForTest();
  return getDb();
}

test('review file state machine: created → uploaded → ready', () => {
  const db = freshDb();
  const f = review.createReviewFile({ name: 'cut_v1.mp4', size: 1024, fps: 30, client_id: null });
  assert.equal(f.status, 'created');
  const up = review.markFileUploaded(f.id);
  assert.equal(up.status, 'uploaded');
  const ready = review.markFileReady(f.id);
  assert.equal(ready.status, 'ready');
  // out-of-order transitions rejected
  assert.throws(() => review.markFileUploaded(f.id));
  assert.throws(() => review.markFileReady(f.id));
});

test('comments are frame-denominated; timecode convenience converts to frames', () => {
  const db = freshDb();
  const f = review.createReviewFile({ name: 'a.mp4', size: 10, fps: 24, client_id: null });
  review.markFileUploaded(f.id);
  review.markFileReady(f.id);
  const c = review.postComment({ file_id: f.id, input: { text: 'tighten this cut', timestamp: 5, duration: 10, anchor: { x: 0.25, y: 0.75 } } });
  assert.equal(c.timestamp, 5);
  assert.equal(c.duration, 10);
  assert.equal(c.anchor_x, 0.25);
  // timecode string 00:00:02:12 at 24fps = 2*24 + 12 = 60 frames
  assert.equal(review.timecodeToFrames('00:00:02:12', 24), 60);
  const c2 = review.postComment({ file_id: f.id, input: { text: 'note', timestamp: 0, timestamp_as_timecode: '00:00:02:12' } });
  assert.equal(c2.timestamp, 60);
  // status flow
  const r = review.setCommentStatus(c.id, { completed: true, completer_user_id: null });
  assert.equal(r.status, 'resolved');
});

test('comment validation rejects bad anchors and oversize text', () => {
  freshDb();
  const { errors } = review.validateCommentInput({ text: 'x', anchor: { x: 1.5, y: 0 } });
  assert.ok(errors.some(e => e.includes('anchor')));
  const { errors: e2 } = review.validateCommentInput({ text: 'y'.repeat(3000) });
  assert.ok(e2.some(e => e.includes('too long')));
});

test('shares: toggles, passphrase, expiry, revoke, media link signed & verified', () => {
  const db = freshDb();
  const f = review.createReviewFile({ name: 's.mp4', size: 10, fps: 30, client_id: null });
  review.markFileUploaded(f.id);
  review.markFileReady(f.id);
  const s = review.createShare({ file_id: f.id, passphrase: 'sec' + Math.random(), toggles: { watermark: true } });
  assert.equal(s.watermark, 1);
  assert.equal(s.commenting_enabled, 1);
  assert.equal(s.downloading_enabled, 1);
  // cannot share non-ready files
  const f2 = review.createReviewFile({ name: 'b.mp4', size: 10, fps: 30 });
  assert.throws(() => review.createShare({ file_id: f2.id }));
  // media link roundtrip
  const link = review.mediaLink(f.id, { watermark: true });
  const v = review.verifyMediaToken(link.token);
  assert.equal(v.ok, true);
  assert.equal(v.rendition, 'wm');
  // tamper: flip a char in signature → bad signature
  const parts = link.token.split('.');
  parts[4] = (parts[4].startsWith('0') ? 'f' : '0') + parts[4].slice(1);
  assert.equal(review.verifyMediaToken(parts.join('.')).ok, false);
  // expiry enforcement
  const short = review.mediaLink(f.id, { ttlSeconds: -1 });
  assert.equal(review.verifyMediaToken(short.token).ok, false);
  // share status flow: revoked share is not found
  db.prepare(`UPDATE review_shares SET status = 'revoked' WHERE id = ?`).run(s.id);
  assert.equal(review.getShareBySlug(s.slug), undefined);
});

test('approvals: pending → approved / changes_requested, audit-logged', () => {
  const db = freshDb();
  const f = review.createReviewFile({ name: 'p.mp4', size: 10, fps: 30, client_id: null });
  review.markFileUploaded(f.id);
  review.markFileReady(f.id);
  const a = review.setFileApproval(f.id, { decision: 'approved', note: 'client ok' });
  assert.equal(a.approval, 'approved');
  assert.ok(a.approved_at);
  const b = review.setFileApproval(f.id, { decision: 'changes_requested', note: 'redo intro' });
  assert.equal(b.approval, 'changes_requested');
  assert.equal(b.approved_at, null);
  assert.throws(() => review.setFileApproval(f.id, { decision: 'nope' }));
  // audit trail exists
  const rows = db.prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'review.approval'`).get();
  assert.ok(rows.c >= 2);
});

test('fps must be from the supported list; size bounds enforced', () => {
  freshDb();
  assert.throws(() => review.createReviewFile({ name: 'x', size: 10, fps: 17 }));
  assert.throws(() => review.createReviewFile({ name: 'x', size: 0, fps: 30 }));
  assert.throws(() => review.createReviewFile({ name: 'x', size: 5 * 1024 ** 3, fps: 30 }));
});
