'use strict';

/**
 * Execution Priority & Health Routing Service
 *
 * Centralizes:
 * 1. Time-of-day IST Schedule awareness:
 *    - Daytime IST (default 08:00 - 22:00 IST):
 *      Priority 1: Local Daemon -> Priority 2: Oracle Cloud VM -> Priority 3: Render / GHA Fallback
 *    - Nighttime IST (default 22:00 - 08:00 IST):
 *      Local Daemon is expected offline (zero @notifyavi offline alerts).
 *      Priority 1: Oracle Cloud VM -> Priority 2: Render / GHA Fallback (or Local if manually online)
 * 2. Global Firebase RTDB atomic cooldown lock (`alerts_cooldown/<key>`) so alerts to @notifyavi
 *    trigger at most ~once per hour across all servers (Render, Oracle, Local, GitHub Actions).
 * 3. Overdue task failover & GitHub Actions priority delegation helper.
 */

const admin = require('firebase-admin');
const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('execution-priority');

const DEFAULT_DAYTIME_START_HOUR = parseInt(process.env.DAYTIME_START_HOUR || '8', 10);
const DEFAULT_DAYTIME_END_HOUR = parseInt(process.env.DAYTIME_END_HOUR || '22', 10);
const DEFAULT_ALERT_COOLDOWN_MS = parseInt(process.env.NOTIFYAVI_COOLDOWN_MS || String(60 * 60 * 1000), 10); // 1 hour
const ORACLE_HEALTH_URL = process.env.ORACLE_HEALTH_URL || 'http://140.245.249.227:3001/health';

function getPrimaryDb() {
  try {
    const defaultApp = admin.apps.find(a => a.name === '[DEFAULT]');
    if (defaultApp) return defaultApp.database();
    if (admin.apps.length > 0) return admin.database();

    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const sa = typeof process.env.FIREBASE_SERVICE_ACCOUNT_JSON === 'object'
        ? process.env.FIREBASE_SERVICE_ACCOUNT_JSON
        : JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      const app = admin.initializeApp({
        credential: admin.credential.cert(sa),
        databaseURL: 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
      });
      return app.database();
    }
  } catch (_) {}
  return null;
}

/**
 * Returns IST hour (0-23), formatted date/time string, and whether it is Daytime IST.
 */
function getISTScheduleContext(date = new Date(), windowOverride = null) {
  let hourIST;
  let minuteIST = 0;
  let timeStringIST = '';
  let dateStringIST = '';

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false
    }).formatToParts(date);
    hourIST = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    if (hourIST === 24) hourIST = 0;
    minuteIST = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    timeStringIST = date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    dateStringIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
  } catch (_) {
    const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
    const istDate = new Date(istMs);
    hourIST = istDate.getUTCHours();
    minuteIST = istDate.getUTCMinutes();
    timeStringIST = istDate.toISOString();
    dateStringIST = istDate.toISOString().slice(0, 10);
  }

  const startHour = Number.isFinite(Number(windowOverride?.startHour))
    ? Number(windowOverride.startHour)
    : DEFAULT_DAYTIME_START_HOUR;
  const endHour = Number.isFinite(Number(windowOverride?.endHour))
    ? Number(windowOverride.endHour)
    : DEFAULT_DAYTIME_END_HOUR;

  const isDaytimeIST = hourIST >= startHour && hourIST < endHour;

  return {
    hourIST,
    minuteIST,
    timeStringIST,
    dateStringIST,
    daytimeStartHour: startHour,
    daytimeEndHour: endHour,
    isDaytimeIST,
    isNighttimeIST: !isDaytimeIST,
    expectedOrder: isDaytimeIST ? ['local', 'oracle', 'render'] : ['oracle', 'render']
  };
}

function withTimeout(promise, ms, fallback = null) {
  return Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve(fallback), ms))
  ]);
}

/**
 * Atomically checks and acquires a cooldown lock in Firebase RTDB (`alerts_cooldown/<key>`).
 * Prevents spam across multiple instances (Render, Oracle, Local API, GitHub Actions).
 * Uses an in-memory fallback map if Firebase is unavailable.
 */
const localCooldownFallback = new Map();

