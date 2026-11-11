'use strict';
// test/unit/config.test.js — secret loading policy.
//
// Scenarios covered (each in a fresh subprocess so config.js loads cleanly):
//   1. no .env at all (dev)        → secrets auto-generated, .env created 600
//   2. placeholder .env (dev)      → placeholders replaced with generated hex
//   3. wrong-length secret (dev)   → auto-generated + persisted, no crash
//   4. valid .env (dev)            → used as-is, file untouched
//   5. placeholder .env (prod)     → refuses to start
//   6. wrong-length secret (prod)  → refuses to start
//   7. placeholder admin pw (prod) → refuses to start
//   8. fill-secrets.js             → fills placeholders; second run = no-op

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'cfgtest-'));

const PROBE = `
const config = require(${JSON.stringify(path.join(ROOT, 'src/lib/config.js'))});
console.log(JSON.stringify({
  session: config.SESSION_SECRET, link: config.LINK_SIGNING_KEY,
  asset: config.ASSET_ENCRYPTION_KEY, adminPw: config.BOOTSTRAP_ADMIN_PASSWORD,
}));
`;

function runProbe({ envPath, nodeEnv = 'development', extraEnv = {} }) {
  const env = {
    ...process.env,
    NODE_ENV: nodeEnv,
    ENV_FILE: envPath,
    ...extraEnv,
  };
  return spawnSync(process.execPath, ['-e', PROBE], { env, encoding: 'utf8' });
}

const HEX64 = /^[0-9a-f]{64}$/;
const EXAMPLE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');

test('no .env (dev): secrets auto-generated and persisted with mode 600', () => {
  const envPath = path.join(TMP, 'none.env');
  const r = runProbe({ envPath });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.match(out.session, HEX64);
  assert.match(out.link, HEX64);
  assert.match(out.asset, HEX64);
  // persisted for the next boot
  const saved = fs.readFileSync(envPath, 'utf8');
  assert.match(saved, /SESSION_SECRET=[0-9a-f]{64}/);
  assert.match(saved, /LINK_SIGNING_KEY=[0-9a-f]{64}/);
  assert.match(saved, /ASSET_ENCRYPTION_KEY=[0-9a-f]{64}/);
  // 0600 permissions
  assert.strictEqual(fs.statSync(envPath).mode & 0o777, 0o600);
  // stable across reloads (second probe reuses the persisted values)
  const r2 = runProbe({ envPath });
  const out2 = JSON.parse(r2.stdout.trim().split('\n').pop());
  assert.strictEqual(out2.session, out.session);
});

