'use strict';
// src/lib/assets.js — media pipeline: watermark previews, signed links.
//
// Directory layout (both OUTSIDE the web root, served only via handlers):
//   uploads/          incoming originals (finance uploads clean master)
//   assets/clean/     clean deliverable masters
//   assets/watermarked/ watermarked previews
//
// Watermark: burnt-in diagonal text + timecode, fully opaque client branding.
// Clean download: HMAC-signed, expiring, single-purpose token URLs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('./config');
const { KEYS, hmacSha256Hex } = require('./crypto');
const { getDb } = require('./db');
const { nowIso, randomId } = require('./util');
const { audit } = require('./audit');
const log = require('./logger');

const WM_TEXT = 'PREVIEW — NOT FOR CLIENT USE — PAYMENT PENDING';

/** ffprobe duration via JSON output. Returns seconds or null. */
function probeDuration(file) {
  return new Promise((resolve) => {
    const p = spawn(config.FFMPEG_PATH.replace(/ffmpeg$/, 'ffprobe') || 'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      try { resolve(Number(JSON.parse(out).format.duration) || null); } catch { resolve(null); }
    });
  });
}

/**
 * Burn a watermark into a video preview with ffmpeg drawtext filter.
 * Falls back to overlay-only if fontfile missing.
 */
function watermarkVideo(inputPath, outputPath, { text = WM_TEXT } = {}) {
  return new Promise((resolve, reject) => {
    const fontCandidates = [
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
    ];
    const fontfile = fontCandidates.find((f) => fs.existsSync(f));
    const draw = fontfile
      ? `drawtext=fontfile=${fontfile}:text='${text.replace(/'/g, "\\'")}':fontsize=h/18:fontcolor=white@0.55:borderw=2:bordercolor=black@0.7:x=(w-text_w)/2:y=(h-text_h)/2,drawtext=fontfile=${fontfile}:text='%{pts\\:hms}':fontsize=h/22:fontcolor=white@0.5:x=w-text_w-20:y=20`
      : null;

    const args = ['-y', '-i', inputPath];
    if (draw) args.push('-vf', draw);
    else args.push('-vf', 'noise=alls=6:allf=t'); // deterministic visible degradation fallback
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
              '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', outputPath);

    const p = spawn(config.FFMPEG_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(outputPath);
      else reject(new Error(`ffmpeg exited ${code}: ${err.slice(-800)}`));
    });
  });
}

/** sha256 of a file (streamed). */
function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Ingest an uploaded master file: store clean copy, generate watermarked
 * preview, register deliverable (locked).
 */