async function tryAcquireAlertCooldown(key, cooldownMs = DEFAULT_ALERT_COOLDOWN_MS, metadata = {}) {
  const safeKey = String(key || 'generic').replace(/[.#$/\[\]\s:]+/g, '_').slice(0, 100);
  const now = Date.now();
  const db = getPrimaryDb();

  if (db) {
    try {
      const ref = db.ref(`alerts_cooldown/${safeKey}`);
      let reason = 'cooldown_active';
      const txnResult = await withTimeout(
        ref.transaction((current) => {
          if (current && current.lastSentAt && (now - current.lastSentAt) < cooldownMs) {
            return undefined; // Abort: already alerted within cooldown window
          }
          reason = 'acquired';
          return {
            key: safeKey,
            lastSentAt: now,
            lastSentIso: new Date(now).toISOString(),
            nextEligibleIso: new Date(now + cooldownMs).toISOString(),
            cooldownMs,
            ...metadata
          };
        }),
        3000,
        null
      );

      if (txnResult && typeof txnResult.committed === 'boolean') {
        return { allowed: txnResult.committed, reason: txnResult.committed ? 'acquired' : 'cooldown_active' };
      }
    } catch (err) {
      logger.debug(`Firebase alert cooldown lock fallback for ${safeKey}:`, { error: err.message });
    }
  }

  // Fallback in-memory check if RTDB transaction timed out
  const prev = localCooldownFallback.get(safeKey) || 0;
  if (now - prev < cooldownMs) {
    return { allowed: false, reason: 'cooldown_active_memory' };
  }
  localCooldownFallback.set(safeKey, now);
  return { allowed: true, reason: 'acquired_memory' };
}

/**
 * Dispatches an hourly rate-limited Telegram alert directly to @notifyavi.
 */
async function sendRateLimitedAdminAlert({
  cooldownKey,
  cooldownMs = DEFAULT_ALERT_COOLDOWN_MS,
  message,
  bypassCooldown = false,
  metadata = {}
}) {
  if (!bypassCooldown) {
    const lock = await tryAcquireAlertCooldown(cooldownKey, cooldownMs, metadata);
    if (!lock.allowed) {
      logger.debug(`Suppressed duplicate @notifyavi alert (${cooldownKey}) - hourly cooldown active.`);
      return { sent: false, skipped: true, reason: lock.reason };
    }
  }

  const botToken =
    process.env.TELEGRAM_ALERT_BOT_TOKEN ||
    process.env.BOT_TOKEN ||
    process.env.TELEGRAM_BOT_KEY ||
    constants.TelegramBotKey;

  const chatId =
    process.env.NOTIFICATION_FAILURE_TELEGRAM_CHAT_ID ||
    process.env.TELEGRAM_ALERT_CHAT_ID ||
    '@notifyavi';

  if (!botToken) {
    logger.warn('Cannot dispatch @notifyavi alert: Telegram bot token missing.');
    return { sent: false, skipped: true, reason: 'missing_bot_token' };
  }

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'Markdown'
      }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json();
    if (data.ok) {
      logger.info(`📨 Sent rate-limited alert to ${chatId} [key=${cooldownKey}]`);
      return { sent: true, chatId, messageId: data.result?.message_id };
    }
    logger.warn(`@notifyavi Telegram API error [${cooldownKey}]:`, data.description);
    return { sent: false, error: data.description };
  } catch (err) {
    logger.warn(`Failed sending @notifyavi alert [${cooldownKey}]:`, { error: err.message });
    return { sent: false, error: err.message };
  }
}

/**
 * Reads daemons/local, daemons/oracle, legacy daemonHeartbeat, schedulerConfig/daytimeWindow,
 * and checks pending commandsQueue for overdue/lagging items.
 */
