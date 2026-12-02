#!/usr/bin/env node
'use strict';

/**
 * Runner: GitHub Actions / CLI Platform & Deal Notifier
 * Supports:
 * - `--check-platforms`: actively probes Amazon, Flipkart, Myntra & Ajio for ongoing live deals
 * - `--slot=all` (default): sweeps all active today slots (12pm, 3pm, 5pm, 6pm, 8pm, 9pm, other deals)
 * - `--slot=<name>`: targets a specific slot or custom deal name
 * - Automatically alerts @notifyavi on fatal runner/notification failure
 */

require('dotenv').config();
require('./setup-firebase');

const {
  checkAndNotifySlotDeals,
  checkAndNotifyAllTodayDeals
} = require('../services/slotDealsNotificationService');
const { notifyNotificationFailure } = require('../services/notificationFailureAlertService');
const {
  checkShouldSkipRecentRun,
  markExecutionFresh
} = require('../services/executionFreshnessGuard');
const {
  getISTDateString,
  getISTHour,
  normalizeSlotName,
  getCurrentOrClosestSlot,
  getSlotDisplayMeta
} = require('../utils/dealSlotUtils');

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    slot: process.env.DEAL_SLOT || 'all',
    force: process.env.FORCE_NOTIFY === 'true',
    checkPlatforms: process.env.CHECK_PLATFORMS === 'true',
    date: null
  };

  for (const arg of args) {
    if (arg.startsWith('--slot=')) {
      options.slot = arg.split('=')[1];
    } else if (arg.startsWith('--force=')) {
      options.force = arg.split('=')[1] === 'true';
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--check-platforms' || arg === '--check-platforms=true') {
      options.checkPlatforms = true;
    } else if (arg.startsWith('--date=')) {
      options.date = arg.split('=')[1];
    }
  }

  return options;
}

async function recordScheduledTaskCompletion() {
  try {
    const admin = require('firebase-admin');
    if (admin.apps.length > 0) {
      const runnerType = process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : (process.env.DAEMON_TYPE || 'local');
      const now = Date.now();
      await admin.database().ref('scheduledTasks/slot_deals_notifier').update({
        status: 'idle',
        lastRunAt: now,
        lastRunBy: runnerType,
        lastSuccess: true,
        nextRunAt: now + (15 * 60 * 1000)
      });
    }
    await markExecutionFresh({ actionName: 'slot-deals-notifier', success: true });
  } catch (_) {}
}

async function main() {
  const options = parseArgs();
  const todayIST = options.date || getISTDateString();
  const requestedSlot = (options.slot || 'all').trim();

  if (requestedSlot.toLowerCase() === 'all' && !options.force) {
    const skipCheck = await checkShouldSkipRecentRun({ actionName: 'slot-deals-notifier' });
    if (skipCheck.shouldSkip) {
      console.log(`[${new Date().toISOString()}] ⏭️ SKIPPED: "slot-deals-notifier" already ran ${skipCheck.ageMinutes}m ago via [${skipCheck.runnerType}] (${skipCheck.hostname}) within the ${skipCheck.windowMinutes}m window (${skipCheck.reason}).`);
      process.exit(0);
    }
  }

  try {
    const { tryDelegateGhaTask } = require('../services/executionPriorityService');
    const delegation = await tryDelegateGhaTask({
      actionName: 'slot-deals-notifier',
      command: 'node actions/slot-deals-runner.js --direct',
      env: {
        DEAL_SLOT: requestedSlot,
        CHECK_PLATFORMS: String(Boolean(options.checkPlatforms)),
        FORCE_NOTIFY: String(Boolean(options.force))
      },
      role: 'bot',
      timeoutMinutes: 12,
      claimOverdueMs: 30000,
      allowLocalRecall: false
    });
    if (delegation.delegated) {
      console.log(`[${new Date().toISOString()}] ✅ Slot deals notifier completed via priority daemon [${delegation.target}].`);
      process.exit(0);
    }
  } catch (delErr) {
    console.warn('Slot deals priority delegation skipped, running directly:', delErr.message);
  }

  // Hard timeout guard (12 minutes)
  const timeoutId = setTimeout(async () => {
    const msg = 'slot-deals-runner exceeded 12-minute runtime guard';
    console.error(`[${new Date().toISOString()}] ❌ TIMEOUT: ${msg}`);
    await notifyNotificationFailure({ channel: 'Slot Deals Runner', context: requestedSlot, error: msg });
    process.exit(1);
  }, 12 * 60 * 1000);

  try {
    let probeSummary = null;
    if (options.checkPlatforms) {
      console.log(`[${new Date().toISOString()}] 🔍 Probing platforms (Amazon, Flipkart, Myntra, Ajio) for live deals...`);
      const { probePlatformsAndNotify } = require('../services/platformDealsProbeService');
      probeSummary = await probePlatformsAndNotify({ force: options.force });
      console.log(`[${new Date().toISOString()}] 📦 Platform Probe Summary:`, JSON.stringify(probeSummary));
    }

    if (requestedSlot.toLowerCase() === 'all') {
      console.log(`[${new Date().toISOString()}] ⚡ Running All-Deals Notifier Sweep (date=${todayIST}, hour=${getISTHour()} IST, force=${options.force})`);
      const sweepResult = await checkAndNotifyAllTodayDeals({
        date: todayIST,
        force: options.force,
        // Avoid repeating promo card checks if platform probe just ran them
        includePromoCards: !options.checkPlatforms
      });

      console.log(`[${new Date().toISOString()}] 📊 SWEEP RESULT:`, JSON.stringify({ probeSummary, sweepResult }, null, 2));
      clearTimeout(timeoutId);
      await recordScheduledTaskCompletion();
      process.exit(0);
    }

    const activeSlot = requestedSlot.toLowerCase() === 'auto'
      ? getCurrentOrClosestSlot()
      : (normalizeSlotName(requestedSlot, { allowOther: true }) || getCurrentOrClosestSlot());
    const slotInfo = getSlotDisplayMeta(activeSlot);

    console.log(`[${new Date().toISOString()}] ⚡ Running Slot Deals Notifier: slot=${activeSlot} ("${slotInfo.label}"), date=${todayIST}`);

    const result = await checkAndNotifySlotDeals({
      slot: activeSlot,
      date: todayIST,
      force: options.force
    });

    console.log(`[${new Date().toISOString()}] 📊 RUNNER RESULT:`, JSON.stringify(result, null, 2));

    clearTimeout(timeoutId);
    await recordScheduledTaskCompletion();
    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ❌ ERROR in slot-deals-runner:`, error);
    await notifyNotificationFailure({
      channel: 'Slot Deals Runner',
      context: `slot=${requestedSlot}, date=${todayIST}`,
      error: error.message
    });
    clearTimeout(timeoutId);
    process.exit(1);
  }
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

main();
