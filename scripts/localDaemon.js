/**
 * Hybrid Local Daemon Service for DealsOptimised
 * 
 * This service runs locally on the administrator's computer(s)/server(s).
 * Features:
 * 1. Supports distributed execution roles: start with --role [bulk|bot|favorites|db|banners|all]
 *    to run multiple local systems in parallel.
 * 2. Fetches dynamic schedule intervals from Firebase Realtime DB (/schedulerConfig) and
 *    reschedules cron jobs automatically if updated.
 * 3. Handles offline triggering safety: ignores and expires commands older than 30 minutes to
 *    prevent a massive execution backlog when starting the daemon.
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');
const cron = require('node-cron');

// Load environment variables from .env
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const admin = require('firebase-admin');
const constants = require('../config/constants');
const config = require('../config/config');
const { getModuleLogger } = require('../logger/logger');
const {
  initializeScheduledTasks,
  checkAndClaimScheduledTask,
  executeTask
} = require('../services/distributedSchedulerService');
const { markExecutionFresh } = require('../services/executionFreshnessGuard');

const logger = getModuleLogger('local-daemon');

// 1. Parse command-line arguments
let runnerRole = 'all';
let processStaleCommands = false;
let daemonType = (process.env.DAEMON_TYPE || '').toLowerCase();
let explicitWhatsAppFlag = null;

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if ((args[i] === '--role' || args[i] === '-r') && args[i + 1]) {
    runnerRole = args[i + 1].toLowerCase();
    i++;
  } else if ((args[i] === '--type' || args[i] === '-t') && args[i + 1]) {
    daemonType = args[i + 1].toLowerCase();
    i++;
  } else if (args[i] === '--force-stale') {
    processStaleCommands = true;
  } else if (args[i] === '--whatsapp') {
    explicitWhatsAppFlag = true;
  } else if (args[i] === '--no-whatsapp') {
    explicitWhatsAppFlag = false;
  }
}

if (!daemonType) {
  if (os.platform() === 'linux' || os.hostname().includes('deals-backend') || process.env.ORACLE_VM === 'true') {
    daemonType = 'oracle';
  } else {
    daemonType = 'local';
  }
}
if (process.env.WHATSAPP_ENABLED === 'true') explicitWhatsAppFlag = true;
if (process.env.WHATSAPP_ENABLED === 'false') explicitWhatsAppFlag = false;

// Dynamic device capability probe (Port 9222 for Deals posting & Port 9223 for Stocks scraping)
let cachedCapabilities = {
  chrome9222: false,
  chrome9223: false,
  dealsWhatsApp: false,   // Port 9222: Deals WhatsApp for posting deals
  stocksWhatsApp: false,  // Port 9223: Stocks WhatsApp for scraping recommendations
  hasWhatsApp: false,     // Either WhatsApp session active
  chromePort: null,
  lastProbe: 0
};

async function probeDeviceCapabilities(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && (now - cachedCapabilities.lastProbe < 10000)) {
    return cachedCapabilities;
  }

  let chrome9222 = false;
  let chrome9223 = false;
  let dealsWhatsApp = false;
  let stocksWhatsApp = false;
  let chromePort = null;

  const fetch = globalThis.fetch || require('node-fetch');

  // 1. Probe Port 9222 (Deals: WhatsApp posting & ExtraPe)
  try {
    const res9222 = await fetch('http://127.0.0.1:9222/json/version', { timeout: 1500 });
    if (res9222.ok) {
      chrome9222 = true;
      if (!chromePort) chromePort = 9222;
      try {
        const listRes = await fetch('http://127.0.0.1:9222/json/list', { timeout: 1500 });
        if (listRes.ok) {
          const tabs = await listRes.json();
          if (Array.isArray(tabs) && tabs.some(t => t.url && t.url.includes('web.whatsapp.com'))) {
            dealsWhatsApp = true;
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  // 2. Probe Port 9223 (Stocks: WhatsApp scraping & Google Sheets)
  try {
    const res9223 = await fetch('http://127.0.0.1:9223/json/version', { timeout: 1500 });
    if (res9223.ok) {
      chrome9223 = true;
      if (!chromePort) chromePort = 9223;
      try {
        const listRes = await fetch('http://127.0.0.1:9223/json/list', { timeout: 1500 });
        if (listRes.ok) {
          const tabs = await listRes.json();
          if (Array.isArray(tabs) && tabs.some(t => t.url && t.url.includes('web.whatsapp.com'))) {
            stocksWhatsApp = true;
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  let hasWhatsApp = dealsWhatsApp || stocksWhatsApp;
  if (explicitWhatsAppFlag !== null) {
    hasWhatsApp = explicitWhatsAppFlag;
    if (explicitWhatsAppFlag) {
      dealsWhatsApp = true;
      stocksWhatsApp = true;
    }
  }

  cachedCapabilities = {
    chrome9222,
    chrome9223,
    dealsWhatsApp,
    stocksWhatsApp,
    hasWhatsApp,
    chromePort,
    lastProbe: now
  };
  return cachedCapabilities;
}

logger.info('====================================================');
logger.info('🌟 DEALS OPTIMISED - HYBRID DAEMON ACTIVE 🌟');
const safeHostKey = String(os.hostname() || 'host').replace(/[.#$/\[\]]+/g, '_');
const instanceId = process.env.DAEMON_INSTANCE_ID || `${daemonType}-${safeHostKey}`;
logger.info(`Daemon Type: ${daemonType.toUpperCase()} (${os.hostname()} - ${os.platform()})`);
logger.info(`Instance ID: ${instanceId}`);
logger.info(`Execution Role: ${runnerRole.toUpperCase()}`);
logger.info(`Force Run Stale Triggers: ${processStaleCommands}`);
logger.info('====================================================');

// Initialize Firebase Admin SDK
const dbname = constants.postingTypesConfig[constants.type].DB;
const DB_Name = config.DATABASE_CONFIG[`${dbname}_NAME`];
const filePath = config.DATABASE_CONFIG[`${dbname}_TOKEN_FILE`];
let serviceAccount = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = typeof process.env.FIREBASE_SERVICE_ACCOUNT_JSON === 'object'
      ? process.env.FIREBASE_SERVICE_ACCOUNT_JSON
      : JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } catch (e) {
    logger.warn('Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', e.message);
  }
}

if (!serviceAccount) {
  const candidatePaths = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    process.env.KEYS_DIR_PATH ? path.join(process.env.KEYS_DIR_PATH, `${filePath}.json`) : null,
    path.join(os.homedir(), 'keys', `${filePath}.json`),
    path.join('/home/ubuntu/keys', `${filePath}.json`),
    path.join(__dirname, '../config', `${filePath}.json`),
    path.join(__dirname, '../../config', `${filePath}.json`),
    `${constants.pathToFile}/${filePath}.json`
  ].filter(Boolean);

  for (const cp of candidatePaths) {
    try {
      if (fs.existsSync(cp)) {
        serviceAccount = require(cp);
        break;
      }
    } catch (_) {}
  }
}

const defaultApp = admin.apps.find(app => app.name === '[DEFAULT]');
if (!defaultApp) {
  if (serviceAccount) {
    const databaseURL = DB_Name === 'lowerdealhub' 
      ? `https://${DB_Name}-default-rtdb.asia-southeast1.firebasedatabase.app`
      : `https://${DB_Name}-default-rtdb.firebaseio.com`;
      
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: databaseURL
    });
  } else {
    logger.error('CRITICAL: No Firebase credentials found for localDaemon!');
    process.exit(1);
  }
}

const db = admin.database();
const queueRef = db.ref('commandsQueue');
const configRef = db.ref('schedulerConfig');
let isAnyDaemonCommandRunning = false;

/**
 * Starts listening to the Firebase command queue with strictly sequential execution (1 at a time)
 */
