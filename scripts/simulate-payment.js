#!/usr/bin/env node
'use strict';
// scripts/simulate-payment.js — send a signed test webhook to a running portal.
// Simulates what Skydo/Infinity would send when a payment credits a VA.
//
// Usage:
//   node scripts/simulate-payment.js --provider skydo \
//     --va SKY-EUR-88012345 --amount 4500.00 --currency EUR \
//     --ref "INV-<year>-00001" --inr 418950.00 --fx 93.1 \
//     [--url http://localhost:3000] [--settled] [--secret hex] [--age seconds]
//
// --settled : also mark the payment as settled (INR credited)
// --age      : backdate the timestamp header (replay testing)

const crypto = require('node:crypto');

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

const provider = arg('provider', 'skydo');
const url = arg('url', 'http://localhost:3000');
const secret = arg('secret') || require('../src/lib/crypto').KEYS.webhook;
const age = Number(arg('age', '0'));

const payload = {
  type: 'payment.credited',
  event_id: `sim-${Date.now()}`,
  data: {
    payment_id: `SIM-${Date.now()}`,
    va_number: arg('va'),
    amount: arg('amount', '100.00'),
    currency: arg('currency', 'USD').toUpperCase(),
    payer_name: arg('payer', 'Simulated Payer'),
    payer_reference: arg('ref', ''),
    settled_inr: arg('inr', arg('settled') ? '0.00' : undefined) ?? null,
    fx_rate: arg('fx', undefined) ?? null,
    payment_date: arg('date', new Date().toISOString().slice(0, 10)),
    payer_country: arg('country', 'US'),
    fira_ref: arg('fira', null),
  },
};

const body = JSON.stringify(payload);
const ts = String(Math.floor(Date.now() / 1000) - Number(age));
const sig = crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${ts}.${body}`).digest('hex');

fetch(`${url}/webhooks/${provider}`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Portal-Signature': sig,
    'X-Portal-Timestamp': ts,
    'X-Portal-Event-Id': payload.event_id,
  },
  body,
}).then(async (r) => {
  console.log('HTTP', r.status, await r.text());
}).catch((e) => {
  console.error('request failed:', e.message);
  process.exit(1);
});
