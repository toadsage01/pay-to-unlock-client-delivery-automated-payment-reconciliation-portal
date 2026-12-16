'use strict';
// src/lib/config.js — central configuration with validation.
// Reads process.env; in production it fails fast on missing secrets.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
// ENV_FILE is an internal override (used by tests to avoid touching the real .env).
const ENV_PATH = process.env.ENV_FILE || path.join(ROOT, '.env');

const DEV_DEFAULTS = {
  SESSION_SECRET: 'dev_only_session_secret_do_not_use_in_production_0000000000000000',
  LINK_SIGNING_KEY: 'dev_only_link_signing_key_do_not_use_in_prod_0000000000000000000',
  ASSET_ENCRYPTION_KEY: 'dev_only_asset_enc_key_do_not_use_in_prod_000000000000000000000',
  BOOTSTRAP_ADMIN_PASSWORD: 'Admin#Dev123',
};

function loadEnvFile() {
  // Lightweight .env parser (no dependency). Never overrides real env vars.
  if (!fs.existsSync(ENV_PATH)) return;
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function intEnv(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`config: ${name} must be an integer, got "${v}"`);
  return n;
}

function numEnv(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseFloat(v);
  if (!Number.isFinite(n)) throw new Error(`config: ${name} must be a number, got "${v}"`);
  return n;
}

// Values from .env.example that mean "not filled in yet". Treating these as
// unset (rather than invalid) lets a fresh clone boot in development; the
// placeholders get replaced by generated secrets, or fail fast in production.
const PLACEHOLDER_VALUES = new Set([
  'change_me', 'change_me_64_hex_chars', 'change_me_or_leave_blank_if_unused',
  'change_me_strong_password', 'placeholder', 'changeme',
]);

function isPlaceholder(v) {
  return PLACEHOLDER_VALUES.has(String(v || '').trim().toLowerCase());
}

/** Set KEY=VALUE in ENV_PATH, replacing an existing KEY line (case-sensitive
 *  exact key match). Atomic write; creates the file with mode 600 if absent. */
function upsertEnvValue(key, value) {
  const lines = fs.existsSync(ENV_PATH)
    ? fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/) : [];
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  let replaced = false;
  const out = lines.map((line) => {
    if (re.test(line)) { replaced = true; return `${key}=${value}`; }
    return line;
  });
  if (!replaced) out.push(`${key}=${value}`);
  const tmp = `${ENV_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${out.filter((l, i, a) => !(l === '' && i === a.length - 1)).join('\n')}\n`,
                   { mode: 0o600 });
  fs.renameSync(tmp, ENV_PATH);
  try { fs.chmodSync(ENV_PATH, 0o600); } catch { /* best effort on odd FS */ }
}

