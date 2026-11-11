'use strict';
// test/helpers.js — shared test setup: isolated DB, HMAC signer, HTTP client.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const TEST_DB = path.join(ROOT, 'data', 'test.db');

// Must be set BEFORE any src module is required (config reads env at load).
// Only set defaults that are not already configured by the requiring test file.
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DB_PATH = process.env.DB_PATH || 'data/test.db';
process.env.UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads-test';
process.env.ASSET_DIR = process.env.ASSET_DIR || 'assets-test';
process.env.LOG_FILE = process.env.LOG_FILE || 'logs/test.log';
process.env.WEBHOOK_MAX_AGE_SECONDS = process.env.WEBHOOK_MAX_AGE_SECONDS || '300';

function freshDb() {
  const { resetDbForTest } = require('../src/lib/db');
  resetDbForTest();
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  const { getDb } = require('../src/lib/db');
  return getDb();
}

function makeDemoVideo(dir, name = 'demo.mp4', seconds = 2) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i',
    `testsrc2=size=320x180:rate=12:duration=${seconds}`, '-f', 'lavfi', '-i',
    `sine=frequency=440:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast',
    '-c:a', 'aac', '-shortest', p], { stdio: 'pipe' });
  return p;
}

/** Sign a webhook body the way providers must. */
function signWebhook(secretHex, ts, body) {
  const crypto = require('node:crypto');
  return crypto.createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(`${ts}.${body}`).digest('hex');
}

/** Send a webhook to the test server. */
async function sendWebhook(port, provider, { body, ts, sig, eventId }) {
  return fetch(`http://127.0.0.1:${port}/webhooks/${provider}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Portal-Signature': sig,
      'X-Portal-Timestamp': String(ts),
      ...(eventId ? { 'X-Portal-Event-Id': eventId } : {}),
    },
    body,
  });
}

/** Cookie-jar-ish login helper; returns { cookie, csrf }. */
async function login(port, email, password) {
  const r = await fetch(`http://127.0.0.1:${port}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}`,
  });
  const setCookie = r.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  // fetch csrf from a page
  const page = await fetch(`http://127.0.0.1:${port}/dashboard`, {
    headers: { Cookie: cookie },
  });
  const html = await page.text();
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  return { cookie, csrf: m ? m[1] : null, page };
}

async function get(port, pathname, cookie) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual',
  });
  return { status: r.status, headers: r.headers, text: await r.text(),
           location: r.headers.get('location') };
}

async function postForm(port, pathname, body, cookie, csrf) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: csrf ? `${body}&_csrf=${encodeURIComponent(csrf)}` : body,
  });
  return { status: r.status, location: r.headers.get('location'), text: await r.text() };
}

module.exports = { ROOT, TEST_DB, freshDb, makeDemoVideo, signWebhook, sendWebhook, login, get, postForm };
