const admin = require('firebase-admin');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fetch = globalThis.fetch || require('node-fetch');
const config = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { portalNotificationDB } = require('../database/firebaseDB/portalNotificationDB');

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

const db = admin.database();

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

class DaemonWatchdogService {
  constructor() {
    this.checkIntervalMs = 45000; // Check every 45 seconds
    this.timer = null;
    this.lastState = 'unknown'; // 'online' | 'lagging' | 'offline'
    this.lastServerState = 'online'; // 'online' | 'offline'
    this.knownInstances = new Map(); // instanceId -> { state, lastPing, hostname, pid }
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
   * Rate-limited Telegram alert sender (debounces repeating alerts to max once every 10 mins)
   */
  async sendDebouncedTelegram(key, text, debounceMs = 600000) {
    const now = Date.now();
    const last = this.lastTelegramAlertTimes[key] || 0;
    if (now - last > debounceMs) {
      this.lastTelegramAlertTimes[key] = now;
      return await this.sendTelegram(text);
    }
    return false;
  }

  /**
   * Returns current Indian Standard Time (IST) Date parts
   */
  getISTDate() {
    const now = new Date();
    // IST is UTC + 5:30
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istTime = new Date(now.getTime() + (now.getTimezoneOffset() * 60 * 1000) + istOffset);
    return {
      hours: istTime.getHours(),
      minutes: istTime.getMinutes(),
      seconds: istTime.getSeconds(),
      timeString: istTime.toLocaleTimeString('en-IN', { hour12: true }),
      raw: istTime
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

      // Within 15 minutes before the slot (0 to 15 mins)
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
   * Main check evaluation
   */
  async performCheck() {
    try {
      // 1. Fetch Local Daemon Heartbeat from Firebase RTDB
      const heartbeatSnap = await db.ref('daemons/local').once('value');
      const heartbeat = heartbeatSnap.val();

      const now = Date.now();
      let heartbeatAgeMs = Infinity;
      let isDaemonAlive = false;

      if (heartbeat && heartbeat.timestamp) {
        const hbTime = new Date(heartbeat.timestamp).getTime();
        if (!isNaN(hbTime)) {
          heartbeatAgeMs = now - hbTime;
          isDaemonAlive = heartbeatAgeMs < 150000; // < 2.5 minutes is considered alive
        }
      }

      // 2. Fetch pending commands in commandsQueue to detect stuck/lagging state
      let pendingCount = 0;
      let oldestPendingAgeMs = 0;
      try {
        const queueSnap = await db.ref('commandsQueue')
          .orderByChild('status')
          .equalTo('pending')
          .limitToFirst(20)
          .once('value');
        const queueData = queueSnap.val() || {};
        const pendingItems = Object.values(queueData);
        pendingCount = pendingItems.length;

        for (const item of pendingItems) {
          if (item.timestamp) {
            const age = now - new Date(item.timestamp).getTime();
            if (age > oldestPendingAgeMs) {
              oldestPendingAgeMs = age;
            }
          }
        }
      } catch (qErr) {
        logger.warn('Error querying commandsQueue for lag:', qErr.message);
      }

      // 3. Determine Current Health State
      let currentState = 'online';
      const ageSec = Math.round(heartbeatAgeMs / 1000);

      if (!isDaemonAlive) {
        currentState = 'offline';
      } else if (oldestPendingAgeMs > 180000 || ageSec > 90) {
        // Pending commands waiting > 3 mins or heartbeat delayed > 90s
        currentState = 'lagging';
      }

      // 4. Check Upcoming Sale Slot Window
      const slotInfo = this.checkSaleSlotWindow();

      // 5. Handle State Transitions & Notifications

      // SCENARIO A: Daemon is OFFLINE
      if (currentState === 'offline') {
        const timeAgoStr = ageSec === Infinity ? 'Never' : `${Math.round(ageSec / 60)} min(s) ago`;
        
        // Slot warning if inside window
        let slotWarningText = '';
        if (slotInfo.inWindow) {
          slotWarningText = `\n⏰ *URGENT*: The *${slotInfo.slot.label}* starts in *${slotInfo.minutesUntil} min(s)* and REQUIRES localDaemon for dynamic Flipkart extraction & WhatsApp broadcasts!`;
        }

        const alertMsg = `🚨 *[DealsOptimised Alert]* localDaemon is *OFFLINE / NOT RUNNING*!\n• Last Heartbeat: ${timeAgoStr}\n• Dependent tasks halted: Flipkart live price scraping, SEO extractions, WhatsApp deal notifications.${slotWarningText}\n\n👉 *Action required*: Please run \`node scripts/localDaemon.js --role all\` on your machine.`;

        // Dispatch debounced Telegram alert
        await this.sendDebouncedTelegram('daemon_offline', alertMsg, slotInfo.inWindow ? 300000 : 600000);

        // Record in Firebase RTDB /portal_notifications (persisted & synced to laptops & mobile)
        const notifId = 'daemon_offline_alert';
        await portalNotificationDB.addNotification({
          id: notifId,
          type: 'error',
          title: 'localDaemon is Offline',
          message: `Local daemon is not running! Last heartbeat: ${timeAgoStr}. Dependent tasks (3 PM / 5 PM sale slots, WhatsApp broadcasting, Flipkart dynamic pricing) are paused.${slotInfo.inWindow ? ` [Urgent: ${slotInfo.slot.label} in ${slotInfo.minutesUntil}m]` : ''}`,
          source: 'Daemon Watchdog',
          page: 'Dashboard',
          target: 'local_daemon',
          meta: { ageSec, slotInfo, pendingCount }
        });
        this.activeWarningNotificationId = notifId;

      // SCENARIO B: Daemon is LAGGING / STUCK
      } else if (currentState === 'lagging') {
        const lagSec = Math.round(oldestPendingAgeMs / 1000);
        const alertMsg = `⚠️ *[DealsOptimised Alert]* localDaemon is *LAGGING / STUCK*!\n• Heartbeat: ${ageSec}s ago\n• Pending queue items: ${pendingCount} (oldest waiting ${lagSec}s)\n• Platform tasks may be delayed.`;

        await this.sendDebouncedTelegram('daemon_lagging', alertMsg, 600000);

        await portalNotificationDB.addNotification({
          id: 'daemon_lag_warning',
          type: 'warning',
          title: 'localDaemon Lagging',
          message: `Local daemon heartbeat or command processing is lagging (${pendingCount} queued tasks, oldest waiting ${lagSec}s).`,
          source: 'Daemon Watchdog',
          page: 'Dashboard',
          target: 'local_daemon',
          meta: { ageSec, pendingCount, lagSec }
        });

      // SCENARIO C: Daemon is ONLINE & HEALTHY
      } else {
        // If it was previously offline or lagging, notify recovery
        if (this.lastState === 'offline' || this.lastState === 'lagging') {
          const recoveryMsg = `✅ *[DealsOptimised Resolved]* localDaemon is back *ONLINE & HEALTHY*!\n• Heartbeat synced: ${ageSec}s ago\n• All scheduled tasks and distributed commands resumed.`;
          await this.sendTelegram(recoveryMsg);

          // Resolve previous error notifications
          if (this.activeWarningNotificationId) {
            await portalNotificationDB.resolveNotification(this.activeWarningNotificationId);
            this.activeWarningNotificationId = null;
          }
          await portalNotificationDB.resolveNotification('daemon_offline_alert');
          await portalNotificationDB.resolveNotification('daemon_lag_warning');

          // Add a positive recovery notification
          await portalNotificationDB.addNotification({
            id: `daemon_recovered_${Date.now()}`,
            type: 'success',
            title: 'localDaemon Connected',
            message: 'Local daemon is running normally and connected to Chrome port 9222. All dependent tasks are active.',
            source: 'Daemon Watchdog',
            page: 'Dashboard',
            target: 'local_daemon',
            meta: { ageSec }
          });
        }

        // Also check if upcoming slot notification is needed (informational sync)
        if (slotInfo.inWindow && this.lastSlotAlerted !== slotInfo.slot.label) {
          this.lastSlotAlerted = slotInfo.slot.label;
          await portalNotificationDB.addNotification({
            id: `slot_ready_${slotInfo.slot.hour}`,
            type: 'info',
            title: `Ready for ${slotInfo.slot.label}`,
            message: `${slotInfo.slot.label} starts in ${slotInfo.minutesUntil} min(s). localDaemon is active and ready on Chrome Port 9222.`,
            source: 'Slot Scheduler',
            page: 'Dashboard',
            target: 'slot',
            meta: { slotInfo }
          });
        }
      }

      this.lastState = currentState;

      // 6. Multi-Device Instance Crash & Self-Healing Detection
      try {
        const instancesSnap = await db.ref('daemons/instances').once('value');
        const instances = instancesSnap.val() || {};
        const activeCount = Object.values(instances).filter(i => i && i.status === 'active' && (now - (i.lastPing || 0) < 60000)).length;

        for (const [instId, inst] of Object.entries(instances)) {
          if (!inst) continue;
          const prev = this.knownInstances.get(instId);
          const instAgeMs = now - (inst.lastPing || new Date(inst.timestamp || 0).getTime());
          const isInstAlive = inst.status === 'active' && instAgeMs < 90000;

          if (!prev) {
            this.knownInstances.set(instId, {
              state: isInstAlive ? 'online' : 'crashed',
              hostname: inst.hostname || 'unknown',
              pid: inst.pid
            });
            if (isInstAlive) {
              logger.info(`Detected local daemon instance online: ${instId} on ${inst.hostname}`);
            }
          } else {
            // Detected crash / stoppage
            if (!isInstAlive && prev.state === 'online') {
              prev.state = 'crashed';
              const crashMsg = `⚠️ *[DealsOptimised Alert]* Local Daemon *STOPPED / CRASHED*!\n• Host: *${inst.hostname || 'Device'}*\n• Instance: \`${instId}\` (PID ${inst.pid || '?'})\n• Last Ping: ${Math.round(instAgeMs / 1000)}s ago\n• Auto-healing: ${activeCount} peer daemon(s) online.`;
              await this.sendDebouncedTelegram(`crash_${instId}`, crashMsg, 300000);
            } else if (isInstAlive && prev.state === 'crashed') {
              // Self-healed / recovered
              prev.state = 'online';
              const recoverMsg = `✅ *[DealsOptimised Self-Healed]* Local Daemon *RECOVERED*!\n• Host: *${inst.hostname || 'Device'}*\n• Instance: \`${instId}\` (PID ${inst.pid || '?'})\n• Status: Back online and processing tasks.`;
              await this.sendTelegram(recoverMsg);
            }
          }
        }
      } catch (instErr) {
        logger.warn('Error evaluating multi-device instances health:', instErr.message);
      }

      // 7. API Server Health Check (Port 3003)
      try {
        const srvRes = await fetch('http://127.0.0.1:3003/health', { timeout: 3000 });
        if (srvRes.ok) {
          if (this.lastServerState === 'offline') {
            this.lastServerState = 'online';
            await this.sendTelegram(`✅ *[DealsOptimised Self-Healed]* API Server (Port 3003) is back *ONLINE*!`);
          }
        } else {
          if (this.lastServerState === 'online') {
            this.lastServerState = 'offline';
            await this.sendDebouncedTelegram('server_offline', `🚨 *[DealsOptimised Alert]* API Server (Port 3003) is *DOWN* or non-responsive! (Status: ${srvRes.status})`, 300000);
          }
        }
      } catch (_) {
        if (this.lastServerState === 'online') {
          this.lastServerState = 'offline';
          await this.sendDebouncedTelegram('server_offline', `🚨 *[DealsOptimised Alert]* API Server (Port 3003) is *DOWN* or unreachable!`, 300000);
        }
      }

      return {
        success: true,
        state: currentState,
        heartbeatAgeSec: ageSec,
        pendingCount,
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
    logger.info(`Starting autonomous DaemonWatchdogService (evaluating every ${this.checkIntervalMs / 1000}s)...`);
    
    // Initial check after 3 seconds
    setTimeout(() => {
      this.performCheck().catch(e => logger.warn('Initial watchdog check error:', e.message));
    }, 3000);

    this.timer = setInterval(() => {
      this.performCheck().catch(e => logger.warn('Periodic watchdog check error:', e.message));
    }, this.checkIntervalMs);
  }

  /**
   * Stops the watchdog timer
   */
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
    const heartbeatSnap = await db.ref('daemons/local').once('value');
    const heartbeat = heartbeatSnap.val() || {};
    const now = Date.now();
    const hbTime = heartbeat.timestamp ? new Date(heartbeat.timestamp).getTime() : 0;
    const ageSec = hbTime > 0 ? Math.round((now - hbTime) / 1000) : null;
    const isAlive = ageSec !== null && ageSec < 150;

    const slotInfo = this.checkSaleSlotWindow();

    return {
      status: isAlive ? (ageSec > 90 ? 'lagging' : 'online') : 'offline',
      heartbeatAgeSec: ageSec,
      daemonDetails: heartbeat,
      chromePort: 9222,
      stocksChromePort: 9223,
      upcomingSlot: slotInfo,
      dependentFeatures: [
        {
          name: 'Flipkart Dynamic Price & React Scraping',
          dependency: 'Requires localDaemon + Chrome 9222 (bypasses static HTML rendering limitations)',
          status: isAlive ? 'operational' : 'halted'
        },
        {
          name: 'SEO Extractions & Merchant Anti-Bot (Ajio/Myntra)',
          dependency: 'Requires localDaemon residential IP / local Chrome session (bypasses Akamai 403 on cloud)',
          status: isAlive ? 'operational' : 'halted'
        },
        {
          name: 'WhatsApp Channel Deals Broadcast',
          dependency: 'Requires authenticated Web WhatsApp session running in local Chrome profile on Port 9222',
          status: isAlive ? 'operational' : 'halted'
        },
        {
          name: 'Sale Slot Probes (12PM, 3PM, 5PM, 8PM, 9PM)',
          dependency: 'Platform deal probe and automated promo slot notifications driven by localDaemon cron',
          status: isAlive ? 'operational' : 'halted'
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