async function getInfrastructureHealth({ timeoutMs = 3000, checkOracleHttp = false } = {}) {
  const db = getPrimaryDb();
  const dbUrl = db?.app?.options?.databaseURL;
  const now = Date.now();

  let localVal = null;
  let oracleVal = null;
  let legacyVal = null;
  let windowOverride = null;
  let pendingItems = [];

  if (db) {
    try {
      let daemonsNode = null;
      if (dbUrl) {
        try {
          const [dRes, legRes, winRes, qRes] = await Promise.all([
            fetch(`${dbUrl}/daemons.json`, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json()).catch(() => null),
            fetch(`${dbUrl}/daemonHeartbeat.json`, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json()).catch(() => null),
            fetch(`${dbUrl}/schedulerConfig/daytimeWindow.json`, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json()).catch(() => null),
            fetch(`${dbUrl}/commandsQueue.json?orderBy=%22$key%22&limitToLast=25`, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json()).catch(() => null)
          ]);
          daemonsNode = dRes;
          if (daemonsNode) {
            localVal = daemonsNode.local || null;
            oracleVal = daemonsNode.oracle || null;
          }
          legacyVal = legRes || null;
          windowOverride = winRes || null;
          if (qRes && typeof qRes === 'object') {
            pendingItems = Object.values(qRes).filter(item => item && item.status === 'pending');
          }
        } catch (_) {}
      }

      if (!daemonsNode) {
        const snaps = await withTimeout(
          Promise.all([
            db.ref('daemons/local').once('value').catch(() => null),
            db.ref('daemons/oracle').once('value').catch(() => null),
            db.ref('daemonHeartbeat').once('value').catch(() => null),
            db.ref('schedulerConfig/daytimeWindow').once('value').catch(() => null),
            db.ref('commandsQueue').limitToLast(25).once('value').catch(() => null)
          ]),
          Math.max(timeoutMs, 4000),
          []
        );

        const [localSnap, oracleSnap, legacySnap, winSnap, queueSnap] = snaps || [];
        localVal = localSnap && typeof localSnap.val === 'function' ? localSnap.val() : null;
        oracleVal = oracleSnap && typeof oracleSnap.val === 'function' ? oracleSnap.val() : null;
        legacyVal = legacySnap && typeof legacySnap.val === 'function' ? legacySnap.val() : null;
        windowOverride = winSnap && typeof winSnap.val === 'function' ? winSnap.val() : null;
        const qData = queueSnap && typeof queueSnap.val === 'function' ? queueSnap.val() : null;
        pendingItems = qData ? Object.values(qData).filter(item => item && item.status === 'pending') : [];
      }
    } catch (err) {
      logger.debug('getInfrastructureHealth Firebase read error:', { error: err.message });
    }
  }

  const schedule = getISTScheduleContext(new Date(), windowOverride);

  // Merge legacy heartbeat only if specific node missing
  if (!localVal && legacyVal && legacyVal.type !== 'oracle' && legacyVal.platform !== 'linux' && !(legacyVal.hostname || '').includes('deals-backend')) {
    localVal = legacyVal;
  }
  if (!oracleVal && legacyVal && (legacyVal.type === 'oracle' || legacyVal.platform === 'linux' || (legacyVal.hostname || '').includes('deals-backend'))) {
    oracleVal = legacyVal;
  }

  const localAgeMs = localVal?.timestamp ? (now - new Date(localVal.timestamp).getTime()) : Infinity;
  const oracleAgeMs = oracleVal?.timestamp ? (now - new Date(oracleVal.timestamp).getTime()) : Infinity;

  const isLocalAlive = Boolean(localVal && localVal.status !== 'disconnected' && localAgeMs < 150000);
  let isOracleAlive = Boolean(oracleVal && oracleVal.status !== 'disconnected' && oracleAgeMs < 150000);

  // Optional direct HTTP check on Oracle /health if daemon heartbeat is stale or absent
  let oracleHttpAlive = isOracleAlive;
  if (checkOracleHttp && !isOracleAlive) {
    try {
      const res = await fetch(ORACLE_HEALTH_URL, { signal: AbortSignal.timeout(2500) });
      if (res.ok) {
        oracleHttpAlive = true;
      }
    } catch (_) {}
  }

  // Evaluate overdue/lagging commands per target
  let oldestLocalPendingAgeMs = 0;
  let localPendingCount = 0;
  let oldestOraclePendingAgeMs = 0;
  let oraclePendingCount = 0;

  for (const item of pendingItems) {
    if (!item || item.status !== 'pending') continue;
    const ts = new Date(item.createdAt || item.timestamp || 0).getTime();
    const age = ts > 0 ? (now - ts) : 0;
    const t = item.targetDaemon || 'all';
    if (t === 'local' || t === 'all') {
      localPendingCount++;
      if (age > oldestLocalPendingAgeMs) oldestLocalPendingAgeMs = age;
    }
    if (t === 'oracle' || t === 'all') {
      oraclePendingCount++;
      if (age > oldestOraclePendingAgeMs) oldestOraclePendingAgeMs = age;
    }
  }

  // Overdue thresholds: heartbeat delayed > 95s OR pending commands waiting > 3 minutes
  const localHasIssues = !isLocalAlive || localAgeMs > 95000 || oldestLocalPendingAgeMs > 180000;
  const oracleHasIssues = !isOracleAlive || oracleAgeMs > 95000 || oldestOraclePendingAgeMs > 180000;

  return {
    schedule,
    local: {
      alive: isLocalAlive,
      healthy: isLocalAlive && !localHasIssues,
      hasIssues: localHasIssues,
      ageSec: Number.isFinite(localAgeMs) ? Math.round(localAgeMs / 1000) : null,
      pendingCount: localPendingCount,
      oldestPendingSec: Math.round(oldestLocalPendingAgeMs / 1000),
      hostname: localVal?.hostname || null,
      capabilities: localVal?.capabilities || {}
    },
    oracle: {
      alive: isOracleAlive,
      httpAlive: oracleHttpAlive,
      healthy: isOracleAlive && !oracleHasIssues,
      hasIssues: oracleHasIssues,
      ageSec: Number.isFinite(oracleAgeMs) ? Math.round(oracleAgeMs / 1000) : null,
      pendingCount: oraclePendingCount,
      oldestPendingSec: Math.round(oldestOraclePendingAgeMs / 1000),
      hostname: oracleVal?.hostname || '140.245.249.227'
    },
    pendingTotal: pendingItems.length
  };
}

