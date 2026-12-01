const admin = require('firebase-admin');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fetch = globalThis.fetch || require('node-fetch');
const config = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { portalNotificationDB } = require('../database/firebaseDB/portalNotificationDB');
const {
  getISTScheduleContext,
  tryAcquireAlertCooldown,
  DEFAULT_ALERT_COOLDOWN_MS,
  ORACLE_HEALTH_URL
} = require('./executionPriorityService');

const logger = getModuleLogger('daemonWatchdogService');

// Ensure Firebase Admin is initialized
if (!admin.apps.length) {
  const candidatePaths = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    path.join(os.homedir(), 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json'),
    path.join('C:', 'Users', 'anila', 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json')
  ].filter(Boolean);

  let serviceAccount = null;
  for (const cp of candidatePaths) {
    if (fs.existsSync(cp)) {
      try {
        serviceAccount = require(cp);
        break;
      } catch (_) {}
    }
  }

  if (serviceAccount) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: config.DATABASE_CONFIG?.DATABASE_URL || 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
    });
  }
}

const db = admin.apps.length ? admin.database() : null;

// Telegram credentials
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_ALERT_BOT_TOKEN || process.env.BOT_TOKEN || config.TelegramBotKey;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_ALERT_CHAT_ID || '@notifyavi';

// Sale slots in IST (hours and minutes)
const SALE_SLOTS_IST = [
  { hour: 12, minute: 0, label: '12:00 PM Midday Deals' },
  { hour: 15, minute: 0, label: '3:00 PM Flash Sale' },
  { hour: 17, minute: 0, label: '5:00 PM Twilight Deals' },
  { hour: 20, minute: 0, label: '8:00 PM Prime Evening Sale' },
  { hour: 21, minute: 0, label: '9:00 PM Night Flash Deals' }
];

const ONE_HOUR_MS = DEFAULT_ALERT_COOLDOWN_MS || 60 * 60 * 1000;

class DaemonWatchdogService {
  constructor() {
    this.checkIntervalMs = 60000; // Check every 60 seconds
    this.timer = null;
    this.lastState = 'unknown'; // 'online' | 'lagging' | 'offline' | 'night_expected_off'
    this.lastOracleState = 'unknown';
    this.lastServerState = 'online';
    this.knownInstances = new Map();
    this.lastTelegramAlertTimes = {};
    this.activeWarningNotificationId = null;
    this.lastSlotAlerted = null;
  }

