'use strict';

/**
 * Distributed Scheduled Task Service for DealsOptimised
 *
 * Implements a prioritized, multi-tier failover scheduler stored in Firebase Realtime Database (/scheduledTasks).
 *
 * Strict Priority Hierarchy:
 * 1. LOCAL DAEMON (Delay: 0m) -> Laptop / Admin PC is primary worker when active.
 * 2. ORACLE CLOUD VM (Delay: 1.5m / 90s) -> 24/7 Linux Cloud VM (140.245.249.227) is secondary worker with full Chrome/Selenium automation.
 * 3. RENDER CLOUD (Delay: 5m) -> Cloud API Gateway fallback.
 * 4. GITHUB ACTIONS (Delay: 6m) -> Cloud workflows fallback.
 */

const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { markExecutionFresh } = require('./executionFreshnessGuard');

const logger = getModuleLogger('distributed-scheduler');

// Default task definitions and intervals with strict priority tiering (Local -> Oracle -> Render)
const DEFAULT_SCHEDULED_TASKS = {
  slot_deals_notifier: {
    id: 'slot_deals_notifier',
    name: 'Slot & Deal Web Notifier',
    command: 'node actions/slot-deals-runner.js --slot=all --check-platforms',
    intervalMinutes: 15,
    requiresWhatsApp: false,
    timeoutMs: 12 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  },
  amazon_promo_cards: {
    id: 'amazon_promo_cards',
    name: 'Amazon Promo Cards Extraction',
    command: 'node actions/amazon-promo-cards-runner.js',
    intervalMinutes: 45,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  },
  favorites_service: {
    id: 'favorites_service',
    name: 'Favorites Service',
    command: 'node scripts/runFavoritesService.js',
    intervalMinutes: 30,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  },
  stale_db_updates: {
    id: 'stale_db_updates',
    name: 'Stale DB Updates',
    command: 'node scripts/updateStaleProducts.js',
    intervalMinutes: 45,
    requiresWhatsApp: false,
    timeoutMs: 20 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  },
  bulk_updates: {
    id: 'bulk_updates',
    name: 'Bulk Updates',
    command: 'node scripts/runBatchProducts.js website',
    intervalMinutes: 45,
    requiresWhatsApp: false,
    timeoutMs: 30 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 120 * 1000 },
      render: { delayMs: 10 * 60 * 1000 },
      'github-actions': { delayMs: 10 * 60 * 1000 }
    }
  },
  banners_extraction: {
    id: 'banners_extraction',
    name: 'Banners Extraction',
    command: 'node scripts/automateBannerExtraction.js',
    intervalMinutes: 60,
    requiresWhatsApp: false,
    timeoutMs: 25 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 8 * 60 * 1000 },
      'github-actions': { delayMs: 8 * 60 * 1000 }
    }
  },
  coupons_extraction: {
    id: 'coupons_extraction',
    name: 'Coupons Extraction',
    command: 'node actions/coupons-runner.js --direct',
    intervalMinutes: 120,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  },
  telegram_bot: {
    id: 'telegram_bot',
    name: 'Telegram Bot Processing',
    command: 'node run_telegram_bot.js',
    intervalMinutes: 30,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      oracle: { delayMs: 90 * 1000 },
      render: { delayMs: 5 * 60 * 1000 },
      'github-actions': { delayMs: 6 * 60 * 1000 }
    }
  }
};

/**
 * Dispatches Telegram alert to @notifyavi for failover events
 */
async function sendFailoverAlert(text, cooldownKey = 'scheduler_failover') {
  try {
    const { sendRateLimitedAdminAlert } = require('./executionPriorityService');
    await sendRateLimitedAdminAlert({
      cooldownKey,
      message: text
    });
  } catch (err) {
    logger.warn('Failed to dispatch failover Telegram alert:', err.message);
  }
}

/**
 * Initializes and syncs the /scheduledTasks node in Firebase RTDB
 */
