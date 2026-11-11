'use strict';
// src/providers/index.js — provider registry & adapter contract.
//
// Both Skydo and Infinity (YC W24) are virtual-account cross-border collection
// platforms. As of research date (2026-11) neither exposes a public developer
// API or webhooks; funds arrive as INR credits with FIRA. This portal is
// therefore built around a provider abstraction with THREE ingestion paths:
//
//   1. webhook   — signed HTTP callbacks (ready for when providers offer them,
//                  and used today by our internal "payment-event relay" that
//                  forwards provider dashboard emails/exports via a signed hop)
//   2. csv_import — dashboard export CSVs (Skydo/Infinity both can export)
//   3. manual_entry — finance team typing what they see in the dashboard
//
// All paths converge on the same normalised payments table + reconciliation
// engine, so adding a real webhook later is a config change, not a rebuild.

const skydo = require('./skydo');
const infinity = require('./infinity');
const manual = require('./manual');

const REGISTRY = { skydo, infinity, manual };

function getProvider(name) {
  const p = REGISTRY[name];
  if (!p) throw new Error(`unknown provider: ${name}`);
  return p;
}

module.exports = { getProvider, REGISTRY };