function startCommandListener() {
  logger.info(`🚀 Sequential Queue listener started for [${daemonType.toUpperCase()}] (role: [${runnerRole.toUpperCase()}])`);

  // Independent execution channels: Interactive priority commands NEVER wait for background crons!
  const priorityExecutionQueue = [];
  const normalExecutionQueue = [];
  let isPriorityExecuting = false;
  let isNormalExecuting = false;
  const currentlyExecutingKeys = new Set();

  const executeCommandItem = (key, commandData) => {
    return new Promise(async (resolve) => {
      logger.info(`📥 Pulling queued execution request: "${commandData.name}" (${commandData.id})`);

      // Verify command is still pending before locking (prevents race condition between daemons)
      let freshVal = null;
      try {
        const freshSnap = await queueRef.child(key).once('value');
        freshVal = freshSnap.val();
      } catch (checkErr) {
        logger.warn(`Failed to inspect fresh command status for ${key}:`, checkErr.message);
      }

      if (!freshVal || freshVal.status !== 'pending') {
        logger.info(`Command ${key} was already claimed by another runner (${freshVal?.executorId || freshVal?.status || 'unknown'}). Skipping.`);
        return resolve();
      }

      // Check targetDaemon against fresh data (respecting claim overdue grace & local-only lock)
      const currentTarget = freshVal.targetDaemon || 'all';
      const now = Date.now();
      const createdAt = new Date(freshVal.createdAt || 0).getTime();
      const isSingleProd = Boolean(
        (freshVal.command && freshVal.command.includes('processSingleProduct.js')) ||
        freshVal.isSingleProduct ||
        freshVal.productCode
      );
      const isInteractive = freshVal.triggeredBy === 'api' || 
                            freshVal.triggeredBy === 'dashboard' || 
                            freshVal.priority === 1 || 
                            isSingleProd;
      const claimGraceMs = Number(freshVal.claimOverdueMs) || (isInteractive ? 20000 : 45000);
      const isOverduePending = freshVal.status === 'pending' && ((now - createdAt) > claimGraceMs);
      const isLocalOnly = Boolean(freshVal.requiresLocalOnly || freshVal.requiresWhatsApp || freshVal.channel === 'whatsapp' || (freshVal.command || '').toLowerCase().includes('whatsapp'));

      if (isLocalOnly && daemonType !== 'local') {
        logger.info(`Command ${key} strictly requires local Chrome (9222), skipping for ${daemonType}.`);
        return resolve();
      }
      if (freshVal.suppressLocalRecall === true && daemonType === 'local') {
        logger.info(`⏭️ Command ${key} has suppressLocalRecall=true (GHA fallback); skipping on Local Daemon to prevent duplicate recall.`);
        return resolve();
      }
      if (currentTarget !== 'all' && currentTarget !== daemonType && !isOverduePending) {
        logger.info(`Command ${key} is prioritized for ${currentTarget} (grace ${Math.round(claimGraceMs / 1000)}s), skipping for ${daemonType}.`);
        return resolve();
      }

      // Check WhatsApp requirement & device capability (Port 9222 for Deals posting vs Port 9223 for Stocks scraping)
      const cmdStr = (commandData.command || freshVal.command || '').toLowerCase();
      const isStocksCmd = cmdStr.includes('stock') || (commandData.role === 'stocks') || (freshVal && freshVal.role === 'stocks');
      const requiresWhatsApp = Boolean(
        commandData.requiresWhatsApp || 
        freshVal.requiresWhatsApp || 
        commandData.channel === 'whatsapp' || 
        freshVal.channel === 'whatsapp' || 
        cmdStr.includes('whatsapp')
      );

      if (requiresWhatsApp) {
        const caps = await probeDeviceCapabilities();
        const hasSession = isStocksCmd ? caps.stocksWhatsApp : caps.dealsWhatsApp;
        const targetDesc = isStocksCmd ? 'Port 9223 (Stocks Scraping)' : 'Port 9222 (Deals Posting)';
        if (!hasSession && !caps.hasWhatsApp && explicitWhatsAppFlag !== true) {
          logger.info(`⏭️ [CAPABILITY ROUTING] Command "${commandData.name || key}" requires WhatsApp Web on ${targetDesc}, but active session was not found on this machine (${os.hostname()}). Leaving in queue for a WhatsApp-connected device.`);
          return resolve();
        }
      }

      // Atomically claim the command in RTDB using a Firebase transaction (multi-device safe)
      let lockAcquired = false;
      try {
        const txnResult = await queueRef.child(key).transaction((current) => {
          if (!current || current.status !== 'pending') {
            return undefined; // Abort: already claimed or completed by peer device
          }
          current.status = 'running';
          current.startedAt = new Date().toISOString();
          current.executorId = instanceId;
          current.executorType = daemonType;
          current.executorHost = os.hostname();
          if (commandData.productCode || (freshVal && freshVal.productCode)) {
            current.productCode = commandData.productCode || freshVal.productCode;
          }
          return current;
        });
        lockAcquired = txnResult.committed;
      } catch (err) {
        logger.error(`Failed to atomically claim command ${key}:`, err);
        return resolve();
      }

      if (!lockAcquired) {
        logger.info(`⚡ Multi-device coordination: Command ${key} was claimed by peer device. Skipping.`);
        return resolve();
      }

      logger.info(`⚙️ Running command on [${daemonType.toUpperCase()}]: "${commandData.command}"`);

      // Adaptive watchdog: honors task timeoutMinutes, else 7m single-product / 45m bulk
      const customTimeoutMin = Number(freshVal.timeoutMinutes || commandData.timeoutMinutes || 0);
      const watchdogTimeoutMs = customTimeoutMin > 0 ? customTimeoutMin * 60 * 1000 : (isSingleProd ? 7 * 60 * 1000 : 45 * 60 * 1000);
      let hasFinished = false;
      const watchdogTimer = setTimeout(async () => {
        if (hasFinished) return;
        hasFinished = true;
        logger.error(`🚨 Watchdog Alert: Command "${commandData.name}" exceeded max runtime (${isSingleProd ? 7 : 15} mins). Killing process tree...`);
        try {
          if (child && child.pid) {
            if (process.platform === 'win32') {
              exec(`taskkill /F /T /PID ${child.pid} >nul 2>&1`);
            } else {
              exec(`pkill -P ${child.pid} >/dev/null 2>&1; kill -9 ${child.pid} >/dev/null 2>&1 || true`);
            }
          }
          child.kill('SIGKILL');
        } catch (_) {}
        try {
          await queueRef.child(key).update({
            status: 'failed',
            error: `Watchdog Timeout: Terminated after ${isSingleProd ? 7 : 15} minutes of runtime`,
            executorType: daemonType,
            completedAt: new Date().toISOString()
          });
        } catch (err) {
          logger.error('Failed to update timed out command in DB', err);
        }
        resolve();
      }, watchdogTimeoutMs);

      const childEnv = { ...process.env, ...(commandData.env || {}), ...(freshVal.env || {}), SKIP_DELEGATION: 'true' };
      const child = exec(commandData.command, { cwd: path.join(__dirname, '../'), env: childEnv, maxBuffer: 1024 * 1024 * 50 }, async (error, stdout, stderr) => {
        if (hasFinished) return;
        hasFinished = true;
        clearTimeout(watchdogTimer);
        const completedAt = new Date().toISOString();
        
        if (error) {
          logger.error(`❌ Command run failed on [${daemonType.toUpperCase()}]: "${commandData.name}"`, error);
          try {
            await queueRef.child(key).update({
              status: 'failed',
              error: error.message,
              stderr: stderr || '',
              stdout: stdout || '',
              executorType: daemonType,
              completedAt
            });
          } catch (e) {
            logger.error('Failed to update failed status in RTDB', e);
          }
          return resolve();
        }

        logger.info(`✅ Command completed successfully on [${daemonType.toUpperCase()}]: "${commandData.name}"`);
        try {
          await queueRef.child(key).update({
            status: 'completed',
            stdout: stdout || '',
            stderr: stderr || '',
            executorType: daemonType,
            completedAt
          });
        } catch (e) {
          logger.error('Failed to update completed status in RTDB', e);
        }
        resolve();
      });

      child.stdout.on('data', (data) => console.log(`[EXEC LOG] ${data.toString().trim()}`));
      child.stderr.on('data', (data) => console.error(`[EXEC ERR] ${data.toString().trim()}`));
    });
  };

  // Dedicated High-Priority Pipeline: Executes process-product requests immediately
  const triggerPriorityNext = async () => {
    if (isPriorityExecuting) return;
    const item = priorityExecutionQueue.shift();
    if (!item) return;

    isPriorityExecuting = true;
    const { key, commandData } = item;
    currentlyExecutingKeys.add(key);
    isAnyDaemonCommandRunning = true;
    try {
      await executeCommandItem(key, commandData);
    } catch (e) {
      logger.error('Error executing priority command', e);
    } finally {
      currentlyExecutingKeys.delete(key);
      isPriorityExecuting = false;
      isAnyDaemonCommandRunning = currentlyExecutingKeys.size > 0 || isNormalExecuting;
      setImmediate(triggerPriorityNext);
      // Once priority tasks drain, trigger normal queue if waiting
      if (priorityExecutionQueue.length === 0) {
        setImmediate(triggerNormalNext);
      }
    }
  };

  // Dedicated Background Normal Pipeline: Runs crons/batch updates, always yields to priority tasks
  const triggerNormalNext = async () => {
    if (isNormalExecuting) return;
    // Always yield immediately to any interactive priority requests
    if (priorityExecutionQueue.length > 0 || isPriorityExecuting) {
      return;
    }
    const item = normalExecutionQueue.shift();
    if (!item) return;

    isNormalExecuting = true;
    const { key, commandData } = item;
    currentlyExecutingKeys.add(key);
    isAnyDaemonCommandRunning = true;
    try {
      await executeCommandItem(key, commandData);
    } catch (e) {
      logger.error('Error executing normal command', e);
    } finally {
      currentlyExecutingKeys.delete(key);
      isNormalExecuting = false;
      isAnyDaemonCommandRunning = currentlyExecutingKeys.size > 0 || isPriorityExecuting;
      setImmediate(triggerNormalNext);
    }
  };

  const handleCommandCandidate = async (snapshot) => {
    const key = snapshot.key;
    const commandData = snapshot.val();
    if (!commandData || commandData.status !== 'pending') return;

    // 1. Filter command by role (supports 'all' wildcard)
    const commandRole = commandData.role || 'all';
    if (runnerRole !== 'all' && commandRole !== 'all' && commandRole !== runnerRole) {
      logger.debug(`Skipping command ${commandData.id || key} (requires: ${commandRole}, we are: ${runnerRole})`);
      return;
    }

    const now = Date.now();
    const createdAt = new Date(commandData.createdAt || 0).getTime();
    const isSingleProduct = Boolean(
      (commandData.command && commandData.command.includes('processSingleProduct.js')) ||
      commandData.isSingleProduct ||
      commandData.productCode
    );
    const isInteractive = commandData.triggeredBy === 'api' || 
                          commandData.triggeredBy === 'dashboard' || 
                          commandData.priority === 1 || 
                          isSingleProduct;

    // 2. Avoid duplicate enqueueing if already executing or already in queue
    if (currentlyExecutingKeys.has(key) || 
        priorityExecutionQueue.some(item => item.key === key) || 
        normalExecutionQueue.some(item => item.key === key)) {
      return;
    }

    // 3. Filter command by targetDaemon with priority claim-grace & overdue auto-adoption
    if (commandData.suppressLocalRecall === true && daemonType === 'local') {
      logger.debug(`Skipping command ${commandData.id || key} (suppressLocalRecall=true on Local Daemon).`);
      return;
    }
    const target = commandData.targetDaemon || 'all';
    const claimGraceMs = Number(commandData.claimOverdueMs) || (isInteractive ? 20000 : 45000);
    const isOverduePending = commandData.status === 'pending' && ((now - createdAt) > claimGraceMs);
    const isLocalOnly = Boolean(commandData.requiresLocalOnly || commandData.requiresWhatsApp || commandData.channel === 'whatsapp' || (commandData.command || '').toLowerCase().includes('whatsapp'));

    if (isLocalOnly && daemonType !== 'local') {
      logger.debug(`Skipping local-only command ${commandData.id || key} on ${daemonType}.`);
      return;
    }

    if (target !== 'all' && target !== daemonType) {
      if (isOverduePending) {
        logger.info(`⚡ [OVERDUE FAILOVER] Command ${commandData.id || key} (targeted to: [${target.toUpperCase()}]) overdue after ${Math.round((now - createdAt) / 1000)}s -> adopting on [${daemonType.toUpperCase()}].`);
      } else {
        logger.debug(`Waiting for priority target ${target} to claim ${commandData.id || key} before overdue grace (${Math.round(claimGraceMs / 1000)}s).`);
        return;
      }
    }

    // 4. Cooldown check / Expiration check for background offline triggers ONLY
    // Interactive single products NEVER expire! They must ALWAYS be processed as topmost priority.
    if (!isInteractive && !processStaleCommands && (now - createdAt > 20 * 60 * 1000)) {
      logger.warn(`⚠️ Skipping stale background trigger command ${commandData.id || key} (older than 20 mins)`);
      try {
        await queueRef.child(key).update({
          status: 'expired',
          expiredAt: new Date().toISOString(),
          notes: 'Runner daemon was offline when triggered. Stale background command expired automatically.'
        });
      } catch (err) {
        logger.error(`Failed to mark command as expired: ${key}`, err);
      }
      return;
    }

    // Dispatch to dedicated pipeline
    if (isInteractive) {
      logger.info(`⚡ Enqueuing [TOPMOST PRIORITY FIFO] for [${daemonType.toUpperCase()}]: ${commandData.name || key}`);
      priorityExecutionQueue.push({ key, commandData });
      triggerPriorityNext();
    } else {
      logger.info(`📥 Enqueuing [BACKGROUND FIFO] for [${daemonType.toUpperCase()}]: ${commandData.name || key}`);
      normalExecutionQueue.push({ key, commandData });
      triggerNormalNext();
    }
  };

  queueRef.orderByChild('status').equalTo('pending').on('child_added', handleCommandCandidate);
  queueRef.on('child_changed', handleCommandCandidate);

  // Proactive self-healing periodic sweep every 15s to guarantee 0% dropped commands
  // and auto-recover tasks if a worker device goes down
  setInterval(async () => {
    try {
      // 1. Process pending commands
      const snap = await queueRef.orderByChild('status').equalTo('pending').limitToLast(25).once('value');
      if (snap.exists()) {
        const items = snap.val();
        for (const [key, val] of Object.entries(items)) {
          if (val && val.status === 'pending') {
            handleCommandCandidate({ key, val: () => val });
          }
        }
      }

      // 2. Multi-device failover: Auto-recover orphaned running commands if executor device died
      const runningSnap = await queueRef.orderByChild('status').equalTo('running').limitToLast(10).once('value');
      if (runningSnap.exists()) {
        const runningItems = runningSnap.val();
        const now = Date.now();
        for (const [key, item] of Object.entries(runningItems)) {
          if (item && item.startedAt) {
            const ageMs = now - new Date(item.startedAt).getTime();
            // If running for > 8 mins and executor is another host
            if (ageMs > 8 * 60 * 1000 && item.executorHost !== os.hostname()) {
              logger.warn(`⚠️ [FAILOVER] Orphaned command detected: "${item.name}" (${key}) started ${Math.round(ageMs / 60000)}m ago by ${item.executorId}. Resetting to pending for peer recovery...`);
              await queueRef.child(key).update({
                status: 'pending',
                recoveredAt: new Date().toISOString(),
                recoveredBy: instanceId,
                previousExecutor: item.executorId
              });
            }
          }
        }
      }
    } catch (_) {}
  }, 15000);
}

