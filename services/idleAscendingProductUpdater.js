'use strict';

/**
 * Idle Ascending Product Updater Service
 * 
 * Safely utilizes idle compute cycles on Local Daemon to systematically verify and
 * refresh older products in the database from oldest to newest (ascending order).
 * 
 * Inviolable Rules:
 * 1. Zero Blocking: Micro-batches of 3-5 products max (~10-15s execution time).
 * 2. Pre-Flight Yield: Always checks commandsQueue and scheduledTasks before starting.
 *    If any scheduled task is due or command is pending, it yields immediately.
 * 3. Persistent Cursor: Bookmarks currentIndex & lastProcessedKey in Firebase RTDB
 *    (/dbSyncState/ascendingSyncCursor) so it resumes seamlessly across daemon restarts.
 */

const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');
const { runBatch } = require('../dataSources/batchProductExtractor');

const logger = getModuleLogger('idle-ascending-updater');

const SHALLOW_KEYS_URL = 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/productdeals.json?shallow=true';
const CURSOR_PATH = 'dbSyncState/ascendingSyncCursor';

let cachedKeys = null;
let lastKeysFetchTime = 0;
let isCurrentlyRunning = false;
let lastMicroBatchEndTime = 0;

/**
 * Loads or caches the list of product keys from shallow query (cached for 1 hour)
 */
async function getProductKeys() {
  const now = Date.now();
  if (cachedKeys && cachedKeys.length > 0 && (now - lastKeysFetchTime < 60 * 60 * 1000)) {
    return cachedKeys;
  }

  try {
    const fetch = globalThis.fetch || require('node-fetch');
    const res = await fetch(SHALLOW_KEYS_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching shallow keys`);
    const keysObj = await res.json();
    if (keysObj && typeof keysObj === 'object') {
      cachedKeys = Object.keys(keysObj);
      lastKeysFetchTime = now;
      logger.info(`Loaded ${cachedKeys.length} product keys into idle scanner cache.`);
      return cachedKeys;
    }
  } catch (err) {
    logger.warn('Failed to fetch shallow product keys for idle updater:', err.message);
  }
  return cachedKeys || [];
}

/**
 * Reads persistent cursor from Firebase RTDB
 */
async function getCursor(db) {
  try {
    const snap = await db.ref(CURSOR_PATH).once('value');
    const data = snap.val() || {};
    return {
      currentIndex: Number(data.currentIndex) || 0,
      cycleCount: Number(data.cycleCount) || 1,
      totalProcessed: Number(data.totalProcessed) || 0
    };
  } catch (_) {
    return { currentIndex: 0, cycleCount: 1, totalProcessed: 0 };
  }
}

/**
 * Saves cursor progress to Firebase RTDB
 */
async function updateCursor(db, updates) {
  try {
    await db.ref(CURSOR_PATH).update({
      ...updates,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    logger.warn('Failed to update idle cursor in Firebase:', err.message);
  }
}

/**
 * Checks whether any high-priority command is pending in commandsQueue
 */
async function isCommandsQueuePending(db) {
  try {
    const snap = await db.ref('commandsQueue')
      .orderByChild('status')
      .equalTo('pending')
      .limitToFirst(1)
      .once('value');
    return Boolean(snap && snap.exists());
  } catch (_) {
    return false;
  }
}

/**
 * Runs one micro-batch (3 to 5 products) strictly when system is idle.
 * 
 * @param {Object} options
 * @param {Object} options.db - Firebase Realtime DB instance
 * @param {boolean} options.isDaemonBusy - Whether localDaemon is currently processing a command
 * @param {boolean} options.isScheduledTaskActive - Whether any scheduled task is executing
 * @returns {Promise<{ ran: boolean, reason?: string, processedCount?: number }>}
 */
async function runMicroBatchIfIdle(options = {}) {
  const { db, isDaemonBusy = false, isScheduledTaskActive = false } = options;

  if (!db) return { ran: false, reason: 'no_db' };
  if (isCurrentlyRunning) return { ran: false, reason: 'already_running' };
  if (isDaemonBusy || isScheduledTaskActive) return { ran: false, reason: 'daemon_busy' };

  // Enforce at least 20 seconds cooldown between micro-batches to keep resources calm
  const now = Date.now();
  if (now - lastMicroBatchEndTime < 20000) {
    return { ran: false, reason: 'cooldown' };
  }

  // Pre-flight check: Are any interactive commands pending in commandsQueue?
  const hasPendingCmd = await isCommandsQueuePending(db);
  if (hasPendingCmd) {
    return { ran: false, reason: 'pending_command_in_queue' };
  }

  isCurrentlyRunning = true;

  try {
    const keys = await getProductKeys();
    if (!keys || keys.length === 0) {
      isCurrentlyRunning = false;
      return { ran: false, reason: 'no_keys' };
    }

    const cursor = await getCursor(db);
    let { currentIndex, cycleCount, totalProcessed } = cursor;

    // If reached the end of keys, start over from the beginning (new cycle)
    if (currentIndex >= keys.length) {
      currentIndex = 0;
      cycleCount += 1;
      logger.info(`Idle sync completed full pass across ${keys.length} products! Starting cycle #${cycleCount}.`);
    }

    const BATCH_SIZE = 4; // Tiny, lightweight micro-batch
    const candidateKeys = keys.slice(currentIndex, currentIndex + BATCH_SIZE);
    if (candidateKeys.length === 0) {
      isCurrentlyRunning = false;
      return { ran: false, reason: 'no_candidates' };
    }

    // Inspect candidate products
    const staleUrls = [];
    const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours

    for (const key of candidateKeys) {
      try {
        const snap = await db.ref(`productdeals/${key}`).once('value');
        const product = snap.val();
        if (product) {
          const url = product.productUrl || product.url;
          if (url) {
            const updatedAtMs = product.updatedAt ? new Date(product.updatedAt).getTime() : 0;
            const isStale = isNaN(updatedAtMs) || (now - updatedAtMs > STALE_THRESHOLD_MS);
            if (isStale) {
              staleUrls.push(url);
            }
          }
        }
      } catch (_) {}
    }

    // Execute scraping if stale URLs were found
    let scrapedCount = 0;
    if (staleUrls.length > 0) {
      logger.info(`[IDLE WORKER] Refreshing ${staleUrls.length} ascending stale products (keys: ${candidateKeys.join(', ')})...`);
      await runBatch(staleUrls, 'website', 'ALL', 'productdeals');
      scrapedCount = staleUrls.length;
    }

    const nextIndex = currentIndex + candidateKeys.length;
    totalProcessed += candidateKeys.length;

    await updateCursor(db, {
      currentIndex: nextIndex,
      cycleCount,
      totalProcessed,
      totalKeys: keys.length,
      lastProcessedKey: candidateKeys[candidateKeys.length - 1],
      lastScrapedCount: scrapedCount,
      status: 'idle'
    });

    lastMicroBatchEndTime = Date.now();
    isCurrentlyRunning = false;
    return { ran: true, processedCount: candidateKeys.length, scrapedCount, nextIndex };
  } catch (err) {
    logger.warn('[IDLE WORKER] Error during micro-batch:', err.message);
    isCurrentlyRunning = false;
    lastMicroBatchEndTime = Date.now();
    return { ran: false, error: err.message };
  }
}

module.exports = {
  runMicroBatchIfIdle,
  getProductKeys
};
