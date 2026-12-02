#!/usr/bin/env node
'use strict';

require('dotenv').config();

const CATEGORY = process.env.CATEGORY;

if (!CATEGORY) {
  console.error('ERROR: CATEGORY environment variable is required.');
  process.exit(1);
}

require('./setup-firebase');
const { runBatch } = require('../dataSources/batchProductExtractor');
const { executionTracker } = require('../services/executionTracker');
const { githubActionLogger } = require('../services/githubActionLogger');
const { categorySeedManager } = require('../services/categorySeedManager');
const {
  checkShouldSkipRecentRun,
  isLocalDaemonOnline
} = require('../services/executionFreshnessGuard');

/**
 * Runner script to scrape products for a specific category across all platforms
 * using dynamic round-robin rotation across all subcategories and popular A-to-Z search terms.
 */
async function main() {
  const isDryRun = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';
  const targetQuery = process.env.TARGET_QUERY || null;
  const actionName = `category-${CATEGORY.toLowerCase()}`;
  
  console.log(`[${new Date().toISOString()}] Starting category-runner for action: ${actionName} (isDryRun: ${isDryRun}, targetQuery: "${targetQuery || 'none'}")`);

  // Skip GitHub Actions run cleanly if Local Daemon / Oracle already ran this category within the last hour
  if (!isDryRun && !targetQuery) {
    const skipCheck = await checkShouldSkipRecentRun({ actionName });
    if (skipCheck.shouldSkip) {
      console.log(`[${new Date().toISOString()}] ⏭️ SKIPPED: "${actionName}" already ran ${skipCheck.ageMinutes}m ago via [${skipCheck.runnerType}] (${skipCheck.hostname}) within the ${skipCheck.windowMinutes}m window (${skipCheck.reason}).`);
      process.exit(0);
    }
  }

  // Resolve dynamic rotating seeds (or target query override) using auto store-count calibrated batch sizing
  const seedData = await categorySeedManager.getSeedsForCategory(CATEGORY, targetQuery);
  const seeds = seedData.seeds;
  const selectedQueries = seedData.selectedQueries;

  if (!seeds || !Array.isArray(seeds) || seeds.length === 0) {
    console.error(`ERROR: No seed URLs resolved for category "${CATEGORY}".`);
    process.exit(1);
  }

  console.log(`[${new Date().toISOString()}] Processing ${seeds.length} seed URLs across ${selectedQueries.length} queries for category: ${CATEGORY}`);
  console.log(`[${new Date().toISOString()}] Selected Queries for this run: ${selectedQueries.join(', ')}`);

  if (isDryRun) {
    console.log('[DRY-RUN] Resolved URLs:');
    seeds.forEach((url, i) => console.log(`  ${i + 1}. ${url}`));
    console.log('[DRY-RUN] Completed without scraping.');
    process.exit(0);
  }

  // Priority Delegation (Day: Local -> Oracle -> GHA Fallback; Night: Oracle -> GHA Fallback)
  try {
    const { tryDelegateGhaTask } = require('../services/executionPriorityService');
    const delegation = await tryDelegateGhaTask({
      actionName,
      command: 'node actions/category-runner.js --direct',
      env: { CATEGORY, ...(targetQuery ? { TARGET_QUERY: targetQuery } : {}) },
      role: 'bulk',
      timeoutMinutes: parseInt(process.env.TIMEOUT_MINUTES, 10) || 60,
      claimOverdueMs: 45000
    });
    if (delegation.delegated) {
      console.log(`[${new Date().toISOString()}] ✅ Category runner completed via priority daemon [${delegation.target}] (cmd=${delegation.commandId}).`);
      process.exit(0);
    }
  } catch (delErr) {
    console.warn('Priority delegation skipped, continuing in GitHub Actions:', delErr.message);
  }

  let isDone = false;
  // Fast internal watchdog timer: default 10 minutes (first-page circular scrape completes in ~1-3 mins)
  const timeoutMinutes = parseInt(process.env.TIMEOUT_MINUTES, 10) || 10;
  const timeoutId = setTimeout(async () => {
    if (isDone) return;
    console.error(`[${new Date().toISOString()}] WATCHDOG TIMEOUT: category-runner reached ${timeoutMinutes} minutes. Gracefully finalizing.`);
    try {
      await githubActionLogger.failAction(actionName, new Error(`Runner reached ${timeoutMinutes}-minute watchdog ceiling`));
      await executionTracker.completeBulkExecution({ status: 'timeout', error: `Runner reached ${timeoutMinutes}-minute ceiling` });
    } catch (_) {}
    process.exit(0);
  }, timeoutMinutes * 60 * 1000);

  // Delegate protected stores (Flipkart & Ajio) to Oracle VM ONLY when Local Daemon is offline
  // (Prevents recalling Local Daemon redundantly when it already sweeps all categories locally)
  if (seedData.excludedStores && seedData.excludedStores.length > 0) {
    try {
      const localOnline = await isLocalDaemonOnline();
      if (localOnline && process.env.ALLOW_GHA_LOCAL_RECALL !== 'true') {
        console.log(`[${new Date().toISOString()}] ⏭️ Local Daemon is active; skipping commandsQueue delegation for ${CATEGORY} (${seedData.excludedStores.join(', ')}) to avoid recalling Local Daemon.`);
      } else {
        const admin = require('firebase-admin');
        if (admin.apps.length > 0) {
          const db = admin.database();
          const queueRef = db.ref('commandsQueue');
          const { selectPriorityTarget } = require('../services/executionPriorityService');
          const sel = await selectPriorityTarget({ timeoutMs: 1500, notifyIfDaytimeLocalDown: true });
          const chosenTarget = sel.target === 'oracle' ? 'oracle' : 'all';

          const newCmdRef = queueRef.push();
          const oraclePayload = {
            id: newCmdRef.key,
            name: `Protected Store Scrape: ${CATEGORY} (${seedData.excludedStores.join(', ')})`,
            command: `node scripts/runBatchProducts.js "website" "${CATEGORY}"`,
            target: chosenTarget,
            targetDaemon: chosenTarget,
            suppressLocalRecall: true,
            status: 'pending',
            role: 'bulk',
            source: 'github-actions-delegation',
            category: CATEGORY,
            selectedQueries,
            excludedStores: seedData.excludedStores,
            createdAt: new Date().toISOString(),
            notes: `GitHub Actions delegated Flipkart/Ajio -> Oracle/fallback target: ${chosenTarget} (${sel.reason}).`
          };
          await newCmdRef.set(oraclePayload);
          console.log(`[${new Date().toISOString()}] Delegated protected stores (${seedData.excludedStores.join(', ')}) to [${chosenTarget.toUpperCase()}] (commandsQueue ID: ${newCmdRef.key})`);
        }
      }
    } catch (delErr) {
      console.warn('Failed to enqueue protected store delegation to commandsQueue:', delErr.message);
    }
  }

  // Start tracking across logging systems with rich metadata
  await githubActionLogger.startAction(actionName, {
    category: CATEGORY,
    seedsCount: seeds.length,
    selectedQueries,
    effectiveStores: seedData.effectiveStores,
    excludedStores: seedData.excludedStores,
    isOverride: seedData.isOverride,
    nextPointer: seedData.nextPointer
  });

  try {
    await executionTracker.startBulkExecution('github-actions', 'productdeals', {
      origin: 'GitHub Actions',
      category: CATEGORY,
      selectedQueries
    });
  } catch (trackerErr) {
    console.warn('Execution tracker start warning:', trackerErr.message);
  }

  try {
    // Run batch with targetDb: 'productdeals' so it updates productdeals & productdeals_static
    console.log(`[${new Date().toISOString()}] Launching runBatch for ${seeds.length} URLs...`);
    const results = await runBatch(seeds, 'website', CATEGORY, 'productdeals');

    // Collect any errors, blocked URLs (e.g. Ajio WAF, Captcha), or failures to delegate to Oracle VM / localDaemon
    const failedItems = [];
    if (results && Array.isArray(results.errors)) {
      for (const err of results.errors) {
        failedItems.push({ url: err.url, reason: err.error || 'Scrape error' });
      }
    }
    if (results && Array.isArray(results.noProductUrls)) {
      for (const emptyUrl of results.noProductUrls) {
        if (!failedItems.some(f => f.url === emptyUrl)) {
          failedItems.push({ url: emptyUrl, reason: 'Zero products extracted / Anti-bot challenge' });
        }
      }
    }

    // Complete tracking and auto-enqueue missed items to commandsQueue for Oracle Cloud / localDaemon
    await githubActionLogger.completeAction(actionName, {
      category: CATEGORY,
      selectedQueries,
      ...results
    }, failedItems);

    try {
      await executionTracker.completeBulkExecution({ category: CATEGORY, ...results });
    } catch (trackerErr) {
      console.warn('Execution tracker complete warning:', trackerErr.message);
    }

    console.log(`[${new Date().toISOString()}] Results summary:`, JSON.stringify(results, null, 2));
    console.log(`[${new Date().toISOString()}] Category runner finished successfully.`);
    isDone = true;
    clearTimeout(timeoutId);
    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ERROR in category-runner:`, error);
    await githubActionLogger.failAction(actionName, error);
    try { 
      await executionTracker.completeBulkExecution({ status: 'failed', error: error.message }); 
    } catch (_) {}
    isDone = true;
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