/**
 * Dynamic Schedulers Manager
 */
let activeCronJobs = new Map();

function getCronExpression(intervalInHours) {
  const hours = parseInt(intervalInHours, 10);
  if (isNaN(hours) || hours <= 0 || hours >= 24) {
    return '0 * * * *'; // Default to every hour
  }
  return `0 */${hours} * * *`;
}

function rescheduleJobs(schedulerConfig) {
  logger.info('🔄 Updating scheduled cron configurations from database...');

  // Stop all active cron jobs first
  for (const [name, job] of activeCronJobs) {
    job.stop();
    logger.info(`Stopped cron schedule: ${name}`);
  }
  activeCronJobs.clear();

  // Evaluate dynamic schedule rules
  const isActiveDeals = schedulerConfig.isActiveDealsPeriod === true || schedulerConfig.isActiveDealsPeriod === 'true';
  const bulkInterval = isActiveDeals ? 1 : (schedulerConfig.bulkUpdatesInterval || 3);
  const botInterval = isActiveDeals ? 1 : (schedulerConfig.telegramBotInterval || 3);
  const favoritesInterval = schedulerConfig.favoritesInterval || 1; // Always every hour
  const dbInterval = schedulerConfig.dbUpdatesInterval || 2;
  const bannersInterval = schedulerConfig.bannersInterval || 4;
  const dealsTrackingInterval = schedulerConfig.dealsTrackingInterval || 2; // Default 2 hours
  const couponsInterval = schedulerConfig.couponsInterval || 2; // Default 2 hours

  logger.info(`Schedules Updated - Active Deals Mode: ${isActiveDeals}`);
  logger.info(`Intervals - Bulk: ${bulkInterval}h, Bot: ${botInterval}h, Favorites: ${favoritesInterval}h, DB Updates: ${dbInterval}h, Banners: ${bannersInterval}h, Deal Tracker: ${dealsTrackingInterval}h, Coupons: ${couponsInterval}h`);

  const triggerLocalJob = async (jobName, commandLine, lockTtlMs = 600000) => {
    // Distributed Cron Lock using Firebase RTDB transaction
    const lockKey = jobName.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const lockRef = db.ref(`cron_locks/${lockKey}`);
    const now = Date.now();
    let lockAcquired = false;

    try {
      const txnRes = await lockRef.transaction((current) => {
        if (current && current.lockedUntil && current.lockedUntil > now) {
          return undefined; // Job is locked / ran by peer daemon
        }
        return {
          lockedBy: instanceId,
          lockedHost: os.hostname(),
          lockedAt: new Date().toISOString(),
          lockedUntil: now + lockTtlMs
        };
      });
      lockAcquired = txnRes.committed;
    } catch (e) {
      logger.warn(`Distributed lock check error for "${jobName}": ${e.message}`);
    }

    if (!lockAcquired) {
      logger.info(`⏭️ [CRON REDUNDANCY] "${jobName}" is already executed/locked by peer daemon instance. Skipping duplicate run on ${os.hostname()}.`);
      return;
    }

    logger.info(`⏰ Triggering scheduled cron job: "${jobName}" (Lock acquired by ${instanceId})`);
    db.ref(`scheduledTasks/${lockKey}`).update({
      status: 'running',
      claimedBy: instanceId,
      claimedType: daemonType,
      claimedAt: now
    }).catch(() => {});

    exec(commandLine, { cwd: path.join(__dirname, '../'), maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
      const durationMs = Date.now() - now;
      db.ref(`scheduledTasks/${lockKey}`).update({
        status: 'idle',
        lastRunAt: Date.now(),
        lastRunBy: instanceId,
        lastRunType: daemonType,
        lastDurationMs: durationMs,
        lastSuccess: !error,
        lastError: error ? error.message : null,
        nextRunAt: Date.now() + lockTtlMs
      }).catch(() => {});

      markExecutionFresh({
        db,
        keys: [lockKey],
        runnerType: daemonType,
        success: !error,
        meta: { durationMs, instanceId }
      }).catch(() => {});

      if (error) {
        logger.error(`Cron job "${jobName}" execution failed:`, error.message);
        return;
      }
      logger.info(`Cron job "${jobName}" completed successfully.`);
    });
  };

  // 0. Slot & Deal Web Notifier sweep (runs every 15 minutes; zero Chrome needed, idempotent per IST day)
  if (runnerRole === 'all' || runnerRole === 'promoCards' || runnerRole === 'bot') {
    const slotCronExpr = schedulerConfig.slotDealsCron || '*/15 * * * *';
    const job = cron.schedule(slotCronExpr, () => {
      triggerLocalJob('Slot & Deal Web Notifier', 'node actions/slot-deals-runner.js --slot=all --check-platforms');
    });
    activeCronJobs.set('slotDealsNotifier', job);
    logger.info(`[Slot & Deal Web Notifier] scheduled on cron: "${slotCronExpr}"`);
  }

  // 1. Bulk updates scheduler (Role: bulk)
  if (runnerRole === 'all' || runnerRole === 'bulk') {
    const cronExpr = getCronExpression(bulkInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Bulk Updates', 'node scripts/runBatchProducts.js website');
    });
    activeCronJobs.set('bulk', job);
    logger.info(`[Bulk Updates] scheduled on cron: "${cronExpr}"`);
  }

  // 2. Telegram bot scheduler (Role: bot)
  if (runnerRole === 'all' || runnerRole === 'bot') {
    const cronExpr = getCronExpression(botInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Telegram Bot Processing', 'node run_telegram_bot.js');
    });
    activeCronJobs.set('bot', job);
    logger.info(`[Telegram Bot] scheduled on cron: "${cronExpr}"`);
  }

  // 3. Favorites scheduler (Role: favorites)
  if (runnerRole === 'all' || runnerRole === 'favorites') {
    const cronExpr = getCronExpression(favoritesInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Favorites Service', 'node scripts/runFavoritesService.js');
    });
    activeCronJobs.set('favorites', job);
    logger.info(`[Favorites Service] scheduled on cron: "${cronExpr}"`);
  }

  // 4. DB updates scheduler (Role: db)
  if (runnerRole === 'all' || runnerRole === 'db') {
    const cronExpr = getCronExpression(dbInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Stale DB Updates', 'node scripts/updateStaleProducts.js');
    });
    activeCronJobs.set('db', job);
    logger.info(`[Stale DB Updates] scheduled on cron: "${cronExpr}"`);
  }

  // 5. Banners scheduler (Role: banners)
  if (runnerRole === 'all' || runnerRole === 'banners') {
    const cronExpr = getCronExpression(bannersInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Banners Extraction', 'node scripts/automateBannerExtraction.js');
    });
    activeCronJobs.set('banners', job);
    logger.info(`[Banners Extraction] scheduled on cron: "${cronExpr}"`);
  }

  // 6. Active Deals Tracker scheduler (Role: all or dealsTracking)
  if (runnerRole === 'all' || runnerRole === 'dealsTracking') {
    const cronExpr = getCronExpression(dealsTrackingInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Active Deals Tracking', 'node scripts/scrapeLiveDeals.js');
    });
    activeCronJobs.set('dealsTracking', job);
    logger.info(`[Active Deals Tracking] scheduled on cron: "${cronExpr}"`);
  }

  // 7. Amazon Promotional Cards scheduler (Role: all or promoCards)
  if (runnerRole === 'all' || runnerRole === 'promoCards') {
    const promoCardsInterval = schedulerConfig.promoCardsInterval || 1; // Default 1 hour
    const cronExpr = getCronExpression(promoCardsInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Amazon Promo Cards Extraction', 'node actions/amazon-promo-cards-runner.js');
    });
    activeCronJobs.set('promoCards', job);
    logger.info(`[Amazon Promo Cards Extraction] scheduled on cron: "${cronExpr}"`);
  }

  // 8. Coupons Extraction scheduler (Role: all or coupons)
  if (runnerRole === 'all' || runnerRole === 'coupons') {
    const cronExpr = getCronExpression(couponsInterval);
    const job = cron.schedule(cronExpr, () => {
      triggerLocalJob('Coupons Extraction', 'node actions/coupons-runner.js --direct');
    });
    activeCronJobs.set('coupons', job);
    logger.info(`[Coupons Extraction] scheduled on cron: "${cronExpr}"`);
  }
}

