'use strict';

/**
 * Execution Freshness Guard & Local-Daemon Recall Prevention
 *
 * Ensures that:
 * 1. When Local Daemon or Oracle VM completes a job (categories, banners, favorites,
 *    stale products, promo cards, slot deals), Firebase RTDB records completion under
 *    /executionFreshness/<key>.
 * 2. When GitHub Actions triggers on schedule, if that functionality already succeeded
 *    within the configured window (default: 60 minutes) or is actively running on Local/Oracle,
 *    the GitHub Action skips cleanly instead of performing redundant work.
 * 3. Fail-open guarantee: if no fresh run exists, the previous run failed, Firebase is
 *    unreachable, or FORCE_RUN=true is passed, the runner proceeds normally ("at least once").
 */

const os = require('os');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('execution-freshness');

const DEFAULT_FRESHNESS_WINDOW_MINUTES = Math.max(
  1,
  parseInt(process.env.ACTION_FRESHNESS_WINDOW_MINUTES, 10) || 60
);
const DEFAULT_FRESHNESS_WINDOW_MS = DEFAULT_FRESHNESS_WINDOW_MINUTES * 60 * 1000;
const RUNNING_LEASE_CEILING_MS = 20 * 60 * 1000; // Treat running leases older than 20m as stalled

// Canonical mapping between GHA action names, distributed scheduler tasks, and local cron keys
const ACTION_KEY_ALIASES = {
  'banners-fetch': ['banners-fetch', 'banners_extraction'],
  'banners_extraction': ['banners-fetch', 'banners_extraction'],
  'favorites-check': ['favorites-check', 'favorites_service'],
  'favorites_service': ['favorites-check', 'favorites_service'],
  'stale-products-update': ['stale-products-update', 'stale_db_updates'],
  'stale_db_updates': ['stale-products-update', 'stale_db_updates'],
  'amazon-promo-cards-fetch': ['amazon-promo-cards-fetch', 'amazon_promo_cards'],
  'amazon_promo_cards': ['amazon-promo-cards-fetch', 'amazon_promo_cards'],
  'slot-deals-notifier': ['slot-deals-notifier', 'slot_deals_notifier'],
  'slot_deals_notifier': ['slot-deals-notifier', 'slot_deals_notifier'],
  'coupons-fetch': ['coupons-fetch', 'coupons_extraction'],
  'coupons_extraction': ['coupons-fetch', 'coupons_extraction'],
  'category-beauty': ['category-beauty', 'category-beauty-personal-care'],
  'category-beauty-personal-care': ['category-beauty-personal-care', 'category-beauty']
};

function sanitizeKey(key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
}

function resolveCandidateKeys(actionName, extraKeys = []) {
  const keys = new Set();
  const base = String(actionName || '').trim().toLowerCase();
  if (base) {
    keys.add(base);
    (ACTION_KEY_ALIASES[base] || []).forEach((k) => keys.add(k));
  }
  for (const k of extraKeys) {
    if (k) {
      const clean = String(k).trim().toLowerCase();
      keys.add(clean);
      (ACTION_KEY_ALIASES[clean] || []).forEach((alias) => keys.add(alias));
    }
  }
  return Array.from(keys);
}

function getActiveDb(explicitDb = null) {
  if (explicitDb) return explicitDb;
  try {
    if (admin.apps.length > 0) {
      return admin.database();
    }
  } catch (_) {}
  return null;
}

function getCurrentRunnerType() {
  if (process.env.GITHUB_ACTIONS === 'true') return 'github-actions';
  if (process.env.DAEMON_TYPE) return String(process.env.DAEMON_TYPE).toLowerCase();
  if (process.env.RENDER) return 'render';
  if (process.platform === 'linux' && process.env.ORACLE_VM === 'true') return 'oracle';
  return 'local';
}

async function withDbTimeout(promise, timeoutMs = 4000, fallbackValue = null) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Checks whether the task already succeeded within maxAgeMs or is actively running elsewhere.
 */