  /**
   * Helper to dispatch Telegram message to @notifyavi
   */
  async sendTelegram(text) {
    try {
      const endpoint = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: text,
          parse_mode: 'Markdown'
        })
      });
      const data = await res.json();
      if (data.ok) {
        logger.info(`Telegram alert dispatched to ${TELEGRAM_CHAT_ID}`);
        return true;
      } else {
        logger.warn('Telegram alert API returned error:', data);
        return false;
      }
    } catch (err) {
      logger.error('Failed to send Telegram alert:', { error: err.message });
      return false;
    }
  }

  /**
   * Globally rate-limited Telegram alert sender across all servers (Render, Oracle, Local)
   * using Firebase RTDB `alerts_cooldown` atomic lock (default: 1 hour = 3600000ms).
   */
  async sendDebouncedTelegram(key, text, debounceMs = ONE_HOUR_MS) {
    const lock = await tryAcquireAlertCooldown(`watchdog_${key}`, debounceMs, {
      host: os.hostname(),
      source: process.env.RENDER ? 'render' : (os.platform() === 'linux' ? 'oracle' : 'local')
    });
    if (!lock.allowed) {
      return false;
    }
    this.lastTelegramAlertTimes[key] = Date.now();
    return await this.sendTelegram(text);
  }

  /**
   * Returns current Indian Standard Time (IST) Date parts safely via Intl API
   */
  getISTDate(windowOverride = null) {
    const ctx = getISTScheduleContext(new Date(), windowOverride);
    return {
      hours: ctx.hourIST,
      minutes: ctx.minuteIST,
      seconds: new Date().getSeconds(),
      timeString: ctx.timeStringIST,
      isDaytimeIST: ctx.isDaytimeIST,
      isNighttimeIST: ctx.isNighttimeIST,
      daytimeStartHour: ctx.daytimeStartHour,
      daytimeEndHour: ctx.daytimeEndHour
    };
  }

  /**
   * Finds the next sale slot and whether we are within the 15-minute preparation window
   */
  checkSaleSlotWindow() {
    const ist = this.getISTDate();
    const currentMins = ist.hours * 60 + ist.minutes;

    for (const slot of SALE_SLOTS_IST) {
      const slotMins = slot.hour * 60 + slot.minute;
      const diffMins = slotMins - currentMins;

      if (diffMins >= 0 && diffMins <= 15) {
        return {
          inWindow: true,
          minutesUntil: diffMins,
          slot
        };
      }
    }

    return { inWindow: false, minutesUntil: null, slot: null };
  }

  /**
   * Main check evaluation — IST schedule-aware & globally rate-limited (~1x/hour max)
   */
  async performCheck() {
    if (!db) return { success: false, error: 'Firebase not initialized' };

    try {
      // 1. Fetch Local & Oracle Daemon Heartbeats + Daytime window config from Firebase RTDB
      const [localSnap, oracleSnap, winSnap] = await Promise.all([
        db.ref('daemons/local').once('value'),
        db.ref('daemons/oracle').once('value'),
        db.ref('schedulerConfig/daytimeWindow').once('value').catch(() => null)
      ]);
      const localHb = localSnap.val();
      const oracleHb = oracleSnap.val();
      const ist = this.getISTDate(winSnap ? winSnap.val() : null);

      const now = Date.now();
      let localAgeMs = Infinity;
      let isLocalAlive = false;
      if (localHb && localHb.timestamp && localHb.status !== 'disconnected') {
        const hbTime = new Date(localHb.timestamp).getTime();
        if (!isNaN(hbTime)) {
          localAgeMs = now - hbTime;
          isLocalAlive = localAgeMs < 150000; // < 2.5 minutes
        }
      }

      let oracleAgeMs = Infinity;
      let isOracleAlive = false;
      if (oracleHb && oracleHb.timestamp && oracleHb.status !== 'disconnected') {
        const ohbTime = new Date(oracleHb.timestamp).getTime();
        if (!isNaN(ohbTime)) {
          oracleAgeMs = now - ohbTime;
          isOracleAlive = oracleAgeMs < 150000;
        }
      }

      // 2. Fetch pending commands in commandsQueue to detect genuinely overdue tasks (using createdAt || timestamp)
      let localPendingCount = 0;
      let oldestLocalPendingAgeMs = 0;
      let oraclePendingCount = 0;
      let oldestOraclePendingAgeMs = 0;

      try {
        const queueSnap = await db.ref('commandsQueue')
          .orderByChild('status')
          .equalTo('pending')
          .limitToFirst(25)
          .once('value');
        const queueData = queueSnap.val() || {};
        for (const item of Object.values(queueData)) {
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
      } catch (qErr) {
        logger.warn('Error querying commandsQueue for lag:', qErr.message);
      }

      // 3. Determine Current Health State respecting Daytime vs Nighttime IST
      const ageSec = Number.isFinite(localAgeMs) ? Math.round(localAgeMs / 1000) : Infinity;
      const oracleAgeSec = Number.isFinite(oracleAgeMs) ? Math.round(oracleAgeMs / 1000) : Infinity;
      const slotInfo = this.checkSaleSlotWindow();

      let currentState = 'online';
      if (!isLocalAlive) {
        currentState = ist.isDaytimeIST ? 'offline' : 'night_expected_off';
      } else if (oldestLocalPendingAgeMs > 180000 || ageSec > 95) {
        currentState = 'lagging';
      }

      // 4. Handle State Transitions & Notifications
      if (currentState === 'night_expected_off') {
        // Nighttime (22:00 - 08:00 IST): Local Daemon is intentionally off!
        // Zero @notifyavi spam; ensure Oracle Cloud is healthy instead.
        if (this.lastState !== 'night_expected_off') {
          await portalNotificationDB.resolveNotification('daemon_offline_alert').catch(() => {});
          await portalNotificationDB.resolveNotification('daemon_lag_warning').catch(() => {});
        }
      } else if (currentState === 'offline') {
        // Daytime IST (08:00 - 22:00 IST): Local Daemon is expected ON -> trigger AT MOST ONCE PER HOUR
        const timeAgoStr = ageSec === Infinity ? 'Never' : `${Math.round(ageSec / 60)} min(s) ago`;
        let slotWarningText = '';
        if (slotInfo.inWindow) {
          slotWarningText = `\n⏰ *Slot Window*: *${slotInfo.slot.label}* in *${slotInfo.minutesUntil} min(s)*.`;
        }

        const failoverNote = isOracleAlive
          ? '✅ Oracle Cloud VM is active and handling overdue/fallback tasks.'
          : '⚠️ Oracle Cloud VM also appears offline — falling back to Render / GitHub Actions.';

        const alertMsg = `⚠️ *[DealsOptimised Daytime Alert]* localDaemon is *OFFLINE / NOT RUNNING*\n• *IST Time:* ${ist.timeString}\n• *Last Heartbeat:* ${timeAgoStr}\n• *Failover:* ${failoverNote}${slotWarningText}\n\n👉 Run \`node scripts/localDaemon.js --role all\` if your laptop is on. _(Next reminder in 1 hour)_`;

        // Strict 1-hour global cooldown across all servers (3600000ms)
        await this.sendDebouncedTelegram('daytime_local_daemon_issue', alertMsg, ONE_HOUR_MS);

        await portalNotificationDB.addNotification({
          id: 'daemon_offline_alert',
          type: 'warning',
          title: 'localDaemon Offline (Oracle Failover Active)',
          message: `Local daemon is not running during daytime IST (${timeAgoStr}). Tasks auto-routed to ${isOracleAlive ? 'Oracle Cloud VM' : 'Render/GHA fallback'}.`,
          source: 'Daemon Watchdog',
          page: 'Dashboard',
          target: 'local_daemon',
          meta: { ageSec, slotInfo, pendingCount: localPendingCount, isOracleAlive }
        });
        this.activeWarningNotificationId = 'daemon_offline_alert';
      } else if (currentState === 'lagging') {
        // Local daemon is online but stalled / having issues during daytime or active session
        const lagSec = Math.round(oldestLocalPendingAgeMs / 1000);
        const alertMsg = `⚠️ *[DealsOptimised Alert]* localDaemon is *LAGGING / HAVING ISSUES*\n• *IST Time:* ${ist.timeString}\n• *Heartbeat:* ${ageSec}s ago\n• *Overdue Queue:* ${localPendingCount} item(s), oldest waiting ${lagSec}s\n• *Auto-Failover:* Overdue tasks will fail over to *Oracle Cloud VM*.\n_(Max 1 alert/hour)_`;

        // Strict 1-hour global cooldown
        await this.sendDebouncedTelegram('daytime_local_daemon_issue', alertMsg, ONE_HOUR_MS);

        await portalNotificationDB.addNotification({
          id: 'daemon_lag_warning',
          type: 'warning',
          title: 'localDaemon Lagging',
          message: `Local daemon heartbeat or command processing is lagging (${localPendingCount} queued tasks, oldest waiting ${lagSec}s).`,
          source: 'Daemon Watchdog',
          page: 'Dashboard',
          target: 'local_daemon',
          meta: { ageSec, pendingCount: localPendingCount, lagSec }
        });
      } else {
        // Local daemon is online and healthy
        if (this.lastState === 'offline' || this.lastState === 'lagging') {
          const recoveryMsg = `✅ *[DealsOptimised Resolved]* localDaemon is back *ONLINE & HEALTHY*!\n• *IST Time:* ${ist.timeString}\n• *Heartbeat:* ${ageSec}s ago\n• Priority 1 local execution resumed.`;
          await this.sendDebouncedTelegram('local_daemon_recovered', recoveryMsg, ONE_HOUR_MS);

          if (this.activeWarningNotificationId) {
            await portalNotificationDB.resolveNotification(this.activeWarningNotificationId).catch(() => {});
            this.activeWarningNotificationId = null;
          }
          await portalNotificationDB.resolveNotification('daemon_offline_alert').catch(() => {});
          await portalNotificationDB.resolveNotification('daemon_lag_warning').catch(() => {});

          await portalNotificationDB.addNotification({
            id: `daemon_recovered_${Date.now()}`,
            type: 'success',
            title: 'localDaemon Connected',
            message: 'Local daemon is running normally and processing Priority 1 tasks.',
            source: 'Daemon Watchdog',
            page: 'Dashboard',
            target: 'local_daemon',
            meta: { ageSec }
          });
        }

        if (slotInfo.inWindow && this.lastSlotAlerted !== slotInfo.slot.label) {
          this.lastSlotAlerted = slotInfo.slot.label;
          await portalNotificationDB.addNotification({
            id: `slot_ready_${slotInfo.slot.hour}`,
            type: 'info',
            title: `Ready for ${slotInfo.slot.label}`,
            message: `${slotInfo.slot.label} starts in ${slotInfo.minutesUntil} min(s). localDaemon is active.`,
            source: 'Slot Scheduler',
            page: 'Dashboard',
            target: 'slot',
            meta: { slotInfo }
          });
        }
      }

      this.lastState = currentState;

      // 5. Oracle Cloud 24x7 Health Check (Priority 1 at Night, Priority 2 Failover in Day)
      if (!isOracleAlive) {
        const oracleAgoStr = oracleAgeSec === Infinity ? 'Never' : `${Math.round(oracleAgeSec / 60)} min(s) ago`;
        const oracleMsg = `🚨 *[DealsOptimised Alert]* *Oracle Cloud Daemon* is *OFFLINE*!\n• *IST Time:* ${ist.timeString}\n• *Last Oracle Heartbeat:* ${oracleAgoStr}\n• *Fallback:* Using Render / GitHub Actions fallback.\n_(Max 1 alert/hour)_`;
        await this.sendDebouncedTelegram('oracle_daemon_issue', oracleMsg, ONE_HOUR_MS);
        this.lastOracleState = 'offline';
      } else {
        if (this.lastOracleState === 'offline') {
          await this.sendDebouncedTelegram(
            'oracle_daemon_recovered',
            `✅ *[DealsOptimised Resolved]* Oracle Cloud Daemon is back *ONLINE*! (${oracleAgeSec}s ago)`,
            ONE_HOUR_MS
          );
        }
        this.lastOracleState = 'online';
      }

      // 6. Clean up stale historical instance keys (>2 hours inactive) without firing PID crash spam
      try {
        const instancesSnap = await db.ref('daemons/instances').once('value');
        const instances = instancesSnap.val() || {};
        const staleRemovals = {};

        for (const [instId, inst] of Object.entries(instances)) {
          if (!inst) continue;
          const instPing = inst.lastPing || new Date(inst.timestamp || 0).getTime();
          const instAgeMs = now - instPing;

          // Prune zombie PID keys older than 2 hours
          if (instAgeMs > 2 * 60 * 60 * 1000) {
            staleRemovals[`daemons/instances/${instId}`] = null;
            continue;
          }

          const isOracleInst = inst.type === 'oracle' || instId.startsWith('oracle-');
          const prev = this.knownInstances.get(instId);
          const isInstAlive = inst.status === 'active' && instAgeMs < 150000;

          if (!prev) {
            this.knownInstances.set(instId, { state: isInstAlive ? 'online' : 'stopped' });
          } else if (!isInstAlive && prev.state === 'online') {
            prev.state = 'stopped';
            // Only send instance crash alert if it's Oracle OR if it's Daytime IST (never at night for local laptop!)
            if (isOracleInst || ist.isDaytimeIST) {
              const crashKey = isOracleInst ? 'oracle_daemon_issue' : 'daytime_local_daemon_issue';
              const crashMsg = `⚠️ *[DealsOptimised Alert]* ${isOracleInst ? 'Oracle' : 'Local'} Daemon *STOPPED / CRASHED*\n• Host: *${inst.hostname || 'Device'}* (\`${instId}\`)\n• Time: ${ist.timeString} IST\n_(Rate-limited: max 1 alert/hour)_`;
              await this.sendDebouncedTelegram(crashKey, crashMsg, ONE_HOUR_MS);
            }
          } else if (isInstAlive && prev.state === 'stopped') {
            prev.state = 'online';
          }
        }

        if (Object.keys(staleRemovals).length > 0) {
          await db.ref().update(staleRemovals).catch(() => {});
        }
      } catch (instErr) {
        logger.warn('Error evaluating multi-device instances health:', instErr.message);
      }

      // 7. Oracle API Health Check (avoid false Render self-ping port 3003 errors!)
      try {
        // Only check Oracle external health endpoint from local/Render watchdog (hourly debounced if down)
        if (os.platform() !== 'linux') {
          const srvRes = await fetch(ORACLE_HEALTH_URL, { signal: AbortSignal.timeout(4000) });
          if (srvRes.ok) {
            if (this.lastServerState === 'offline') {
              this.lastServerState = 'online';
              await this.sendDebouncedTelegram('oracle_api_recovered', `✅ *[DealsOptimised Self-Healed]* Oracle Cloud API (:3001) is back *ONLINE*!`, ONE_HOUR_MS);
            }
          } else if (this.lastServerState === 'online') {
            this.lastServerState = 'offline';
            await this.sendDebouncedTelegram('oracle_api_offline', `🚨 *[DealsOptimised Alert]* Oracle Cloud API (:3001) returned HTTP ${srvRes.status}. Falling back to Render.`, ONE_HOUR_MS);
          }
        }
      } catch (_) {
        if (this.lastServerState === 'online' && os.platform() !== 'linux') {
          this.lastServerState = 'offline';
          await this.sendDebouncedTelegram('oracle_api_offline', `🚨 *[DealsOptimised Alert]* Oracle Cloud API (:3001) is unreachable. Falling back to Render.`, ONE_HOUR_MS);
        }
      }

      return {
        success: true,
        state: currentState,
        istHour: ist.hours,
        isDaytimeIST: ist.isDaytimeIST,
        heartbeatAgeSec: ageSec,
        oracleAgeSec,
        pendingCount: localPendingCount,
        slotInfo
      };
    } catch (err) {
      logger.error('Error during watchdog check:', { error: err.message });
      return { success: false, error: err.message };
    }
  }

  /**
   * Starts autonomous periodic watchdog polling
   */
  start() {
    if (this.timer) return;
    logger.info(`Starting IST-schedule-aware DaemonWatchdogService (every ${this.checkIntervalMs / 1000}s, max 1 @notifyavi alert/hour)...`);

    setTimeout(() => {
      this.performCheck().catch(e => logger.warn('Initial watchdog check error:', e.message));
    }, 5000);

    this.timer = setInterval(() => {
      this.performCheck().catch(e => logger.warn('Periodic watchdog check error:', e.message));
    }, this.checkIntervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('DaemonWatchdogService stopped.');
    }
  }

  /**
   * Returns current watchdog diagnostic status for API
   */
  async getStatus() {
    const [localSnap, oracleSnap, winSnap] = db
      ? await Promise.all([
          db.ref('daemons/local').once('value'),
          db.ref('daemons/oracle').once('value'),
          db.ref('schedulerConfig/daytimeWindow').once('value').catch(() => null)
        ])
      : [null, null, null];

    const heartbeat = localSnap?.val() || {};
    const oracleHb = oracleSnap?.val() || {};
    const ist = this.getISTDate(winSnap ? winSnap.val() : null);

    const now = Date.now();
    const hbTime = heartbeat.timestamp ? new Date(heartbeat.timestamp).getTime() : 0;
    const ageSec = hbTime > 0 ? Math.round((now - hbTime) / 1000) : null;
    const isAlive = ageSec !== null && ageSec < 150;

    const oTime = oracleHb.timestamp ? new Date(oracleHb.timestamp).getTime() : 0;
    const oracleAgeSec = oTime > 0 ? Math.round((now - oTime) / 1000) : null;
    const isOracleAlive = oracleAgeSec !== null && oracleAgeSec < 150;

    const slotInfo = this.checkSaleSlotWindow();

    return {
      status: isAlive ? (ageSec > 95 ? 'lagging' : 'online') : (ist.isDaytimeIST ? 'offline' : 'night_expected_off'),
      istHour: ist.hours,
      isDaytimeIST: ist.isDaytimeIST,
      priorityOrder: ist.isDaytimeIST ? ['local', 'oracle', 'render'] : ['oracle', 'render'],
      heartbeatAgeSec: ageSec,
      oracleStatus: isOracleAlive ? 'online' : 'offline',
      oracleAgeSec,
      daemonDetails: heartbeat,
      oracleDetails: oracleHb,
      chromePort: 9222,
      stocksChromePort: 9223,
      upcomingSlot: slotInfo,
      dependentFeatures: [
        {
          name: 'Flipkart Dynamic Price & React Scraping',
          dependency: 'Priority: Local Daemon (Day) -> Oracle Cloud VM (Night/Failover) -> Render',
          status: (isAlive || isOracleAlive) ? 'operational' : 'halted'
        },
        {
          name: 'SEO Extractions & Merchant Anti-Bot (Ajio/Myntra)',
          dependency: 'Priority: Local Daemon residential IP -> Oracle Cloud VM -> GHA',
          status: (isAlive || isOracleAlive) ? 'operational' : 'halted'
        },
        {
          name: 'WhatsApp Channel Deals Broadcast',
          dependency: 'Requires authenticated Web WhatsApp session running in local Chrome profile on Port 9222',
          status: isAlive ? 'operational' : (ist.isDaytimeIST ? 'halted' : 'scheduled_off_night')
        },
        {
          name: 'Sale Slot Probes (12PM, 3PM, 5PM, 8PM, 9PM)',
          dependency: 'Automated slot & platform checks running on Local Daemon / Oracle / GitHub Actions',
          status: 'operational'
        }
      ]
    };
  }
}

const daemonWatchdogService = new DaemonWatchdogService();

module.exports = {
  daemonWatchdogService,
  DaemonWatchdogService
};
