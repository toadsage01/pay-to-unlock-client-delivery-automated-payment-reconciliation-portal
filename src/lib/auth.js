'use strict';
// src/lib/auth.js — password hashing (scrypt), TOTP (RFC 6238), sessions, CSRF.

const crypto = require('node:crypto');
const { getDb } = require('./db');
const { nowIso, safeEqual } = require('./util');
const config = require('./config');

// ── Scrypt password hashing ───────────────────────────────────────────────────
// Format: scrypt$N$r$p$salt_hex$hash_hex   (N,r,p = 2^15, 8, 1 ≈ 64 MiB memory)

const SCRYPT_N = 1 << 15, SCRYPT_r = 8, SCRYPT_p = 1, KEYLEN = 32;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, KEYLEN,
    { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${SCRYPT_N}$${SCRYPT_r}$${SCRYPT_p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const [algo, Ns, rs, ps, saltHex, hashHex] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length,
      { N: Number(Ns), r: Number(rs), p: Number(ps), maxmem: 128 * 1024 * 1024 });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ── TOTP (RFC 6238), SHA-1, 6 digits, 30s step, ±1 window ─────────────────────

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function hotp(secretBuf, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const offset = h[h.length - 1] & 0x0f;
  const code = ((h[offset] & 0x7f) << 24 | h[offset + 1] << 16 |
                h[offset + 2] << 8 | h[offset + 3]) % 1_000_000;
  return String(code).padStart(6, '0');
}

function totpNow(secretBase32) {
  return hotp(base32Decode(secretBase32), Math.floor(Date.now() / 30000));
}

/** Verify a TOTP with ±1 step window; re-use prevention is per-session. */
function verifyTotp(secretBase32, code) {
  if (!/^\d{6}$/.test(String(code))) return false;
  const secret = base32Decode(secretBase32);
  const counter = Math.floor(Date.now() / 30000);
  for (const c of [counter, counter - 1, counter + 1]) {
    if (safeEqual(hotp(secret, c), code)) return true;
  }
  return false;
}

// ── Sessions ──────────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 8 * 3600 * 1000; // 8h
const SESSION_COOKIE = 'portal_session';

function createSession(userId, { ip = null, userAgent = null } = {}) {
  const db = getDb();
  const id = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(`INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, ip, user_agent, csrf_token)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, userId, new Date(now).toISOString(), new Date(now + SESSION_TTL_MS).toISOString(),
         new Date(now).toISOString(), ip, userAgent, csrf);
  return { id, csrf };
}

function getSession(sessionId) {
  if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 200) return null;
  const db = getDb();
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    return null;
  }
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sessionId);
  return s;
}

function destroySession(sessionId) {
  getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

function destroyUserSessions(userId) {
  getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

// ── Login rate limiting (per user+IP) ────────────────────────────────────────

function loginRateState(userId, ip) {
  const db = getDb();
  const key = `login_rl:${userId}:${ip}`;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  const now = Date.now();
  let state = row ? JSON.parse(row.value) : { count: 0, windowStart: now };
  // reset window if expired
  if (now - state.windowStart > config.LOGIN_RATE_WINDOW_SECONDS * 1000) {
    state = { count: 0, windowStart: now };
  }
  return {
    get blocked() { return state.count >= config.LOGIN_RATE_LIMIT; },
    get remaining() { return Math.max(0, config.LOGIN_RATE_LIMIT - state.count); },
    incr() {
      state.count += 1;
      const exp = new Date(state.windowStart + config.LOGIN_RATE_WINDOW_SECONDS * 1000).toISOString();
      db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(key, JSON.stringify({ ...state, expires: exp }));
      // opportunistic cleanup of long-expired limiter keys
      db.prepare(`DELETE FROM meta WHERE key LIKE 'login_rl:%' AND value LIKE ?`)
        .run(`%"expires":"${new Date(Date.now() - 86_400_000).toISOString().slice(0, 13)}%"`);
    },
    reset() {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    },
  };
}

// ── Authentication flow ───────────────────────────────────────────────────────

function findUserByEmail(email) {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim());
}

/** Attempt login. Returns { ok, user, needsTotp, session?, error? } */
function attemptLogin({ email, password, totpCode, ip, userAgent }) {
  const db = getDb();
  const user = findUserByEmail(email);
  // Uniform-ish responses: do not reveal whether email exists.
  const genericFail = { ok: false, error: 'Invalid email or password' };
  if (!user) {
    // burn time to reduce user-enumeration timing signal
    verifyPassword(password, hashPassword('x'));
    return genericFail;
  }
  if (user.status !== 'active') {
    return { ok: false, error: 'Account is not active. Contact your administrator.' };
  }
  if (new Date(user.locked_until || 0).getTime() > Date.now()) {
    return { ok: false, error: 'Account temporarily locked due to failed attempts.' };
  }

  const rl = loginRateState(user.id, ip || 'unknown');
  if (rl.blocked) {
    return { ok: false, error: 'Too many attempts. Try again later.' };
  }

  if (!verifyPassword(password, user.password_hash)) {
    rl.incr();
    const failed = user.failed_logins + 1;
    const lock = failed >= config.LOGIN_RATE_LIMIT;
    db.prepare('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?')
      .run(failed, lock ? new Date(Date.now() + config.LOGIN_RATE_WINDOW_SECONDS * 1000).toISOString() : null, user.id);
    if (lock) destroyUserSessions(user.id);
    return genericFail;
  }

  if (user.totp_enabled) {
    if (!totpCode) return { ok: false, needsTotp: true, error: 'Enter your 2FA code' };
    if (!verifyTotp(user.totp_secret, totpCode)) {
      rl.incr();
      return { ok: false, needsTotp: true, error: 'Invalid 2FA code' };
    }
  }

  rl.reset();
  db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?')
    .run(nowIso(), user.id);
  const session = createSession(user.id, { ip, userAgent });
  return { ok: true, user, session };
}

module.exports = {
  hashPassword, verifyPassword,
  base32Encode, base32Decode, totpNow, verifyTotp,
  createSession, getSession, destroySession, destroyUserSessions,
  findUserByEmail, attemptLogin, loginRateState,
  SESSION_COOKIE,
};
