'use strict';
// src/lib/scheduler.js — minute-level housekeeping in the same process (the
// app is single-process by design; see ARCHITECTURE.md "Known limitations").
// Currently: the daily finance digest. Release delivery has its own faster
// loop in release.js.

const config = require('./config');
const log = require('./logger');

let timer = null;

function start() {
  if (timer || config.isTest()) return;
  const run = () => require('./digest').tick().catch((e) => log.error('digest tick failed', { error: e.message }));
  timer = setInterval(run, 60_000);
  timer.unref();
  if (config.DIGEST_ENABLED) {
    log.info('digest scheduled', { time: config.DIGEST_TIME, tz: config.DIGEST_TZ,
                                   channel: Boolean(config.CLICKUP_FINANCE_CHANNEL_ID) });
  }
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { start, stop };