/**
 * Selects the target execution tier according to user rules:
 * - Daytime (Morning - Evening IST):
 *   1. Local Daemon (if alive & no issues)
 *   2. Oracle Cloud VM (if Local is offline, has issues, or overdue)
 *   3. Render / GitHub Actions Fallback (if both Local & Oracle unavailable)
 * - Nighttime (Night IST):
 *   Local Daemon is expected OFF (never alerts @notifyavi for local offline).
 *   1. Oracle Cloud VM (Priority 1 at night)
 *   2. Render / GitHub Actions Fallback (or Local if manually running and healthy while Oracle is down)
 */
async function selectPriorityTarget({ requiresLocalOnly = false, timeoutMs = 1500, notifyIfDaytimeLocalDown = false } = {}) {
  const health = await getInfrastructureHealth({ timeoutMs });
  const { schedule, local, oracle } = health;

  if (requiresLocalOnly) {
    if (!local.healthy && schedule.isDaytimeIST && notifyIfDaytimeLocalDown) {
      await maybeAlertDaytimeLocalDaemonIssue(health, 'WhatsApp / Local-only task pending');
    }
    return {
      target: 'local',
      fallbackOrder: ['local'],
      reason: 'Task strictly requires Local Chrome (Port 9222) session',
      health,
      schedule
    };
  }

  let target = 'render';
  let reason = '';

  if (schedule.isDaytimeIST) {
    // Daytime: Local -> Oracle -> Render
    if (local.healthy) {
      target = 'local';
      reason = 'Daytime IST: Local Daemon is active and healthy (Priority 1).';
    } else if (oracle.alive) {
      target = 'oracle';
      reason = local.alive
        ? `Daytime IST: Local Daemon has issues (lagging/overdue ${local.oldestPendingSec}s); taking Oracle as priority.`
        : 'Daytime IST: Local Daemon is offline; taking Oracle Cloud VM as priority.';

      if (notifyIfDaytimeLocalDown) {
        await maybeAlertDaytimeLocalDaemonIssue(health, reason);
      }
    } else if (local.alive) {
      // Edge case: local is alive (maybe slightly lagging) and oracle is down
      target = 'local';
      reason = 'Daytime IST: Oracle offline; routing to Local Daemon.';
    } else {
      target = 'render';
      reason = 'Daytime IST: Both Local Daemon and Oracle VM offline; falling back to Render / GitHub Actions.';
      if (notifyIfDaytimeLocalDown) {
        await maybeAlertDaytimeLocalDaemonIssue(health, reason);
      }
    }
  } else {
    // Nighttime: Oracle -> Render (Local is expected offline)
    if (oracle.alive) {
      target = 'oracle';
      reason = 'Nighttime IST: Oracle Cloud VM is active and healthy (Priority 1 at night).';
    } else if (local.healthy) {
      target = 'local';
      reason = 'Nighttime IST: Oracle offline while Local Daemon happens to be running; using Local Daemon.';
    } else {
      target = 'render';
      reason = 'Nighttime IST: Oracle Cloud VM unavailable; falling back to Render / GitHub Actions.';
      if (notifyIfDaytimeLocalDown) {
        await maybeAlertOracleDaemonIssue(health, reason);
      }
    }
  }

  return {
    target,
    fallbackOrder: schedule.expectedOrder,
    reason,
    health,
    schedule
  };
}