test('placeholder .env (dev): CHANGE_ME values replaced in place', () => {
  const envPath = path.join(TMP, 'placeholder.env');
  fs.writeFileSync(envPath, EXAMPLE, { mode: 0o600 });
  const r = runProbe({ envPath });
  assert.strictEqual(r.status, 0, r.stderr);
  const saved = fs.readFileSync(envPath, 'utf8');
  // placeholders gone, real hex in
  assert.doesNotMatch(saved, /CHANGE_ME_64_HEX_CHARS/);
  assert.match(saved, /SESSION_SECRET=[0-9a-f]{64}/);
  // untouched unrelated keys survive
  assert.match(saved, /RECON_AUTO_APPLY_THRESHOLD=0.90/);
  // comments preserved
  assert.match(saved, /# ── Skydo/);
});

test('wrong-length secret (dev): auto-fixed and persisted', () => {
  const envPath = path.join(TMP, 'wronglen.env');
  fs.writeFileSync(envPath,
    'SESSION_SECRET=abc123\nLINK_SIGNING_KEY=\nASSET_ENCRYPTION_KEY=zzz-not-hex\n', { mode: 0o600 });
  const r = runProbe({ envPath });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.match(out.session, HEX64);
  assert.match(out.asset, HEX64);
  const saved = fs.readFileSync(envPath, 'utf8');
  assert.doesNotMatch(saved, /SESSION_SECRET=abc123/);
  assert.match(saved, /SESSION_SECRET=[0-9a-f]{64}/);
});

test('valid .env (dev): used as-is, file untouched', () => {
  const envPath = path.join(TMP, 'valid.env');
  const good = EXAMPLE
    .replace('SESSION_SECRET=CHANGE_ME_64_HEX_CHARS', 'SESSION_SECRET=' + 'a'.repeat(64))
    .replace('LINK_SIGNING_KEY=CHANGE_ME_64_HEX_CHARS', 'LINK_SIGNING_KEY=' + 'b'.repeat(64))
    .replace('ASSET_ENCRYPTION_KEY=CHANGE_ME_64_HEX_CHARS', 'ASSET_ENCRYPTION_KEY=' + 'c'.repeat(64));
  fs.writeFileSync(envPath, good, { mode: 0o600 });
  const before = fs.statSync(envPath).mtimeMs;
  const r = runProbe({ envPath });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.strictEqual(out.session, 'a'.repeat(64));
  assert.strictEqual(out.link, 'b'.repeat(64));
  assert.strictEqual(out.asset, 'c'.repeat(64));
  assert.strictEqual(fs.statSync(envPath).mtimeMs, before);
});

test('placeholder .env (prod): refuses to start', () => {
  const envPath = path.join(TMP, 'prodph.env');
  fs.writeFileSync(envPath, EXAMPLE, { mode: 0o600 });
  const r = runProbe({ envPath, nodeEnv: 'production' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /SESSION_SECRET is required in production/);
});

test('wrong-length secret (prod): refuses to start with hint', () => {
  const envPath = path.join(TMP, 'prodbad.env');
  fs.writeFileSync(envPath, 'SESSION_SECRET=tooshort\n', { mode: 0o600 });
  const r = runProbe({ envPath, nodeEnv: 'production' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /SESSION_SECRET must be exactly 64 hex chars/);
});

test('placeholder admin password (prod): refuses to start', () => {
  const envPath = path.join(TMP, 'prodadmin.env');
  fs.writeFileSync(envPath,
    `SESSION_SECRET=${'a'.repeat(64)}\nLINK_SIGNING_KEY=${'b'.repeat(64)}\n` +
    `ASSET_ENCRYPTION_KEY=${'c'.repeat(64)}\nBOOTSTRAP_ADMIN_PASSWORD=CHANGE_ME_STRONG_PASSWORD\n`,
    { mode: 0o600 });
  const r = runProbe({ envPath, nodeEnv: 'production' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /BOOTSTRAP_ADMIN_PASSWORD/);
});

test('fill-secrets.js: fills placeholders, preserves other lines, second run no-op', () => {
  // The script writes .env next to its own location (repo root), so we run a
  // COPY of the script inside a temp repo layout to stay isolated.
  const work = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'fillsec-'));
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(work, '.env.example'));
  fs.copyFileSync(path.join(ROOT, 'scripts/fill-secrets.js'), path.join(work, 'scripts/fill-secrets.js'));

  const r1 = spawnSync(process.execPath, [path.join(work, 'scripts/fill-secrets.js')],
                       { cwd: work, encoding: 'utf8' });
  assert.strictEqual(r1.status, 0, r1.stderr);
  const env1 = fs.readFileSync(path.join(work, '.env'), 'utf8');
  assert.doesNotMatch(env1, /CHANGE_ME_64_HEX_CHARS/);
  assert.match(env1, /SESSION_SECRET=[0-9a-f]{64}/);
  assert.match(env1, /RECON_AUTO_APPLY_THRESHOLD=0.90/);   // unrelated lines kept
  assert.match(env1, /# ── Skydo/);                        // comments kept
  assert.strictEqual(fs.statSync(path.join(work, '.env')).mode & 0o777, 0o600);

  // Second run: valid values are not touched (mtime unchanged)
  const before = fs.readFileSync(path.join(work, '.env'), 'utf8');
  const r2 = spawnSync(process.execPath, [path.join(work, 'scripts/fill-secrets.js')],
                       { cwd: work, encoding: 'utf8' });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /nothing to do/i);
  assert.strictEqual(fs.readFileSync(path.join(work, '.env'), 'utf8'), before);

  fs.rmSync(work, { recursive: true, force: true });
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});
