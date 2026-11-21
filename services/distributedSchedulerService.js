'use strict';

/**
 * Distributed Scheduled Task Service for DealsOptimised
 *
 * Implements a prioritized, multi-tier failover scheduler stored in Firebase Realtime Database (/scheduledTasks).
 *
 * Priority Chain per task:
 * 1. LOCAL (Delay: 0m) -> Laptop / Admin PC is primary worker when active.
 * 2. GITHUB ACTIONS (Delay: 3m-5m) -> Cloud workflows act as secondary runner.
 * 3. ORACLE CLOUD VM (Delay: 6m-10m) -> 24/7 Linux Cloud VM acts as failover runner if Local/GHA are delayed or offline.
 * 4. RENDER -> Excluded from heavy runs (512MB RAM, 30s hard timeout; API Gateway only).
 */

const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('distributed-scheduler');

// Default task definitions and intervals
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
      'github-actions': { delayMs: 3 * 60 * 1000 },
      oracle: { delayMs: 6 * 60 * 1000 }
    }
  },
  amazon_promo_cards: {
    id: 'amazon_promo_cards',
    name: 'Amazon Promo Cards Extraction',
    command: 'node actions/amazon-promo-cards-runner.js',
    intervalMinutes: 60,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 3 * 60 * 1000 },
      oracle: { delayMs: 6 * 60 * 1000 }
    }
  },
  favorites_service: {
    id: 'favorites_service',
    name: 'Favorites Service',
    command: 'node scripts/runFavoritesService.js',
    intervalMinutes: 60,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 3 * 60 * 1000 },
      oracle: { delayMs: 6 * 60 * 1000 }
    }
  },
  stale_db_updates: {
    id: 'stale_db_updates',
    name: 'Stale DB Updates',
    command: 'node scripts/updateStaleProducts.js',
    intervalMinutes: 120,
    requiresWhatsApp: false,
    timeoutMs: 20 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 3 * 60 * 1000 },
      oracle: { delayMs: 6 * 60 * 1000 }
    }
  },
  bulk_updates: {
    id: 'bulk_updates',
    name: 'Bulk Updates',
    command: 'node scripts/runBatchProducts.js website',
    intervalMinutes: 180,
    requiresWhatsApp: false,
    timeoutMs: 30 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 5 * 60 * 1000 },
      oracle: { delayMs: 10 * 60 * 1000 }
    }
  },
  banners_extraction: {
    id: 'banners_extraction',
    name: 'Banners Extraction',
    command: 'node scripts/automateBannerExtraction.js',
    intervalMinutes: 240,
    requiresWhatsApp: false,
    timeoutMs: 25 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 5 * 60 * 1000 },
      oracle: { delayMs: 10 * 60 * 1000 }
    }
  },
  telegram_bot: {
    id: 'telegram_bot',
    name: 'Telegram Bot Processing',
    command: 'node run_telegram_bot.js',
    intervalMinutes: 180,
    requiresWhatsApp: false,
    timeoutMs: 15 * 60 * 1000,
    priorityChain: {
      local: { delayMs: 0 },
      'github-actions': { delayMs: 5 * 60 * 1000 },
      oracle: { delayMs: 10 * 60 * 1000 }
    }
  }
};

/**
 * Dispatches Telegram alert to @notifyavi for failover events
 */
async function sendFailoverAlert(text) {
  try {
    const token = process.env.TELEGRAM_ALERT_BOT_TOKEN || process.env.BOT_TOKEN;
    const chatId = process.env.TELEGRAM_ALERT_CHAT_ID || '@notifyavi';
    if (!token) return;
    const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
    const fetch = globalThis.fetch || require('node-fetch');
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' })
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
        updates[`${taskId}/intervalMinutes`] = cur.intervalMinutes || def.intervalMinutes;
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

      // 2. Evaluate Worker Priority Delay
      const priorityChain = task.priorityChain || {};
      const workerConfig = priorityChain[daemonType] || {};
      const delayMs = typeof workerConfig.delayMs === 'number'
        ? workerConfig.delayMs
        : (daemonType === 'local' ? 0 : (daemonType === 'oracle' ? 6 * 60 * 1000 : 3 * 60 * 1000));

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

        // If Oracle VM claimed as failover, dispatch alert
        if (daemonType === 'oracle') {
          const failoverMsg = `⚡ *[DealsOptimised Failover]* Oracle Cloud VM picked up overdue task: *${task.name}*\n• Scheduled: \`${taskId}\`\n• Delay: *${claimLatencySec}s* (Local daemon was offline or delayed)\n• Runner: \`${instanceId}\``;
          sendFailoverAlert(failoverMsg);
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

    // Also update legacy cron lock for backward compatibility
    const legacyKey = taskId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    await db.ref(`cron_locks/${legacyKey}`).set({
      lockedBy: instanceId,
      lockedHost: os.hostname(),
      lockedAt: new Date().toISOString(),
      lockedUntil: nextRunAt
    }).catch(() => {});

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

    const child = exec(command, { cwd: projectRoot, maxBuffer: 1024 * 1024 * 50 }, async (error, stdout, stderr) => {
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

module.exports = {
  DEFAULT_SCHEDULED_TASKS,
  initializeScheduledTasks,
  checkAndClaimScheduledTask,
  completeScheduledTask,
  executeTask
};