/**
 * Triggers a 1-hour rate-limited alert to @notifyavi if Local Daemon has issues during Daytime IST.
 * Never notifies during Nighttime IST when Local Daemon is intentionally shut down.
 */
async function maybeAlertDaytimeLocalDaemonIssue(health, contextReason = '') {
  const schedule = health?.schedule || getISTScheduleContext();
  if (!schedule.isDaytimeIST) {
    return { sent: false, skipped: true, reason: 'nighttime_suppressed' };
  }

  const localInfo = health?.local || {};
  const oracleInfo = health?.oracle || {};
  const ageText = localInfo.ageSec === null ? 'Never / Offline' : `${Math.round(localInfo.ageSec / 60)} min(s) ago`;

  const msg = [
    `⚠️ *[DealsOptimised Daytime Alert]* Local Daemon is ${localInfo.alive ? '*LAGGING / HAVING ISSUES*' : '*NOT RUNNING*'}`,
    `• *IST Time:* ${schedule.timeStringIST} (Daytime window ${schedule.daytimeStartHour}:00–${schedule.daytimeEndHour}:00 IST)`,
    `• *Last Local Heartbeat:* ${ageText}`,
    ...(localInfo.pendingCount > 0 ? [`• *Pending Queue:* ${localInfo.pendingCount} task(s), oldest ${localInfo.oldestPendingSec}s`] : []),
    `• *Auto-Failover:* ${oracleInfo.alive ? '✅ Routing tasks to *Oracle Cloud VM* (Priority 2)' : '⚠️ Oracle unavailable; falling back to *Render / GHA*'}`,
    ...(contextReason ? [`• *Reason:* ${contextReason}`] : []),
    `\n👉 Start/check \`localDaemon\` on your machine if needed. _(Max 1 alert/hour)_`
  ].join('\n');

  return await sendRateLimitedAdminAlert({
    cooldownKey: 'daytime_local_daemon_issue',
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
    message: msg,
    metadata: { reason: contextReason, hourIST: schedule.hourIST }
  });
}

/**
 * Triggers a 1-hour rate-limited alert to @notifyavi if Oracle VM / daemon is down (especially at night).
 */
async function maybeAlertOracleDaemonIssue(health, contextReason = '') {
  const schedule = health?.schedule || getISTScheduleContext();
  const oracleInfo = health?.oracle || {};
  const ageText = oracleInfo.ageSec === null ? 'Never / Offline' : `${Math.round(oracleInfo.ageSec / 60)} min(s) ago`;

  const msg = [
    `🚨 *[DealsOptimised Alert]* Oracle Cloud Daemon is *UNAVAILABLE / ISSUES*`,
    `• *IST Time:* ${schedule.timeStringIST}`,
    `• *Last Oracle Heartbeat:* ${ageText}`,
    `• *Fallback:* Falling back to Render / GitHub Actions runner`,
    ...(contextReason ? [`• *Reason:* ${contextReason}`] : []),
    `_(Rate-limited: max 1 alert/hour)_`
  ].join('\n');

  return await sendRateLimitedAdminAlert({
    cooldownKey: 'oracle_daemon_issue',
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
    message: msg,
    metadata: { reason: contextReason, hourIST: schedule.hourIST }
  });
}