async function initializeScheduledTasks(db) {
  if (!db) return;
  const tasksRef = db.ref('scheduledTasks');
  try {
    const snap = await tasksRef.once('value');
    const existing = snap.val() || {};
    const now = Date.now();
    const updates = {};

    for (const [taskId, def] of Object.entries(DEFAULT_SCHEDULED_TASKS)) {
      if (!existing[taskId]) {
        // Initialize new task
        updates[taskId] = {
          ...def,
          status: 'idle',
          enabled: true,
          nextRunAt: now + (def.intervalMinutes * 60 * 1000),
          lastRunAt: 0,
          lastRunBy: 'initialization',
          createdAt: new Date().toISOString()
        };
      } else {
        // Preserve execution state but ensure command & priority chain are updated
        const cur = existing[taskId];
        updates[`${taskId}/command`] = def.command;
        updates[`${taskId}/name`] = def.name;
        updates[`${taskId}/intervalMinutes`] = def.intervalMinutes;
        updates[`${taskId}/priorityChain`] = def.priorityChain;
        updates[`${taskId}/timeoutMs`] = def.timeoutMs;
        if (!cur.nextRunAt) {
          updates[`${taskId}/nextRunAt`] = now + (def.intervalMinutes * 60 * 1000);
        }
        if (!cur.status) {
          updates[`${taskId}/status`] = 'idle';
        }
      }
    }

    if (existing['slot___deal_web_notifier']) {
      updates['slot___deal_web_notifier'] = null;
    }

    if (Object.keys(updates).length > 0) {
      await tasksRef.update(updates);
      logger.info(`📋 Synced ${Object.keys(DEFAULT_SCHEDULED_TASKS).length} scheduled tasks in Firebase RTDB (/scheduledTasks).`);
    }
  } catch (err) {
    logger.error('Failed to initialize scheduledTasks in Firebase:', err.message);
  }
}

/**
 * Inspects /scheduledTasks and atomically claims any task eligible for the current worker
 *
 * @param {Object} options
 * @param {Object} options.db - Firebase Admin RTDB instance
 * @param {string} options.daemonType - 'local' | 'oracle' | 'github-actions'
 * @param {string} options.instanceId - Daemon instance identifier
 * @param {Object} options.capabilities - { hasWhatsApp: boolean, chrome9222: boolean }
 * @returns {Promise<Object|null>} Claimed task definition if acquired, else null
 */
