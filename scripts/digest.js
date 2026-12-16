#!/usr/bin/env node
'use strict';
// scripts/digest.js — print (or post) the finance digest.
// Usage: node scripts/digest.js           print to stdout
//        node scripts/digest.js --post    post to CLICKUP_FINANCE_CHANNEL_ID
// Handy for cron on hosts where the in-process scheduler is disabled.

const digest = require('../src/lib/digest');

(async () => {
  if (process.argv.includes('--post')) {
    const r = await digest.post({ actorLabel: 'digest-cli' });
    if (!r.posted) {
      console.error('Not posted: CLICKUP_FINANCE_CHANNEL_ID / CLICKUP_API_TOKEN / CLICKUP_WORKSPACE_ID not set.\n');
      console.log(r.markdown);
      process.exit(2);
    }
    console.log(`Posted (message ${r.messageId}).`);
  } else {
    console.log(digest.build().markdown);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