/**
 * Used by GitHub Actions runners (`actions/*.js`) to enforce:
 *   Daytime IST: Local Daemon (Priority 1) -> if unavailable / issues / overdue -> Oracle (Priority 2) -> direct GHA fallback
 *   Nighttime IST: Oracle (Priority 1) -> if unavailable / overdue -> direct GHA / Render fallback
 *
 * Returns `{ delegated: true, target, commandId }` if the remote daemon completed the task,
 * OR `{ delegated: false, fallbackReason }` when the runner should execute directly right here in GHA.
 */
async function tryDelegateGhaTask({
  actionName,
  command,
  env = {},
  role = 'all',
  timeoutMinutes = 30,
  claimOverdueMs = 45000,
  allowDelegation = true,
  allowLocalRecall = false
} = {}) {
  const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
  const skipDelegation = process.env.SKIP_DELEGATION === 'true' || process.argv.includes('--direct') || !allowDelegation;

  if (!isCI || skipDelegation) {
    return { delegated: false, fallbackReason: skipDelegation ? 'direct_execution_requested' : 'not_in_ci' };
  }

  const db = getPrimaryDb();
  if (!db) {
    return { delegated: false, fallbackReason: 'firebase_unavailable' };
  }

  // Decide initial priority target
  const selection = await selectPriorityTarget({
    timeoutMs: 2500,
    notifyIfDaytimeLocalDown: true
  });

  if (selection.target === 'render') {
    logger.info(`[GHA PRIORITY] Both Local and Oracle daemons unavailable/offline (${selection.reason}). Executing ${actionName} directly in GitHub Actions fallback.`);
    return { delegated: false, fallbackReason: selection.reason, selection };
  }

  // Never recall Local Daemon from scheduled GHA workflows when Local runs independently
  let resolvedTarget = selection.target;
  let suppressLocalRecall = !allowLocalRecall && process.env.ALLOW_GHA_LOCAL_RECALL !== 'true';
  if (suppressLocalRecall && resolvedTarget === 'local') {
    if (selection.health?.oracle?.alive) {
      logger.info(`[GHA PRIORITY] Local Daemon runs independently; routing "${actionName}" to [ORACLE] instead of recalling Local.`);
      resolvedTarget = 'oracle';
    } else {
      logger.info(`[GHA PRIORITY] Local Daemon is active and runs independently; executing "${actionName}" directly in GHA instead of recalling Local.`);
      return { delegated: false, fallbackReason: 'suppress_local_recall_direct_gha', selection };
    }
  }

  const queueRef = db.ref('commandsQueue');
  const cmdRef = queueRef.push();
  const cmdKey = cmdRef.key;
  const nowIso = new Date().toISOString();

  const cmdPayload = {
    id: cmdKey,
    name: `GHA Priority Task: ${actionName}`,
    command,
    env: {
      ...env,
      SKIP_DELEGATION: 'true'
    },
    role,
    targetDaemon: resolvedTarget,
    suppressLocalRecall,
    priorityPolicy: selection.schedule.isDaytimeIST ? 'local->oracle->render' : 'oracle->render',
    source: 'github-actions-priority',
    triggeredBy: 'github-actions',
    actionName,
    timeoutMinutes,
    claimOverdueMs,
    status: 'pending',
    createdAt: nowIso
  };

  try {
    await cmdRef.set(cmdPayload);
    logger.info(`[GHA PRIORITY] Enqueued "${actionName}" (${cmdKey}) -> Target: [${resolvedTarget.toUpperCase()}] (${selection.reason})`);
  } catch (pushErr) {
    logger.warn(`[GHA PRIORITY] Failed to enqueue ${actionName}, running directly in GHA:`, { error: pushErr.message });
    return { delegated: false, fallbackReason: `enqueue_error: ${pushErr.message}` };
  }

  const pollIntervalMs = 5000;
  const maxExecutionWaitMs = Math.max(5, timeoutMinutes - 3) * 60 * 1000;
  const startTime = Date.now();
  let currentTarget = resolvedTarget;
  let phaseAssignedAt = Date.now();
  let oracleTried = currentTarget === 'oracle';

  while (Date.now() - startTime < maxExecutionWaitMs) {
    await new Promise(r => setTimeout(r, pollIntervalMs));

    let snapVal = null;
    try {
      const snap = await cmdRef.once('value');
      snapVal = snap.val();
    } catch (_) {
      continue;
    }

    if (!snapVal) {
      return { delegated: false, fallbackReason: 'queue_entry_missing' };
    }

    if (snapVal.status === 'completed') {
      logger.info(`✅ [GHA PRIORITY] Task "${actionName}" (${cmdKey}) completed cleanly by [${snapVal.executorType || currentTarget}]!`);
      return {
        delegated: true,
        target: snapVal.executorType || currentTarget,
        commandId: cmdKey,
        result: snapVal
      };
    }

    // Detect failure OR overdue claim
    const elapsedSinceAssign = Date.now() - phaseAssignedAt;
    const isClaimOverdue = snapVal.status === 'pending' && elapsedSinceAssign >= claimOverdueMs;
    const isFailed = snapVal.status === 'failed' || snapVal.status === 'expired';

    if (isFailed || isClaimOverdue) {
      const failWhy = isFailed
        ? `${currentTarget} reported ${snapVal.status}: ${snapVal.error || 'unknown'}`
        : `${currentTarget} overdue (unclaimed after ${Math.round(elapsedSinceAssign / 1000)}s)`;

      if (currentTarget === 'local' && !oracleTried) {
        // Reassign immediately to Oracle as failover priority!
        oracleTried = true;
        const freshHealth = await getInfrastructureHealth({ timeoutMs: 2000 });
        // Alert @notifyavi (max 1/hr) only during Daytime IST when local daemon is actually down/unhealthy/failing
        if (freshHealth.schedule.isDaytimeIST && (!freshHealth.local.healthy || isFailed)) {
          await maybeAlertDaytimeLocalDaemonIssue(freshHealth, `Task "${actionName}" ${failWhy}`);
        }

        if (freshHealth.oracle.alive) {
          logger.warn(`⚠️ [GHA FAILOVER] "${actionName}": ${failWhy}. Promoting to Priority 2: [ORACLE].`);
          currentTarget = 'oracle';
          phaseAssignedAt = Date.now();
          await cmdRef.update({
            targetDaemon: 'oracle',
            status: 'pending',
            failedOverFrom: 'local',
            failoverReason: failWhy,
            reassignedAt: new Date().toISOString()
          });
          continue;
        }
      }

      // Neither Local nor Oracle succeeded -> take over in GitHub Actions runner fallback
      logger.warn(`⚠️ [GHA FALLBACK] "${actionName}": ${failWhy}. Executing directly inside GitHub Actions runner.`);
      await cmdRef.update({
        status: 'cancelled_by_fallback',
        notes: `Overdue/failed (${failWhy}); taken over directly by GitHub Actions runner.`
      }).catch(() => {});

      return {
        delegated: false,
        fallbackReason: failWhy,
        commandId: cmdKey
      };
    }

    // If running, guard against silent hang (>15m since startedAt without update)
    if (snapVal.status === 'running' && snapVal.startedAt) {
      const runningElapsed = Date.now() - new Date(snapVal.startedAt).getTime();
      if (runningElapsed > Math.min(maxExecutionWaitMs, timeoutMinutes * 60 * 1000)) {
        const hangWhy = `${currentTarget} execution exceeded ${timeoutMinutes}m guard`;
        logger.warn(`⚠️ [GHA HANG GUARD] "${actionName}": ${hangWhy}. Releasing lock and falling back.`);
        await cmdRef.update({
          status: 'cancelled_by_fallback',
          notes: hangWhy
        }).catch(() => {});
        return { delegated: false, fallbackReason: hangWhy, commandId: cmdKey };
      }
    }
  }

  await cmdRef.update({
    status: 'cancelled_by_fallback',
    notes: 'Exceeded GHA wait window; running directly in GHA.'
  }).catch(() => {});

  return { delegated: false, fallbackReason: 'gha_wait_timeout', commandId: cmdKey };
}

module.exports = {
  DEFAULT_DAYTIME_START_HOUR,
  DEFAULT_DAYTIME_END_HOUR,
  DEFAULT_ALERT_COOLDOWN_MS,
  ORACLE_HEALTH_URL,
  getISTScheduleContext,
  tryAcquireAlertCooldown,
  sendRateLimitedAdminAlert,
  getInfrastructureHealth,
  selectPriorityTarget,
  maybeAlertDaytimeLocalDaemonIssue,
  maybeAlertOracleDaemonIssue,
  tryDelegateGhaTask
};