/**
 * Initializes listeners for dynamic scheduling config
 */
function startConfigListener() {
  logger.info('🚀 Setting up Firebase configuration listener for dynamic scheduling...');
  
  configRef.on('value', (snapshot) => {
    const configData = snapshot.val() || {};
    
    // Set default config if empty
    if (Object.keys(configData).length === 0) {
      logger.info('Firebase schedulerConfig is empty. Writing default configurations...');
      const defaults = {
        bulkUpdatesInterval: 3,
        telegramBotInterval: 3,
        favoritesInterval: 1,
        dbUpdatesInterval: 2,
        bannersInterval: 4,
        dealsTrackingInterval: 2,
        couponsInterval: 2,
        isActiveDealsPeriod: false,
        updatedAt: new Date().toISOString()
      };
      configRef.set(defaults);
      rescheduleJobs(defaults);
    } else {
      rescheduleJobs(configData);
    }
  });
}

function startHeartbeat() {
  logger.info(`💖 Starting [${daemonType.toUpperCase()}] daemon heartbeat updater (${instanceId})...`);
  let instanceDisconnectSetup = false;
  
  const writeHeartbeat = async () => {
    try {
      const caps = await probeDeviceCapabilities();
      const hbData = {
        timestamp: new Date().toISOString(),
        role: runnerRole,
        type: daemonType,
        status: 'active',
        pid: process.pid,
        platform: os.platform(),
        hostname: os.hostname(),
        instanceId,
        uptimeSeconds: Math.round(process.uptime()),
        capabilities: {
          chrome9222: caps.chrome9222,
          chrome9223: caps.chrome9223,
          dealsWhatsApp: caps.dealsWhatsApp,
          stocksWhatsApp: caps.stocksWhatsApp,
          chromePort: caps.chromePort,
          whatsapp: caps.dealsWhatsApp || caps.stocksWhatsApp
        },
        memoryUsage: {
          rss: Math.round(process.memoryUsage().rss / (1024 * 1024)) + ' MB',
          heapTotal: Math.round(process.memoryUsage().heapTotal / (1024 * 1024)) + ' MB',
          heapUsed: Math.round(process.memoryUsage().heapUsed / (1024 * 1024)) + ' MB'
        }
      };

      // 1. Multi-device instance registry: daemons/instances/${instanceId}
      const instanceRef = db.ref(`daemons/instances/${instanceId}`);
      await instanceRef.set({
        ...hbData,
        lastPing: Date.now()
      });

      if (!instanceDisconnectSetup) {
        instanceDisconnectSetup = true;
        instanceRef.onDisconnect().update({
          status: 'disconnected',
          disconnectedAt: new Date().toISOString()
        });
      }

      // 2. Write to specific daemon path: daemons/oracle or daemons/local
      await db.ref(`daemons/${daemonType}`).set(hbData);
      // 3. Also write to dedicated role-specific heartbeat key
      await db.ref(daemonType === 'oracle' ? 'oracleHeartbeat' : 'localHeartbeat').set(hbData);
      // 4. Keep legacy heartbeat key updated for backwards compatibility
      await db.ref('daemonHeartbeat').set(hbData);

      logger.info(`💖 [${daemonType.toUpperCase()}] Daemon heartbeat successfully updated in Firebase (${instanceId}).`);
    } catch (e) {
      logger.warn(`Failed to write [${daemonType}] daemon heartbeat to Firebase`, { error: e.message });
    }
  };

  // Run immediately on start
  writeHeartbeat();
  // Schedule to run every 20 seconds
  setInterval(writeHeartbeat, 20000);
}

