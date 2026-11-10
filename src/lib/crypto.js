'use strict';
// src/lib/crypto.js — HMAC helpers, HKDF subkeys, signed tokens.

const crypto = require('node:crypto');
const config = require('./config');

// Derive independent subkeys so a compromise of one usage never exposes the
// root secret (webhook verify key, asset-link key, session key stay distinct).
function hkdf(keyMaterial, info, len = 32) {
  return crypto.hkdfSync('sha256', Buffer.from(keyMaterial, 'hex'),
                         Buffer.alloc(32, 0), Buffer.from(info), len);
}

const KEYS = {
  session: hkdf(config.SESSION_SECRET, 'portal/session/v1').toString('hex'),
  webhook: hkdf(config.LINK_SIGNING_KEY, 'portal/webhook/v1').toString('hex'),
  link: hkdf(config.LINK_SIGNING_KEY, 'portal/assetlink/v1').toString('hex'),
  assetEnc: hkdf(config.ASSET_ENCRYPTION_KEY, 'portal/assetenc/v1').toString('hex'),
};

function hmacSha256Hex(keyHex, data) {
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update(data).digest('hex');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Constant-time hex signature comparison. */
function verifySigHex(expectedHex, provided) {
  const a = Buffer.from(String(expectedHex), 'hex');
  const b = Buffer.from(String(provided || ''), 'hex');
  if (a.length !== b.length || b.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = { KEYS, hmacSha256Hex, sha256Hex, verifySigHex, hkdf };