async function checkAndClaimScheduledTask({ db, daemonType, instanceId, capabilities = {} }) {
  if (!db) return null;
  const tasksRef = db.ref('scheduledTasks');

  try {
    const snap = await tasksRef.once('value');
    const tasks = snap.val() || {};
    const now = Date.now();

    for (const [taskId, task] of Object.entries(tasks)) {
      if (!task || task.enabled === false) continue;

      // WhatsApp capability check
      if (task.requiresWhatsApp && !capabilities.hasWhatsApp) {
        continue;
      }

      // 1. Recover stale tasks (crashed while running)
      const timeoutMs = task.timeoutMs || (15 * 60 * 1000);
      if (task.status === 'running' && task.claimedAt && (now - task.claimedAt > timeoutMs)) {
        logger.warn(`⚠️ [STALE TASK RECOVERY] Task "${task.name || taskId}" hung for >${Math.round(timeoutMs / 60000)} mins. Resetting to idle.`);
        await tasksRef.child(taskId).update({
          status: 'idle',
          lastError: 'Execution timed out by watchdog',
          recoveredAt: new Date().toISOString()
        });
        task.status = 'idle';
      }

      if (task.status === 'running') continue;

      // 2. Evaluate Worker Priority Delay respecting Daytime vs Nighttime IST
      const { getISTScheduleContext } = require('./executionPriorityService');
      const schedule = getISTScheduleContext();
      const priorityChain = task.priorityChain || {};
      const workerConfig = priorityChain[daemonType] || {};
      let delayMs = typeof workerConfig.delayMs === 'number'
        ? workerConfig.delayMs
        : (daemonType === 'local' ? 0 : (daemonType === 'oracle' ? 90 * 1000 : (daemonType === 'render' ? 5 * 60 * 1000 : 6 * 60 * 1000)));
      // At nighttime IST (22:00 - 08:00), Oracle is Priority 1 (0ms delay instead of waiting 90s for offline local)
      if (!schedule.isDaytimeIST && daemonType === 'oracle') {
        delayMs = 0;
      }

      const nextRunAt = task.nextRunAt || 0;
      const eligibleAt = nextRunAt + delayMs;

      // Not yet eligible for this worker tier
      if (now < eligibleAt) {
        continue;
      }

      // 3. Attempt Atomic Claim via Firebase Transaction
      const taskItemRef = tasksRef.child(taskId);
      let claimed = false;

      const txnRes = await taskItemRef.transaction((current) => {
        if (current === null) {
          return current; // Allow Firebase server roundtrip
        }
        if (current.status === 'running' || current.enabled === false) {
          return undefined; // Already claimed by peer worker
        }
        current.status = 'running';
        current.claimedBy = instanceId;
        current.claimedType = daemonType;
        current.claimedHost = os.hostname();
        current.claimedAt = now;
        current.claimLatencyMs = now - nextRunAt;
        return current;
      });

      claimed = txnRes.committed;
      if (claimed) {
        const claimLatencySec = Math.round((now - nextRunAt) / 1000);
        logger.info(`🎯 [TASK CLAIMED] "${task.name}" claimed by [${daemonType.toUpperCase()}] (${instanceId}) — Latency: ${claimLatencySec}s`);

        // During Daytime IST, if Oracle picks up a task overdue because Local missed it -> notify max 1x/hour via RTDB lock.
        // At Nighttime IST, Oracle is the primary server -> zero @notifyavi alert for local being off.
        if (daemonType === 'oracle' && schedule.isDaytimeIST && claimLatencySec >= 85) {
          const failoverMsg = `⚠️ *[DealsOptimised Daytime Failover]* Task "${task.name}" taken over by *Oracle VM* (Local missed/overdue by ${claimLatencySec}s)\n• *IST Time:* ${schedule.timeStringIST}\n• *Task:* \`${taskId}\`\n_(Max 1 alert/hour)_`;
          sendFailoverAlert(failoverMsg, 'daytime_local_daemon_issue');
        } else if (daemonType === 'oracle' && claimLatencySec > 600) {
          const failoverMsg = `⚡ *[DealsOptimised Alert]* Task delayed (>10m) before Oracle pickup: *${task.name}* (${claimLatencySec}s)`;
          sendFailoverAlert(failoverMsg, `scheduler_delay_${taskId}`);
        }

        return {
          id: taskId,
          ...task,
          claimedAt: now
        };
      }
    }
  } catch (err) {
    logger.warn('Failed while evaluating scheduled tasks in Firebase:', err.message);
  }

  return null;
}

/**
 * Finalizes task execution state and advances nextRunAt
 */
