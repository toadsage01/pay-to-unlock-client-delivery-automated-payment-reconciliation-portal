#!/usr/bin/env node
'use strict';
// scripts/fill-secrets.js — generate and persist any missing/placeholder
// secrets into .env. Safe to re-run: existing valid values are never touched.
//
// Usage: node scripts/fill-secrets.js        (or: npm run secrets)
//   --force    regenerate ALL secrets (invalidates sessions, links, webhook sigs)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ENV_PATH = path.join(__dirname, '..', '.env');
const EXAMPLE = path.join(__dirname, '..', '.env.example');

const HEX_KEYS = ['SESSION_SECRET', 'LINK_SIGNING_KEY', 'ASSET_ENCRYPTION_KEY'];

const PLACEHOLDER_VALUES = new Set([
  'change_me', 'change_me_64_hex_chars', 'change_me_or_leave_blank_if_unused',
  'change_me_strong_password', 'placeholder', 'changeme',
]);

function isPlaceholder(v) {
  return PLACEHOLDER_VALUES.has(String(v || '').trim().toLowerCase());
}

function parseEnv(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    map.set(line.slice(0, eq).trim(), raw);
  }
  return map;
}

function main() {
  const force = process.argv.includes('--force');

  // Start from .env if present, otherwise from .env.example (placeholders).
  let text;
  if (fs.existsSync(ENV_PATH)) text = fs.readFileSync(ENV_PATH, 'utf8');
  else if (fs.existsSync(EXAMPLE)) text = fs.readFileSync(EXAMPLE, 'utf8');
  else text = '';

  const existing = parseEnv(text);
  const changed = [];
  const lines = text.split(/\r?\n/);

  for (const key of HEX_KEYS) {
    const current = existing.has(key) ? existing.get(key).slice(existing.get(key).indexOf('=') + 1).trim() : '';
    const valid = /^[0-9a-fA-F]{64}$/.test(current);
    if (valid && !force) continue;
    const gen = crypto.randomBytes(32).toString('hex');
    const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    const idx = lines.findIndex((l) => re.test(l));
    if (idx !== -1) lines[idx] = `${key}=${gen}`;
    else lines.push(`${key}=${gen}`);
    changed.push(key);
  }

  if (!changed.length) {
    console.log('All secrets already set and valid — nothing to do.');
    return;
  }

  // Trim trailing blank lines, ensure single newline at EOF.
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = `${lines.join('\n')}\n`;

  const tmp = `${ENV_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, out, { mode: 0o600 });
  fs.renameSync(tmp, ENV_PATH);
  try { fs.chmodSync(ENV_PATH, 0o600); } catch { /* best effort */ }

  console.log(`Wrote ${ENV_PATH}:`);
  for (const k of changed) {
    const v = parseEnv(fs.readFileSync(ENV_PATH, 'utf8')).get(k);
    const val = v.slice(v.indexOf('=') + 1).trim();
    console.log(`  ${k} = ${val.slice(0, 8)}…${val.slice(-4)} (${val.length} hex chars)`);
  }
  console.log('\n.env is gitignored. Never commit real secrets.');
}

main();
