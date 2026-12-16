'use strict';
// src/routes/flash.js — post/redirect/get confirmations without sessions.
// Only whitelisted message keys + integer params are rendered, so a crafted
// ?msg= can't inject text into the page.

const MESSAGES = {
  va_added: () => ['good', 'Account registered.'],
  va_added_backfill: (n, m) => ['good', `Account registered. ${n} earlier payment(s) into it were re-checked; ${m} matched an invoice automatically.`],
  release_saved: () => ['good', 'Release destination saved.'],
  release_saved_unblocked: (n) => ['good', `Release destination saved. ${n} waiting release(s) are being sent now.`],
  release_verified: () => ['good', 'Channel found and saved. Nothing was posted.'],
  release_requeued: () => ['good', 'Release queued again — refresh in a few seconds to see the result.'],
  release_resend: () => ['good', 'Fresh links queued for the client.'],
  digest_posted: () => ['good', 'Digest posted to the finance channel.'],
  digest_not_configured: () => ['warn', 'Digest built, but no finance channel is configured (CLICKUP_FINANCE_CHANNEL_ID) — showing it here instead.'],
};

function int(v) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 && n < 1e6 ? n : 0;
}

function flashFromQuery(query = {}) {
  const f = MESSAGES[query.msg];
  if (!f) return null;
  const [type, msg] = f(int(query.n), int(query.m));
  return { type, msg };
}

module.exports = { flashFromQuery, MESSAGES };
