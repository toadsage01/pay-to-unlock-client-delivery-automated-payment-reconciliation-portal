'use strict';
// src/lib/config.js — central configuration with validation.
// Reads process.env; in production it fails fast on missing secrets.

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..', '..');

const DEV_DEFAULTS = {
  SESSION_SECRET: 'dev_only_session_secret_do_not_use_in_production_0000000000000000',
  LINK_SIGNING_KEY: 'dev_only_link_signing_key_do_not_use_in_prod_0000000000000000000',
  ASSET_ENCRYPTION_KEY: 'dev_only_asset_enc_key_do_not_use_in_prod_000000000000000000000',
  BOOTSTRAP_ADMIN_PASSWORD: 'Admin#Dev123',
};

function loadEnvFile() {
  // Lightweight .env parser (no dependency). Never overrides real env vars.
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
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

function hexKey(name, requiredLen, devDefault) {
  const v = process.env[name];
  if (v && /^[0-9a-fA-F]+$/.test(v) && v.length === requiredLen) return v.toLowerCase();
  if (v && v.length > 0) throw new Error(`config: ${name} must be ${requiredLen} hex chars`);
  if (config.NODE_ENV === 'production') {
    throw new Error(`config: ${name} is required in production`);
  }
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
  BOOTSTRAP_ADMIN_PASSWORD: process.env.BOOTSTRAP_ADMIN_PASSWORD || DEV_DEFAULTS.BOOTSTRAP_ADMIN_PASSWORD,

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

  LOG_FILE: path.resolve(ROOT, process.env.LOG_FILE || 'logs/app.log'),

  LOGIN_RATE_LIMIT: intEnv('LOGIN_RATE_LIMIT', 10),
  LOGIN_RATE_WINDOW_SECONDS: intEnv('LOGIN_RATE_WINDOW_SECONDS', 900),

  isProd() { return this.NODE_ENV === 'production'; },
  isDev() { return this.NODE_ENV === 'development'; },
  isTest() { return this.NODE_ENV === 'test'; },
};

config.SESSION_SECRET = hexKey('SESSION_SECRET', 64, DEV_DEFAULTS.SESSION_SECRET);
config.LINK_SIGNING_KEY = hexKey('LINK_SIGNING_KEY', 64, DEV_DEFAULTS.LINK_SIGNING_KEY);
config.ASSET_ENCRYPTION_KEY = hexKey('ASSET_ENCRYPTION_KEY', 64, DEV_DEFAULTS.ASSET_ENCRYPTION_KEY);

// Ensure dirs exist
for (const d of [path.dirname(config.DB_PATH), config.UPLOAD_DIR, config.ASSET_DIR,
                 path.join(config.ASSET_DIR, 'watermarked'), path.join(config.ASSET_DIR, 'clean'),
                 path.dirname(config.LOG_FILE)]) {
  fs.mkdirSync(d, { recursive: true });
}

module.exports = config;
