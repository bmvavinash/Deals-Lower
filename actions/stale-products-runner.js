#!/usr/bin/env node
'use strict';

require('dotenv').config();
require('./setup-firebase');

process.env.TRIGGER_SOURCE = 'github-actions';
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const { main } = require('../scripts/updateStaleProducts');
const { tryDelegateGhaTask } = require('../services/executionPriorityService');
const {
  checkShouldSkipRecentRun,
  markExecutionFresh
} = require('../services/executionFreshnessGuard');

async function run() {
  const actionName = 'stale-products-update';
  const skipCheck = await checkShouldSkipRecentRun({ actionName });
  if (skipCheck.shouldSkip) {
    console.log(`[${new Date().toISOString()}] ⏭️ SKIPPED: "${actionName}" already ran ${skipCheck.ageMinutes}m ago via [${skipCheck.runnerType}] (${skipCheck.hostname}) within the ${skipCheck.windowMinutes}m window (${skipCheck.reason}).`);
    process.exit(0);
  }

  try {
    const delegation = await tryDelegateGhaTask({
      actionName,
      command: 'node actions/stale-products-runner.js --direct',
      role: 'db',
      timeoutMinutes: 45,
      claimOverdueMs: 45000,
      allowLocalRecall: false
    });
    if (delegation.delegated) {
      console.log(`Stale products runner completed via priority daemon [${delegation.target}].`);
      process.exit(0);
    }
  } catch (delErr) {
    console.warn('Priority delegation skipped, executing directly:', delErr.message);
  }

  await main();
  await markExecutionFresh({ actionName, success: true });
  console.log('Stale products runner finished successfully.');
  process.exit(0);
}

run().catch(async (err) => {
  await markExecutionFresh({ actionName: 'stale-products-update', success: false, meta: { error: err.message } }).catch(() => {});
  console.error('Stale products runner failed:', err);
  process.exit(1);
});