async function completeScheduledTask({ db, taskId, instanceId, daemonType, success = true, durationMs = 0, error = null }) {
  if (!db || !taskId) return;
  const taskRef = db.ref(`scheduledTasks/${taskId}`);
  const now = Date.now();

  try {
    const snap = await taskRef.once('value');
    const task = snap.val() || {};
    const intervalMinutes = task.intervalMinutes || DEFAULT_SCHEDULED_TASKS[taskId]?.intervalMinutes || 60;
    const nextRunAt = now + (intervalMinutes * 60 * 1000);

    await taskRef.update({
      status: 'idle',
      lastRunAt: now,
      lastRunBy: instanceId,
      lastRunType: daemonType,
      lastDurationMs: durationMs,
      lastSuccess: success,
      lastError: error ? String(error).slice(0, 500) : null,
      nextRunAt,
      completedAt: new Date().toISOString()
    });

    // Record execution entry in scheduledTaskHistory
    try {
      const historyRef = db.ref('scheduledTaskHistory');
      const newEntryRef = historyRef.push();
      await newEntryRef.set({
        id: newEntryRef.key,
        taskId,
        name: task.name || taskId,
        command: task.command || '',
        executedBy: instanceId,
        daemonType,
        hostname: os.hostname(),
        durationMs,
        success,
        error: error ? String(error).slice(0, 500) : null,
        timestamp: now,
        completedAt: new Date(now).toISOString()
      });

      // Keep only latest 100 history items
      const totalCountSnap = await historyRef.once('value');
      const allHistory = totalCountSnap.val() || {};
      const keys = Object.keys(allHistory);
      if (keys.length > 100) {
        const toDelete = keys.slice(0, keys.length - 100);
        const delUpdates = {};
        for (const k of toDelete) delUpdates[k] = null;
        await historyRef.update(delUpdates);
      }
    } catch (hErr) {
      logger.warn('Failed to record scheduledTaskHistory entry:', hErr.message);
    }

    // Also update legacy cron lock & 1-hour freshness guard for GitHub Actions deduplication
    const legacyKey = taskId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    await db.ref(`cron_locks/${legacyKey}`).set({
      lockedBy: instanceId,
      lockedHost: os.hostname(),
      lockedAt: new Date().toISOString(),
      lockedUntil: nextRunAt
    }).catch(() => {});

    await markExecutionFresh({
      db,
      keys: [taskId, legacyKey],
      runnerType: daemonType,
      success,
      meta: { durationMs, instanceId }
    });

    logger.info(`✅ [TASK COMPLETED] "${task.name || taskId}" finished on [${daemonType.toUpperCase()}] (${durationMs}ms). Next run scheduled at: ${new Date(nextRunAt).toISOString()}`);
  } catch (err) {
    logger.error(`Failed to update completed status for task "${taskId}":`, err.message);
  }
}

/**
 * Executes a claimed scheduled task with timeout watchdog
 */
function executeTask(task, options = {}) {
  const { db, instanceId, daemonType, projectRoot = path.join(__dirname, '../') } = options;

  return new Promise((resolve) => {
    const startTime = Date.now();
    const command = task.command;
    const timeoutMs = task.timeoutMs || (15 * 60 * 1000);
    let isDone = false;
    let child = null;

    logger.info(`🚀 [EXECUTING TASK] "${task.name}" via [${daemonType.toUpperCase()}]: ${command}`);

    const watchdog = setTimeout(async () => {
      if (isDone) return;
      isDone = true;
      logger.error(`🚨 [TASK TIMEOUT] "${task.name}" exceeded ${Math.round(timeoutMs / 60000)} mins. Terminating...`);
      if (child && child.pid) {
        try {
          if (process.platform === 'win32') {
            exec(`taskkill /F /T /PID ${child.pid} >nul 2>&1`);
          } else {
            exec(`pkill -P ${child.pid} >/dev/null 2>&1; kill -9 ${child.pid} >/dev/null 2>&1 || true`);
          }
          child.kill('SIGKILL');
        } catch (_) {}
      }
      await completeScheduledTask({
        db,
        taskId: task.id,
        instanceId,
        daemonType,
        success: false,
        durationMs: Date.now() - startTime,
        error: `Watchdog timeout after ${Math.round(timeoutMs / 60000)} mins`
      });
      resolve({ success: false, timeout: true });
    }, timeoutMs);

    child = exec(command, { cwd: projectRoot, maxBuffer: 1024 * 1024 * 50 }, async (error, stdout, stderr) => {
      if (isDone) return;
      isDone = true;
      clearTimeout(watchdog);
      const durationMs = Date.now() - startTime;

      if (error) {
        logger.error(`❌ [TASK FAILED] "${task.name}" on [${daemonType.toUpperCase()}]: ${error.message}`);
        await completeScheduledTask({
          db,
          taskId: task.id,
          instanceId,
          daemonType,
          success: false,
          durationMs,
          error: error.message
        });
        return resolve({ success: false, error: error.message, durationMs });
      }

      await completeScheduledTask({
        db,
        taskId: task.id,
        instanceId,
        daemonType,
        success: true,
        durationMs
      });
      resolve({ success: true, durationMs });
    });
  });
}

