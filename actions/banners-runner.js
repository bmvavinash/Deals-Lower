#!/usr/bin/env node
'use strict';

require('dotenv').config();
require('./setup-firebase');
const { extractBanners, BannerExtractor } = require('../dataSources/bannerExtractor');
const bannerDB = require('../database/firebaseDB/bannerDB');
const { executionTracker } = require('../services/executionTracker');
const { githubActionLogger } = require('../services/githubActionLogger');
const { notifyNotificationFailure } = require('../services/notificationFailureAlertService');
const { checkShouldSkipRecentRun } = require('../services/executionFreshnessGuard');

/**
 * Runner script to extract banners from all platform homepages and store in Firebase,
 * then check for active live/slot deals to trigger configured notifications.
 */
async function main() {
  const actionName = 'banners-fetch';
  console.log(`[${new Date().toISOString()}] Starting banners-runner...`);

  const skipCheck = await checkShouldSkipRecentRun({ actionName });
  if (skipCheck.shouldSkip) {
    console.log(`[${new Date().toISOString()}] ⏭️ SKIPPED: "${actionName}" already ran ${skipCheck.ageMinutes}m ago via [${skipCheck.runnerType}] (${skipCheck.hostname}) within the ${skipCheck.windowMinutes}m window (${skipCheck.reason}).`);
    process.exit(0);
  }

  try {
    const { tryDelegateGhaTask } = require('../services/executionPriorityService');
    const delegation = await tryDelegateGhaTask({
      actionName,
      command: 'node actions/banners-runner.js --direct',
      role: 'banners',
      timeoutMinutes: 15,
      claimOverdueMs: 45000,
      allowLocalRecall: false
    });
    if (delegation.delegated) {
      console.log(`[${new Date().toISOString()}] ✅ Banners runner completed via priority daemon [${delegation.target}].`);
      process.exit(0);
    }
  } catch (delErr) {
    console.warn('Banners priority delegation skipped, running directly:', delErr.message);
  }
  
  // Set 15-minute timeout
  const timeoutId = setTimeout(async () => {
    console.error(`[${new Date().toISOString()}] TIMEOUT: banners-runner exceeded 15 minutes`);
    await notifyNotificationFailure({ channel: 'Banners Runner', context: actionName, error: 'Timed out after 15 minutes' });
    process.exit(1);
  }, 15 * 60 * 1000);

  await githubActionLogger.startAction(actionName, { type: 'banners' });
  try {
    await executionTracker.startDbUpdateExecution('banners-fetch', 'github-actions', { origin: 'GitHub Actions' });
  } catch (trackerErr) {
    console.warn('Execution tracker start warning:', trackerErr.message);
  }

  try {
    let results;
    
    if (typeof extractBanners === 'function') {
      const extractor = new (BannerExtractor || function(){ this.extractBanners = extractBanners; })();
      if (BannerExtractor && typeof extractor.extractBanners === 'function') {
        extractor.useExistingChrome = false;
        results = await extractor.extractBanners();
      } else {
        results = await extractBanners({ useExistingChrome: false });
      }
    } else if (BannerExtractor) {
      const extractor = new BannerExtractor({ useExistingChrome: false });
      results = await extractor.extractBanners();
    } else {
      throw new Error("Could not find extractBanners or BannerExtractor in ../dataSources/bannerExtractor");
    }

    // Check extracted banners for live/timed deal events and trigger notifications
    try {
      const allExtracted = Array.isArray(results)
        ? results
        : Object.values(results?.platforms || {}).flatMap(p => (Array.isArray(p?.banners) ? p.banners : []));
      if (allExtracted.length > 0) {
        const { applyPlatformTimedSlotRules } = require('../services/promoCardManager');
        const { triggerNotificationsForActivePromoCards } = require('../services/saleLiveNotificationService');
        const activeBanners = applyPlatformTimedSlotRules(allExtracted, { filterForDisplay: true });
        await triggerNotificationsForActivePromoCards(activeBanners);
      }
    } catch (notifErr) {
      console.warn('Banner deal notification check warning:', notifErr.message);
    }
    
    await githubActionLogger.completeAction(actionName, results || {});
    try {
      await executionTracker.endDbUpdateExecution('completed', results);
    } catch (trackerErr) {
      console.warn('Execution tracker end warning:', trackerErr.message);
    }

    console.log(`[${new Date().toISOString()}] Results summary:`, JSON.stringify(results, null, 2));
    console.log(`[${new Date().toISOString()}] Completed successfully.`);
    clearTimeout(timeoutId);
    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ERROR in banners-runner:`, error);
    await githubActionLogger.failAction(actionName, error);
    await notifyNotificationFailure({ channel: 'Banners Runner', context: actionName, error: error.message });
    try { await executionTracker.endDbUpdateExecution('failed', { error: error.message }); } catch(e){}
    clearTimeout(timeoutId);
    process.exit(1);
  }
}

// Handle termination signals for graceful shutdown
process.on('SIGTERM', () => {
  console.log('Received SIGTERM, exiting gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT, exiting gracefully...');
  process.exit(0);
});

main();
