#!/usr/bin/env node
'use strict';

require('dotenv').config();
require('./setup-firebase');

process.env.TRIGGER_SOURCE = 'github-actions';
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const { main } = require('../scripts/updateStaleProducts');
const { tryDelegateGhaTask } = require('../services/executionPriorityService');

async function run() {
  try {
    const delegation = await tryDelegateGhaTask({
      actionName: 'stale-products-update',
      command: 'node actions/stale-products-runner.js --direct',
      role: 'db',
      timeoutMinutes: 45,
      claimOverdueMs: 45000
    });
    if (delegation.delegated) {
      console.log(`Stale products runner completed via priority daemon [${delegation.target}].`);
      process.exit(0);
    }
  } catch (delErr) {
    console.warn('Priority delegation skipped, executing directly:', delErr.message);
  }

  await main();
  console.log('Stale products runner finished successfully.');
  process.exit(0);
}

run().catch((err) => {
  console.error('Stale products runner failed:', err);
  process.exit(1);
});