async function selfHealStaleExecution(isBoot = false) {
  try {
    const currentRef = db.ref('executionTracking/current');
    const snapshot = await currentRef.once('value');
    const current = snapshot.val();
    if (current && current.status === 'running') {
      let shouldHeal = false;
      let reason = '';
      let notes = '';

      if (isBoot) {
        shouldHeal = true;
        reason = 'previous boot';
        notes = 'Execution was interrupted and aborted due to daemon reboot / host server restart.';
      } else {
        const lastUpdate = new Date(current.lastUpdate || current.startTime).getTime();
        const diffMs = Date.now() - lastUpdate;
        const minutesSinceLastUpdate = diffMs / (1000 * 60);
        // Stuck if running for > 22 minutes without progress updates
        if (minutesSinceLastUpdate > 22) {
          shouldHeal = true;
          reason = `inactivity (${Math.round(minutesSinceLastUpdate)} minutes)`;
          notes = `Execution was automatically marked as failed by daemon watchdog due to inactivity (${Math.round(minutesSinceLastUpdate)} minutes without progress updates).`;
        }
      }

      if (shouldHeal) {
        logger.info(`🧹 [SELF-HEAL] Found stale/hung running execution (${current.id || 'unknown'}) from ${reason}. Marking as failed...`);
        const summary = {
          ...current,
          status: 'failed',
          endedAt: new Date().toISOString(),
          notes
        };
        await currentRef.set(summary);
        
        // Also write to execution history!
        await db.ref('executionTracking/history').child(current.id || `stale_${Date.now()}`).set(summary);
      }
    }
  } catch (err) {
    logger.warn('Failed to self-heal stale running execution node:', { error: err.message });
  }
}