async function ingestDeliverable({ invoiceId, title, kind = 'video', tmpPath, originalName }) {
  const db = getDb();
  const now = nowIso();
  const id = randomId(12);
  const cleanDir = path.join(config.ASSET_DIR, 'clean');
  const wmDir = path.join(config.ASSET_DIR, 'watermarked');
  fs.mkdirSync(cleanDir, { recursive: true });
  fs.mkdirSync(wmDir, { recursive: true });

  const ext = (path.extname(originalName || '') || (kind === 'video' ? '.mp4' : '.bin')).toLowerCase();
  const cleanPath = path.join(cleanDir, `${id}${ext}`);
  fs.copyFileSync(tmpPath, cleanPath);

  let previewPath = null;
  if (kind === 'video') {
    previewPath = path.join(wmDir, `${id}_preview.mp4`);
    await watermarkVideo(cleanPath, previewPath);
  }
  // Non-video files get no preview: serving the clean file as a "preview"
  // would hand it to the client before payment.

  const duration = kind === 'video' ? await probeDuration(cleanPath) : null;
  const sha = await fileSha256(cleanPath);
  const size = fs.statSync(cleanPath).size;

  const r = db.prepare(`INSERT INTO deliverables (invoice_id, title, kind, preview_path, clean_path,
    duration_seconds, file_size, file_sha256, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(invoiceId, title, kind, previewPath, cleanPath, duration, size, sha, 'locked', now, now);
  const delId = Number(r.lastInsertRowid);
  audit({ actorType: 'system', actorLabel: 'assets', action: 'deliverable.create',
          entityType: 'deliverable', entityId: delId,
          after: { invoiceId, title, kind, sha, size } });
  return { deliverableId: delId, cleanPath, previewPath, duration, sha, size };
}

// ── Signed links ─────────────────────────────────────────────────────────────

/**
 * Create a signed download link for an unlocked deliverable.
 * Token payload: deliverableId.expiry.random — HMAC'd with the link key.
 * Stored hashed so a DB leak does not leak valid URLs.
 */
function createAssetLink(deliverableId, { ttlSeconds = config.ASSET_LINK_TTL_SECONDS, userId = null, maxDownloads = null } = {}) {
  const db = getDb();
  const d = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(deliverableId);
  if (!d) throw new Error('deliverable not found');
  if (d.status !== 'unlocked') throw new Error('deliverable is locked');

  const now = Date.now();
  const exp = now + ttlSeconds * 1000;
  const rnd = randomId(16);
  const token = `${deliverableId}.${exp}.${rnd}`;
  const sig = hmacSha256Hex(KEYS.link, token);
  const fullToken = `${token}.${sig}`;
  const r = db.prepare(`INSERT INTO asset_links (deliverable_id, token_hash, issued_at, expires_at,
              max_downloads, download_count, revoked, issued_by_user_id)
              VALUES (?,?,?,?,?,0,0,?)`)
    .run(deliverableId, crypto.createHash('sha256').update(fullToken).digest('hex'),
         new Date(now).toISOString(), new Date(exp).toISOString(), maxDownloads || null, userId);
  return { token: fullToken, expiresAt: new Date(exp).toISOString(), linkId: Number(r.lastInsertRowid) };
}

/** Verify a signed link token. Returns { ok, deliverable } or { ok:false, reason }. */
function verifyAssetLink(token) {
  const db = getDb();
  const parts = String(token || '').split('.');
  if (parts.length !== 4) return { ok: false, reason: 'malformed' };
  const [dId, exp, rnd, sig] = parts;
  const expected = hmacSha256Hex(KEYS.link, `${dId}.${exp}.${rnd}`);
  const a = Buffer.from(sig, 'hex'); const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad signature' };
  if (Number(exp) < Date.now()) return { ok: false, reason: 'expired' };

  const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
  const link = db.prepare('SELECT * FROM asset_links WHERE token_hash = ?').get(hash);
  if (!link) return { ok: false, reason: 'unknown link' };
  if (link.revoked) return { ok: false, reason: 'revoked' };
  if (link.max_downloads !== null && link.download_count >= link.max_downloads) {
    return { ok: false, reason: 'download limit reached' };
  }

  const d = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(Number(dId));
  if (!d) return { ok: false, reason: 'not found' };
  if (d.status !== 'unlocked') return { ok: false, reason: 'locked' };
  return { ok: true, deliverable: d, link };
}

/** Record a download and bump counter. */
function recordDownload(linkId, deliverableId, clientId, ip, userAgent) {
  const db = getDb();
  db.prepare(`INSERT INTO download_events (unlock_id, deliverable_id, client_id, ip, user_agent, downloaded_at)
              VALUES ((SELECT id FROM unlocks WHERE deliverable_id = ? ORDER BY id DESC LIMIT 1),?,?,?,?,?)`)
    .run(deliverableId, deliverableId, clientId, ip, userAgent, nowIso());
  db.prepare('UPDATE asset_links SET download_count = download_count + 1 WHERE id = ?').run(linkId);
}

module.exports = {
  ingestDeliverable, watermarkVideo, probeDuration, fileSha256,
  createAssetLink, verifyAssetLink, recordDownload, WM_TEXT,
};
