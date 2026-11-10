'use strict';
// src/lib/logger.js — minimal structured logger to stdout + file.

const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN = LEVELS[process.env.LOG_LEVEL] || (config.isProd() ? 'info' : 'debug');

function write(level, msg, fields) {
  if (LEVELS[level] < LEVELS[MIN]) return;
  const rec = { t: new Date().toISOString(), level, msg, ...fields };
  const line = JSON.stringify(rec);
  process.stdout.write(line + '\n');
  try {
    fs.appendFileSync(config.LOG_FILE, line + '\n');
  } catch { /* logging must never crash the app */ }
}

module.exports = {
  debug: (msg, fields = {}) => write('debug', msg, fields),
  info: (msg, fields = {}) => write('info', msg, fields),
  warn: (msg, fields = {}) => write('warn', msg, fields),
  error: (msg, fields = {}) => write('error', msg, fields),
};