function cleanupStaleTempProfiles() {
  try {
    const tempDir = os.tmpdir();
    const files = fs.readdirSync(tempDir);
    const now = Date.now();
    let cleaned = 0;
    for (const file of files) {
      if (file.startsWith('scoped_dir') || file.startsWith('chrome_')) {
        const fullPath = path.join(tempDir, file);
        try {
          const stat = fs.statSync(fullPath);
          if (now - stat.mtimeMs > 60 * 60 * 1000) { // older than 1 hour
            fs.rmSync(fullPath, { recursive: true, force: true });
            cleaned++;
          }
        } catch (_) {}
      }
    }
    if (cleaned > 0) {
      logger.info(`🧹 Cleaned up ${cleaned} stale temp browser profile directories from ${tempDir}`);
    }
  } catch (err) {
    logger.warn('Temp directory cleanup warning:', err.message);
  }
}

function cleanupOrphanedBrowsers() {
  if (isAnyDaemonCommandRunning) return;
  if (process.platform === 'linux' && daemonType === 'oracle') {
    try {
      exec('killall -9 chrome chromium chromedriver 2>/dev/null || true');
    } catch (_) {}
  }
}

let schedulerPollerInterval = null;

/**
 * Initializes and continuously polls the centralized /scheduledTasks node in Firebase RTDB.
 * Enforces multi-tier priority: Local (0m delay) -> GitHub Actions (3m delay) -> Oracle VM (6m failover).
 */