/**
 * Computes full status of distributed schedulers: upcoming, current, past executions and active workers
 *
 * @param {Object} db - Firebase Admin RTDB instance
 */
async function getScheduledTasksOverview(db) {
  if (!db) return { tasks: [], upcoming: [], current: [], past: [], workers: {} };

  try {
    const now = Date.now();
    const [tasksSnap, historySnap, daemonsSnap, localHbSnap, oracleHbSnap] = await Promise.all([
      db.ref('scheduledTasks').once('value'),
      db.ref('scheduledTaskHistory').limitToLast(60).once('value'),
      db.ref('daemons').once('value'),
      db.ref('localHeartbeat').once('value'),
      db.ref('oracleHeartbeat').once('value')
    ]);

    const rawTasks = tasksSnap.val() || {};
    const rawHistory = historySnap.val() || {};
    const daemonsData = daemonsSnap.val() || {};
    const localHb = localHbSnap.val() || {};
    const oracleHb = oracleHbSnap.val() || {};

    // 1. Worker status
    const localPingAge = localHb.timestamp ? Math.round((now - new Date(localHb.timestamp).getTime()) / 1000) : null;
    const oraclePingAge = oracleHb.timestamp ? Math.round((now - new Date(oracleHb.timestamp).getTime()) / 1000) : null;

    const workers = {
      local: {
        type: 'local',
        name: 'Local Daemon (Lenovo-PC)',
        hostname: localHb.host || daemonsData.local?.hostname || 'Lenovo-PC',
        isAlive: localPingAge !== null && localPingAge < 60,
        lastPingAgoSec: localPingAge,
        lastPingTime: localHb.timestamp || daemonsData.local?.timestamp,
        pid: daemonsData.local?.pid,
        role: localHb.role || daemonsData.local?.role || 'all',
        tier: 'Tier 1 (Primary - 0m delay)'
      },
      oracle: {
        type: 'oracle',
        name: 'Oracle Cloud VM (24/7 Linux Worker)',
        hostname: oracleHb.host || daemonsData.oracle?.hostname || 'deals-backend-instance',
        isAlive: oraclePingAge !== null && oraclePingAge < 60,
        lastPingAgoSec: oraclePingAge,
        lastPingTime: oracleHb.timestamp || daemonsData.oracle?.timestamp,
        pid: daemonsData.oracle?.pid,
        role: oracleHb.role || daemonsData.oracle?.role || 'commands',
        tier: 'Tier 2 (Secondary - 1.5m delay)'
      },
      render: {
        type: 'render',
        name: 'Render Cloud API Gateway',
        hostname: 'lowerdeal-api (Render)',
        isAlive: true,
        tier: 'Tier 3 (Cloud Fallback - 5m delay)'
      },
      githubActions: {
        type: 'github-actions',
        name: 'GitHub Actions Workflows',
        hostname: 'GitHub Hosted Runner',
        isAlive: true,
        tier: 'Tier 4 (Cloud Backup - 6m delay)'
      }
    };

    // 2. Format tasks
    const tasks = [];
    const upcoming = [];
    const current = [];

    for (const [taskId, t] of Object.entries(rawTasks)) {
      if (!t || taskId === 'slot___deal_web_notifier') continue; // filter malformed test key

      const nextRunAt = t.nextRunAt || (now + ((t.intervalMinutes || 60) * 60 * 1000));
      const countdownSec = Math.round((nextRunAt - now) / 1000);
      const isOverdue = now > nextRunAt;
      const overdueSec = isOverdue ? Math.round((now - nextRunAt) / 1000) : 0;

      // Determine who is currently eligible to pick it up based on delays
      let currentEligibleWorker = 'local';
      let eligibleWorkerLabel = 'Local Daemon (Lenovo-PC)';
      const priorityChain = t.priorityChain || {};
      const oracleDelay = priorityChain.oracle?.delayMs || 90 * 1000;
      const renderDelay = priorityChain.render?.delayMs || 5 * 60 * 1000;
      const ghaDelay = priorityChain['github-actions']?.delayMs || 6 * 60 * 1000;

      if (now >= nextRunAt + ghaDelay) {
        currentEligibleWorker = 'github-actions';
        eligibleWorkerLabel = 'GitHub Actions / Cloud Fallback';
      } else if (now >= nextRunAt + renderDelay) {
        currentEligibleWorker = 'render';
        eligibleWorkerLabel = 'Render Cloud Fallback (> 5m)';
      } else if (now >= nextRunAt + oracleDelay) {
        currentEligibleWorker = 'oracle';
        eligibleWorkerLabel = 'Oracle Cloud VM (Secondary)';
      } else {
        currentEligibleWorker = 'local';
        eligibleWorkerLabel = 'Local Daemon (Primary)';
      }

      const taskObj = {
        id: taskId,
        name: t.name || taskId,
        command: t.command,
        intervalMinutes: t.intervalMinutes || 60,
        status: t.status || 'idle',
        enabled: t.enabled !== false,
        requiresWhatsApp: !!t.requiresWhatsApp,
        timeoutMs: t.timeoutMs || 15 * 60 * 1000,
        nextRunAt,
        countdownSec,
        isOverdue,
        overdueSec,
        currentEligibleWorker,
        eligibleWorkerLabel,
        primaryRunner: 'Local Daemon (0m delay)',
        secondaryRunner: 'Oracle Cloud VM (1.5m delay)',
        fallbackRunner: 'Render Cloud (5m delay)',
        lastRunAt: t.lastRunAt || 0,
        lastRunBy: t.lastRunBy || 'N/A',
        lastRunType: t.lastRunType || 'unknown',
        lastDurationMs: t.lastDurationMs || 0,
        lastSuccess: t.lastSuccess !== false,
        lastError: t.lastError || null,
        claimedBy: t.claimedBy || null,
        claimedType: t.claimedType || null,
        claimedHost: t.claimedHost || null,
        claimedAt: t.claimedAt || null,
        claimLatencyMs: t.claimLatencyMs || 0
      };

      tasks.push(taskObj);

      if (t.status === 'running') {
        current.push({
          ...taskObj,
          elapsedMs: t.claimedAt ? (now - t.claimedAt) : 0
        });
      } else if (t.enabled !== false) {
        upcoming.push(taskObj);
      }
    }

    // Sort upcoming by nextRunAt ascending
    upcoming.sort((a, b) => a.nextRunAt - b.nextRunAt);

    // 3. Past executions
    const past = Object.values(rawHistory)
      .map(h => ({
        id: h.id,
        taskId: h.taskId,
        name: h.name || h.taskId,
        command: h.command,
        executedBy: h.executedBy,
        daemonType: h.daemonType,
        hostname: h.hostname,
        durationMs: h.durationMs,
        success: h.success !== false,
        error: h.error,
        timestamp: h.timestamp,
        completedAt: h.completedAt
      }))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    // If past history is empty, synthesize from tasks' last runs
    if (past.length === 0) {
      for (const t of tasks) {
        if (t.lastRunAt && t.lastRunAt > 0) {
          past.push({
            id: `past_${t.id}_${t.lastRunAt}`,
            taskId: t.id,
            name: t.name,
            command: t.command,
            executedBy: t.lastRunBy,
            daemonType: t.lastRunType,
            hostname: 'Recorded Host',
            durationMs: t.lastDurationMs,
            success: t.lastSuccess,
            error: t.lastError,
            timestamp: t.lastRunAt,
            completedAt: new Date(t.lastRunAt).toISOString()
          });
        }
      }
      past.sort((a, b) => b.timestamp - a.timestamp);
    }

    return {
      tasks,
      upcoming,
      current,
      past,
      workers
    };
  } catch (err) {
    logger.error('Failed to get scheduled tasks overview:', err.message);
    throw err;
  }
}

module.exports = {
  DEFAULT_SCHEDULED_TASKS,
  initializeScheduledTasks,
  checkAndClaimScheduledTask,
  completeScheduledTask,
  executeTask,
  getScheduledTasksOverview
};
