#!/usr/bin/env node
'use strict';

require('dotenv').config();
require('./setup-firebase');

const { extractAndSyncCoupons } = require('../services/couponExtractorService');
const { githubActionLogger } = require('../services/githubActionLogger');
const { executionTracker } = require('../services/executionTracker');
const { notifyNotificationFailure } = require('../services/notificationFailureAlertService');
const { checkShouldSkipRecentRun, markExecutionFresh } = require('../services/executionFreshnessGuard');

/**
 * Coupons Extraction Runner for GitHub Actions, Local Daemon, and Oracle Cloud VM.
 * Extracts coupons from Cuelinks Offers/Coupons API + Amazon/Flipkart/Myntra/Ajio store pages + Catalog DB,
 * syncs to Firebase RTDB (/coupons & /couponsMeta) + database/coupons.json, and dispatches Telegram alerts.
 */
async function main() {
  const actionName = 'coupons-fetch';
  const args = process.argv.slice(2);
  const isDirect = args.includes('--direct') || process.env.SKIP_DELEGATION === 'true';
  const skipBrowser = args.includes('--skip-browser') || process.env.SKIP_BROWSER === 'true';
  const sources = process.env.COUPON_SOURCES || 'all';
  const force = args.includes('--force') || process.env.FORCE_RUN === 'true';

  console.log(`[${new Date().toISOString()}] 🎟️ Starting coupons-runner (direct=${isDirect}, skipBrowser=${skipBrowser}, sources=${sources})...`);

  if (!isDirect) {
    const skipCheck = await checkShouldSkipRecentRun({ actionName, force });
    if (skipCheck.shouldSkip) {
      console.log(`[${new Date().toISOString()}] ⏭️ SKIPPED: "${actionName}" already ran ${skipCheck.ageMinutes}m ago via [${skipCheck.runnerType}] (${skipCheck.hostname}) within the ${skipCheck.windowMinutes}m window (${skipCheck.reason}).`);
      process.exit(0);
    }

    try {
      const { tryDelegateGhaTask } = require('../services/executionPriorityService');
      const delegation = await tryDelegateGhaTask({
        actionName,
        command: 'node actions/coupons-runner.js --direct',
        role: 'coupons',
        timeoutMinutes: 15,
        claimOverdueMs: 45000,
        allowLocalRecall: false
      });
      if (delegation.delegated) {
        console.log(`[${new Date().toISOString()}] ✅ Coupons runner completed via priority daemon [${delegation.target}].`);
        process.exit(0);
      }
    } catch (delErr) {
      console.warn('Coupons priority delegation skipped, running directly:', delErr.message);
    }
  }

  const timeoutId = setTimeout(async () => {
    console.error(`[${new Date().toISOString()}] TIMEOUT: coupons-runner exceeded 15 minutes`);
    await notifyNotificationFailure({ channel: 'Coupons Runner', context: actionName, error: 'Timed out after 15 minutes' }).catch(() => {});
    process.exit(1);
  }, 15 * 60 * 1000);

  const originLabel = process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : (process.env.DAEMON_TYPE || 'local');

  try {
    await githubActionLogger.startAction(actionName, { type: 'coupons', sources });
  } catch (e) {
    console.warn('githubActionLogger start warning:', e.message);
  }

  try {
    await executionTracker.startDbUpdateExecution(actionName, originLabel, {
      origin: process.env.GITHUB_ACTIONS === 'true' ? 'GitHub Actions' : 'Local/Oracle Daemon'
    });
  } catch (e) {
    console.warn('Execution tracker start warning:', e.message);
  }

  try {
    const result = await extractAndSyncCoupons({
      sources,
      skipBrowser,
      notifyTelegram: process.env.DISABLE_COUPON_TELEGRAM !== 'true'
    });

    const summary = {
      extractedCount: result.extractedCount,
      activeCount: result.meta?.activeCount || 0,
      codeCouponsCount: result.meta?.codeCouponsCount || 0,
      clipCouponsCount: result.meta?.clipCouponsCount || 0,
      newlyAddedCount: result.newlyAddedCount,
      sourceCounts: result.meta?.sourceCounts || {},
      durationMs: result.durationMs
    };

    try {
      await githubActionLogger.completeAction(actionName, summary);
    } catch (e) {}

    try {
      await executionTracker.endDbUpdateExecution('completed', summary);
    } catch (e) {}

    await markExecutionFresh({
      actionName,
      success: true,
      meta: summary
    }).catch(() => {});

    console.log(`[${new Date().toISOString()}] ✅ Coupons extraction summary:`, JSON.stringify(summary, null, 2));
    clearTimeout(timeoutId);
    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ❌ ERROR in coupons-runner:`, error);
    try { await githubActionLogger.failAction(actionName, error); } catch (_) {}
    try { await notifyNotificationFailure({ channel: 'Coupons Runner', context: actionName, error: error.message }); } catch (_) {}
    try { await executionTracker.endDbUpdateExecution('failed', { error: error.message }); } catch (_) {}
    await markExecutionFresh({ actionName, success: false, meta: { error: error.message } }).catch(() => {});
    clearTimeout(timeoutId);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  console.log('Received SIGTERM, exiting gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT, exiting gracefully...');
  process.exit(0);
});

main();