function startDistributedScheduler() {
  logger.info(`📅 Initializing Distributed Failover Scheduler for [${daemonType.toUpperCase()}]...`);
  initializeScheduledTasks(db);

  let isCheckingScheduledTasks = false;
  // Local polls every 20 seconds, Oracle polls every 30 seconds
  const pollIntervalMs = daemonType === 'local' ? 20000 : 30000;

  schedulerPollerInterval = setInterval(async () => {
    if (isCheckingScheduledTasks) return;
    isCheckingScheduledTasks = true;
    try {
      const caps = await probeDeviceCapabilities();
      const claimedTask = await checkAndClaimScheduledTask({
        db,
        daemonType,
        instanceId,
        capabilities: caps
      });

      if (claimedTask) {
        logger.info(`⚡ Running scheduled task "${claimedTask.name}" on [${daemonType.toUpperCase()}]...`);
        await executeTask(claimedTask, {
          db,
          instanceId,
          daemonType,
          projectRoot: path.join(__dirname, '../')
        });
      } else if (daemonType === 'local' && !isAnyDaemonCommandRunning && runnerRole === 'all') {
        // Safe idle micro-batch (ascending oldest -> newest product refresh)
        try {
          const idleUpdater = require('../services/idleAscendingProductUpdater');
          await idleUpdater.runMicroBatchIfIdle({
            db,
            isDaemonBusy: isAnyDaemonCommandRunning,
            isScheduledTaskActive: false
          });
        } catch (_) {}
      }
    } catch (schedErr) {
      logger.warn('Distributed scheduler poller warning:', schedErr.message);
    } finally {
      isCheckingScheduledTasks = false;
    }
  }, pollIntervalMs);
}

async function main() {
  cleanupStaleTempProfiles();
  await selfHealStaleExecution(true);
  startCommandListener();
  startConfigListener();
  startHeartbeat();
  startDistributedScheduler();
  
  // Continuously check for hung/stuck executions every 60 seconds
  setInterval(() => selfHealStaleExecution(false), 60000);
  // Periodically clean stale temp browser profiles every 30 minutes
  setInterval(cleanupStaleTempProfiles, 30 * 60 * 1000);
  // Auto-prune orphaned browser processes on Oracle cloud every 30 minutes when idle
  setInterval(cleanupOrphanedBrowsers, 30 * 60 * 1000);
}

// Start the daemon
main();

// Handle process termination gracefully
process.on('SIGINT', () => {
  logger.info('Stopping local daemon...');
  if (schedulerPollerInterval) clearInterval(schedulerPollerInterval);
  queueRef.off();
  configRef.off();
  for (const [name, job] of activeCronJobs) {
    job.stop();
  }
  process.exit(0);
});
