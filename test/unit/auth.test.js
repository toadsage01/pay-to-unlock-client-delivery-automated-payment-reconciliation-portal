'use strict';
// test/unit/auth.test.js — password hashing, TOTP, rate limiting.

const test = require('node:test');
const assert = require('node:assert');
require('../helpers');

const { hashPassword, verifyPassword, base32Encode, base32Decode,
        totpNow, verifyTotp, attemptLogin } = require('../../src/lib/auth');
const { freshDb } = require('../helpers');

test('scrypt hash/verify roundtrip', () => {
  const h = hashPassword('S3cure!pass');
  assert.ok(h.startsWith('scrypt$'));
  assert.strictEqual(verifyPassword('S3cure!pass', h), true);
  assert.strictEqual(verifyPassword('wrong', h), false);
  assert.strictEqual(verifyPassword('', h), false);
  // tampered hash
  assert.strictEqual(verifyPassword('S3cure!pass', h.slice(0, -4) + '0000'), false);
});

test('hashes are salted (two hashes differ)', () => {
  assert.notStrictEqual(hashPassword('same'), hashPassword('same'));
});

test('base32 roundtrip', () => {
  const buf = Buffer.from('hello world 123');
  const enc = base32Encode(buf);
  assert.deepStrictEqual(base32Decode(enc), buf);
});

test('TOTP generate and verify with window', () => {
  const secret = base32Encode(require('node:crypto').randomBytes(20));
  const code = totpNow(secret);
  assert.match(code, /^\d{6}$/);
  assert.strictEqual(verifyTotp(secret, code), true);
  assert.strictEqual(verifyTotp(secret, '000000'), false);
  assert.strictEqual(verifyTotp(secret, '12'), false);
});

test('attemptLogin: bad creds, lockout, success', () => {
  const db = freshDb();
  const { getDb } = require('../../src/lib/db');
  const nowIso = require('../../src/lib/util').nowIso;
  getDb().prepare(`INSERT INTO users (email, name, role, password_hash, status, created_at, updated_at)
    VALUES ('t@example.com','T','finance',?, 'active', ?, ?)`)
    .run(hashPassword('Right#Pass1'), nowIso(), nowIso());

  // unknown user
  let r = attemptLogin({ email: 'nope@example.com', password: 'x', ip: '1.1.1.1' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.needsTotp, undefined);

  // wrong password
  r = attemptLogin({ email: 't@example.com', password: 'wrong', ip: '1.1.1.1' });
  assert.strictEqual(r.ok, false);

  // lockout after N failures (env LOGIN_RATE_LIMIT=10)
  for (let i = 0; i < 12; i++) {
    r = attemptLogin({ email: 't@example.com', password: 'wrong', ip: '1.1.1.1' });
  }
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Too many|locked/i);

  // reset state, right password
  getDb().prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE email = ?').run('t@example.com');
  getDb().prepare("DELETE FROM meta WHERE key LIKE 'login_rl:%'").run();
  r = attemptLogin({ email: 't@example.com', password: 'Right#Pass1', ip: '1.1.1.1' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.session.id);
});