async function checkShouldSkipRecentRun({
  db = null,
  actionName,
  extraKeys = [],
  maxAgeMs = DEFAULT_FRESHNESS_WINDOW_MS,
  force = false
} = {}) {
  if (force || process.env.FORCE_RUN === 'true') {
    return { shouldSkip: false, reason: 'forced' };
  }

  const activeDb = getActiveDb(db);
  if (!activeDb) {
    return { shouldSkip: false, reason: 'no_firebase_db' };
  }

  // Allow Firebase schedulerConfig override without redeploying
  let effectiveMaxAgeMs = maxAgeMs;
  try {
    const cfgSnap = await withDbTimeout(
      activeDb.ref('schedulerConfig/actionFreshnessMinutes').once('value'),
      2500
    );
    const cfgMins = cfgSnap ? parseInt(cfgSnap.val(), 10) : NaN;
    if (!isNaN(cfgMins) && cfgMins > 0) {
      effectiveMaxAgeMs = cfgMins * 60 * 1000;
    }
  } catch (_) {}

  const candidateKeys = resolveCandidateKeys(actionName, extraKeys);
  const now = Date.now();

  try {
    for (const rawKey of candidateKeys) {
      const safeKey = sanitizeKey(rawKey);
      if (!safeKey) continue;

      // 1. Check /executionFreshness/<key>
      const freshSnap = await withDbTimeout(
        activeDb.ref(`executionFreshness/${safeKey}`).once('value'),
        3000
      );
      const freshVal = freshSnap ? freshSnap.val() : null;
      if (freshVal && freshVal.lastSuccess !== false) {
        const lastRunAt = Number(freshVal.lastRunAt) || (freshVal.lastCompletedAt ? new Date(freshVal.lastCompletedAt).getTime() : 0);
        if (lastRunAt > 0 && now - lastRunAt < effectiveMaxAgeMs) {
          return {
            shouldSkip: true,
            reason: 'fresh_execution',
            matchedKey: safeKey,
            runnerType: freshVal.runnerType || 'local',
            hostname: freshVal.hostname || 'unknown',
            ageMinutes: Math.max(0, Math.round((now - lastRunAt) / 60000)),
            windowMinutes: Math.round(effectiveMaxAgeMs / 60000)
          };
        }
      }

      // 2. Cross-check /scheduledTasks/<key>
      const taskSnap = await withDbTimeout(
        activeDb.ref(`scheduledTasks/${safeKey}`).once('value'),
        3000
      );
      const taskVal = taskSnap ? taskSnap.val() : null;
      if (taskVal) {
        if (
          taskVal.status === 'running' &&
          taskVal.claimedAt &&
          now - Number(taskVal.claimedAt) < RUNNING_LEASE_CEILING_MS &&
          taskVal.claimedType !== 'github-actions'
        ) {
          return {
            shouldSkip: true,
            reason: 'actively_running_on_daemon',
            matchedKey: safeKey,
            runnerType: taskVal.claimedType || 'local',
            hostname: taskVal.claimedHost || 'unknown',
            ageMinutes: Math.max(0, Math.round((now - Number(taskVal.claimedAt)) / 60000)),
            windowMinutes: Math.round(effectiveMaxAgeMs / 60000)
          };
        }

        if (taskVal.lastSuccess !== false && Number(taskVal.lastRunAt) > 0 && now - Number(taskVal.lastRunAt) < effectiveMaxAgeMs) {
          return {
            shouldSkip: true,
            reason: 'fresh_scheduled_task',
            matchedKey: safeKey,
            runnerType: taskVal.lastRunType || taskVal.lastRunBy || 'daemon',
            hostname: taskVal.claimedHost || 'unknown',
            ageMinutes: Math.max(0, Math.round((now - Number(taskVal.lastRunAt)) / 60000)),
            windowMinutes: Math.round(effectiveMaxAgeMs / 60000)
          };
        }
      }
    }
  } catch (err) {
    logger.warn('Freshness check failed (failing open so job still executes):', { error: err.message });
  }

  return { shouldSkip: false, reason: 'stale_or_never_ran' };
}

/**
 * Records execution freshness in Firebase RTDB so GitHub Actions knows the task ran recently.
 */
async function markExecutionFresh({
  db = null,
  actionName = '',
  keys = [],
  runnerType = getCurrentRunnerType(),
  hostname = os.hostname(),
  success = true,
  meta = {}
} = {}) {
  const activeDb = getActiveDb(db);
  if (!activeDb) return;

  const allKeys = resolveCandidateKeys(actionName, keys);
  if (allKeys.length === 0) return;

  const now = Date.now();
  const isoNow = new Date(now).toISOString();

  try {
    const updates = {};
    for (const k of allKeys) {
      const safeKey = sanitizeKey(k);
      if (!safeKey) continue;
      if (success) {
        updates[safeKey] = {
          lastRunAt: now,
          lastCompletedAt: isoNow,
          lastSuccess: true,
          runnerType,
          hostname,
          ...meta
        };
      } else {
        updates[`${safeKey}/lastSuccess`] = false;
        updates[`${safeKey}/lastFailedAt`] = isoNow;
        updates[`${safeKey}/lastFailedRunner`] = runnerType;
      }
    }
    if (Object.keys(updates).length > 0) {
      await withDbTimeout(activeDb.ref('executionFreshness').update(updates), 4000);
    }
  } catch (err) {
    logger.warn('Failed to update executionFreshness in Firebase:', { error: err.message });
  }
}

/**
 * Returns true if Local Daemon sent a heartbeat within maxAgeMs (default: 2 minutes).
 */
async function isLocalDaemonOnline({ db = null, maxAgeMs = 120 * 1000 } = {}) {
  const activeDb = getActiveDb(db);
  if (!activeDb) return false;

  try {
    const [hbSnap, daemonSnap] = await Promise.all([
      withDbTimeout(activeDb.ref('localHeartbeat').once('value'), 2500),
      withDbTimeout(activeDb.ref('daemons/local').once('value'), 2500)
    ]);
    const now = Date.now();
    for (const snap of [hbSnap, daemonSnap]) {
      const val = snap ? snap.val() : null;
      if (val && val.status === 'active' && val.timestamp) {
        const ts = new Date(val.timestamp).getTime();
        if (!isNaN(ts) && now - ts <= maxAgeMs) {
          return true;
        }
      }
    }
  } catch (_) {}

  return false;
}

module.exports = {
  DEFAULT_FRESHNESS_WINDOW_MINUTES,
  DEFAULT_FRESHNESS_WINDOW_MS,
  resolveCandidateKeys,
  checkShouldSkipRecentRun,
  markExecutionFresh,
  isLocalDaemonOnline,
  getCurrentRunnerType
};