function hexKey(name, requiredLen, devDefault, { persistGenerated = false } = {}) {
  const raw = process.env[name];
  const v = raw === undefined ? undefined : String(raw).trim();

  // Valid secret: correct length, pure hex → use it (lowercased).
  if (v && /^[0-9a-fA-F]+$/.test(v) && v.length === requiredLen) return v.toLowerCase();

  const generate = () => {
    const gen = crypto.randomBytes(requiredLen / 2).toString('hex');
    if (persistGenerated) {
      try {
        upsertEnvValue(name, gen);
        console.warn(`[config] ${name}: invalid or missing — generated a secret and saved it to ${path.basename(ENV_PATH)} (dev only).`);
      } catch {
        console.warn(`[config] ${name}: invalid or missing — generated an in-memory secret (.env not writable).`);
      }
    }
    return gen;
  };

  // Explicitly set but wrong (and not a placeholder) → dev: auto-fix; prod: refuse.
  if (v && v.length > 0 && !isPlaceholder(v)) {
    if (config.NODE_ENV === 'production') {
      throw new Error(`config: ${name} must be exactly ${requiredLen} hex chars (got length ${v.length}). ` +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
    }
    return generate();
  }

  // Unset or placeholder → same policy.
  if (config.NODE_ENV === 'production') {
    throw new Error(`config: ${name} is required in production. Generate one with: ` +
      `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  }
  if (config.NODE_ENV !== 'test') return generate();
  // Tests: deterministic default, no filesystem writes.
  return devDefault;
}

loadEnvFile();

const config = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: intEnv('PORT', 3000),
  BASE_URL: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  ROOT,
  DB_PATH: path.resolve(ROOT, process.env.DB_PATH || 'data/portal.db'),
  UPLOAD_DIR: path.resolve(ROOT, process.env.UPLOAD_DIR || 'uploads'),
  ASSET_DIR: path.resolve(ROOT, process.env.ASSET_DIR || 'assets'),
  FFMPEG_PATH: process.env.FFMPEG_PATH || 'ffmpeg',

  SESSION_SECRET: null, // set below (validated)
  LINK_SIGNING_KEY: null,
  ASSET_ENCRYPTION_KEY: null,

  BOOTSTRAP_ADMIN_EMAIL: process.env.BOOTSTRAP_ADMIN_EMAIL || 'admin@example.com',
  // Validated below (placeholder-aware; auto-set in dev only on FIRST boot
  // when the users table is still empty — see bootstrapAdmin in server.js).

  WEBHOOK_MAX_AGE_SECONDS: intEnv('WEBHOOK_MAX_AGE_SECONDS', 300),

  SKYDO_WEBHOOK_SECRET: process.env.SKYDO_WEBHOOK_SECRET || '',
  INFINITY_WEBHOOK_SECRET: process.env.INFINITY_WEBHOOK_SECRET || '',
  SKYDO_EXPORT_CSV_PASSWORD: process.env.SKYDO_EXPORT_CSV_PASSWORD || '',
  INFINITY_EXPORT_CSV_PASSWORD: process.env.INFINITY_EXPORT_CSV_PASSWORD || '',

  RECON_TOLERANCE_ABS: intEnv('RECON_TOLERANCE_ABS', 200),       // minor units
  RECON_TOLERANCE_REL: numEnv('RECON_TOLERANCE_REL', 0.005),      // 0.5%
  RECON_AUTO_APPLY_THRESHOLD: numEnv('RECON_AUTO_APPLY_THRESHOLD', 0.90),
  RECON_REVIEW_THRESHOLD: numEnv('RECON_REVIEW_THRESHOLD', 0.70),

  ASSET_LINK_TTL_SECONDS: intEnv('ASSET_LINK_TTL_SECONDS', 86400),

  // ── Client release automation (ClickUp) ──────────────────────────────────
  // off    → unlocks never queue a release (pre-v2 behaviour)
  // shadow → releases are composed and logged (and posted to the internal
  //          CLICKUP_SHADOW_CHANNEL_ID if set) but never reach the client
  // live   → the signed link is posted to the client's ClickUp destination
  RELEASE_MODE: (process.env.RELEASE_MODE || 'shadow').trim().toLowerCase(),
  RELEASE_LINK_TTL_HOURS: intEnv('RELEASE_LINK_TTL_HOURS', 168),       // 7 days
  RELEASE_LINK_MAX_DOWNLOADS: intEnv('RELEASE_LINK_MAX_DOWNLOADS', 0),  // 0 = unlimited
  RELEASE_MAX_ATTEMPTS: intEnv('RELEASE_MAX_ATTEMPTS', 8),
  RELEASE_POLL_SECONDS: intEnv('RELEASE_POLL_SECONDS', 15),

  CLICKUP_API_BASE: (process.env.CLICKUP_API_BASE || 'https://api.clickup.com').replace(/\/+$/, ''),
  CLICKUP_API_TOKEN: (process.env.CLICKUP_API_TOKEN || '').trim(),
  CLICKUP_WORKSPACE_ID: (process.env.CLICKUP_WORKSPACE_ID || '').trim(),
  CLICKUP_SHADOW_CHANNEL_ID: (process.env.CLICKUP_SHADOW_CHANNEL_ID || '').trim(),
  CLICKUP_FINANCE_CHANNEL_ID: (process.env.CLICKUP_FINANCE_CHANNEL_ID || '').trim(),
  CLICKUP_TIMEOUT_MS: intEnv('CLICKUP_TIMEOUT_MS', 15000),

  // ── Daily finance digest ─────────────────────────────────────────────────
  DIGEST_ENABLED: ['1', 'true', 'yes'].includes(String(process.env.DIGEST_ENABLED || '').toLowerCase()),
  DIGEST_TIME: (process.env.DIGEST_TIME || '09:30').trim(),         // HH:MM, DIGEST_TZ
  DIGEST_TZ: (process.env.DIGEST_TZ || 'Asia/Kolkata').trim(),

  LOG_FILE: path.resolve(ROOT, process.env.LOG_FILE || 'logs/app.log'),

  LOGIN_RATE_LIMIT: intEnv('LOGIN_RATE_LIMIT', 10),
  LOGIN_RATE_WINDOW_SECONDS: intEnv('LOGIN_RATE_WINDOW_SECONDS', 900),

  isProd() { return this.NODE_ENV === 'production'; },
  isDev() { return this.NODE_ENV === 'development'; },
  isTest() { return this.NODE_ENV === 'test'; },
};

// ── Secret validation (placeholder-aware; dev auto-generates + persists) ────
config.SESSION_SECRET = hexKey('SESSION_SECRET', 64, DEV_DEFAULTS.SESSION_SECRET, { persistGenerated: true });
config.LINK_SIGNING_KEY = hexKey('LINK_SIGNING_KEY', 64, DEV_DEFAULTS.LINK_SIGNING_KEY, { persistGenerated: true });
config.ASSET_ENCRYPTION_KEY = hexKey('ASSET_ENCRYPTION_KEY', 64, DEV_DEFAULTS.ASSET_ENCRYPTION_KEY, { persistGenerated: true });

// Bootstrap admin password: placeholder/missing is fine in dev (dev default
// is used and printed by the seed script); production demands a real one.
{
  const pw = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (config.NODE_ENV === 'production' && (!pw || isPlaceholder(pw))) {
    throw new Error('config: BOOTSTRAP_ADMIN_PASSWORD must be set to a strong password in production');
  }
  config.BOOTSTRAP_ADMIN_PASSWORD = (pw && !isPlaceholder(pw)) ? pw : DEV_DEFAULTS.BOOTSTRAP_ADMIN_PASSWORD;
}

// ── Release automation validation ──────────────────────────────────────────
if (!['off', 'shadow', 'live'].includes(config.RELEASE_MODE)) {
  throw new Error(`config: RELEASE_MODE must be off, shadow or live (got "${config.RELEASE_MODE}")`);
}
if (config.CLICKUP_API_TOKEN && isPlaceholder(config.CLICKUP_API_TOKEN)) config.CLICKUP_API_TOKEN = '';
if (config.RELEASE_MODE === 'live' && config.NODE_ENV === 'production'
    && (!config.CLICKUP_API_TOKEN || !config.CLICKUP_WORKSPACE_ID)) {
  throw new Error('config: RELEASE_MODE=live needs CLICKUP_API_TOKEN and CLICKUP_WORKSPACE_ID');
}
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config.DIGEST_TIME)) {
  throw new Error(`config: DIGEST_TIME must be HH:MM (24h), got "${config.DIGEST_TIME}"`);
}
try { new Intl.DateTimeFormat('en-GB', { timeZone: config.DIGEST_TZ }); }
catch { throw new Error(`config: DIGEST_TZ "${config.DIGEST_TZ}" is not a valid IANA time zone`); }

// Ensure dirs exist
for (const d of [path.dirname(config.DB_PATH), config.UPLOAD_DIR, config.ASSET_DIR,
                 path.join(config.ASSET_DIR, 'watermarked'), path.join(config.ASSET_DIR, 'clean'),
                 path.dirname(config.LOG_FILE)]) {
  fs.mkdirSync(d, { recursive: true });
}

module.exports = config;
