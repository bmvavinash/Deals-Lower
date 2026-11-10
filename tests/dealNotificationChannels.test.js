'use strict';

/**
 * Automated verification suite for Deal Notification Channels & Multi-Slot Pipeline.
 * Validates:
 * 1. Slot normalization & "other" named deals + IST date boundaries.
 * 2. Default channel gating (webPush & inAppGlobal enabled; telegramGeneralTopic & whatsappChannel disabled).
 * 3. Telegram General topic routing with message_thread_id when enabled.
 * 4. WhatsApp Channel validation, webhook delivery, & cloud queue fallback when enabled.
 * 5. Promo card eligibility filtering across 3pm, 5pm, 8pm, 9pm, and custom deals.
 * 6. Lazy-loading guarantee on server API route (512MB Render memory budget compliance).
 */

const assert = require('assert');
const path = require('path');

const dealSlotUtils = require('../utils/dealSlotUtils');

async function runTests() {
  let passed = 0;
  const failures = [];

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`✅ PASS: ${name}`);
    } catch (err) {
      failures.push({ name, error: err });
      console.error(`❌ FAIL: ${name}\n   ${err.stack || err.message}`);
    }
  }

  // 1. dealSlotUtils tests
  await test('dealSlotUtils normalizes canonical slots, other clock slots, and named deals', () => {
    assert.strictEqual(dealSlotUtils.normalizeSlotName('3 PM Picks'), '3pm');
    assert.strictEqual(dealSlotUtils.normalizeSlotName('5pm'), '5pm');
    assert.strictEqual(dealSlotUtils.normalizeSlotName('7:00 PM'), '7pm');
    assert.strictEqual(dealSlotUtils.normalizeSlotName('4 PM Drops'), '4pm');
    assert.strictEqual(dealSlotUtils.normalizeSlotName('Lightning Deals'), null);
    assert.strictEqual(dealSlotUtils.normalizeSlotName('Lightning Deals', { allowOther: true }), 'lightning-deals');
    assert.strictEqual(dealSlotUtils.normalizeSlotName('auto', { allowOther: true }), null);
    assert.strictEqual(dealSlotUtils.normalizeSlotName('all', { allowOther: true }), null);
  });

  await test('dealSlotUtils enforces strict IST date validation for today deals & custom deals', () => {
    const today = '2026-11-10';
    assert.strictEqual(
      dealSlotUtils.isSlotDealValidForToday({ dealSlot: '5pm', dealDate: '2026-11-10' }, '5pm', today),
      true
    );
    assert.strictEqual(
      dealSlotUtils.isSlotDealValidForToday({ dealSlot: '5pm', dealDate: '2026-11-09' }, '5pm', today),
      false
    );
    assert.strictEqual(
      dealSlotUtils.isSlotDealValidForToday({ dealName: 'Lightning Deals', datetime: '2026-11-10T10:00:00.000Z' }, 'Lightning Deals', today),
      true
    );
    // Late UTC day that maps to next IST day (+05:30 -> 2026-11-10 00:30 IST)
    assert.strictEqual(
      dealSlotUtils.isSlotDealValidForToday({ dealName: 'Big Billion Days', datetime: '2026-11-09T19:00:00.000Z' }, 'Big Billion Days', today),
      true
    );
  });

  await test('dealSlotUtils detects other clock slots in text and URLs', () => {
    assert.strictEqual(
      dealSlotUtils.detectDealSlot({ url: 'https://www.amazon.in/events/7pm-deals', raw: {}, product: {} }),
      '7pm'
    );
    assert.strictEqual(
      dealSlotUtils.detectDealSlot({ url: '', raw: { badge: '3 PM Handpicked' }, product: {} }),
      '3pm'
    );
  });

  // 2. Stub Firebase and external notification transport services before requiring dispatcher/services
  const adminPath = require.resolve('firebase-admin');
  const bannerDbPath = require.resolve('../database/firebaseDB/bannerDB');
  const prodDealsDbPath = require.resolve('../database/firebaseDB/productDealsDB');
  const notifTrackDbPath = require.resolve('../database/firebaseDB/notificationTrackingDB');
  const webPushPath = require.resolve('../services/webPushService');
  const userFavPath = require.resolve('../database/firebaseDB/userFavoritesDB');

  require.cache[adminPath] = {
    id: adminPath,
    filename: adminPath,
    loaded: true,
    exports: {
      apps: [],
      credential: { cert: () => ({}) },
      initializeApp: () => ({ database: () => ({ ref: () => ({}) }) })
    }
  };
  require.cache[bannerDbPath] = {
    id: bannerDbPath,
    filename: bannerDbPath,
    loaded: true,
    exports: {}
  };
  require.cache[notifTrackDbPath] = {
    id: notifTrackDbPath,
    filename: notifTrackDbPath,
    loaded: true,
    exports: { notificationTrackingDB: {} }
  };
  require.cache[prodDealsDbPath] = {
    id: prodDealsDbPath,
    filename: prodDealsDbPath,
    loaded: true,
    exports: { productDealsDB: { dealsRef: null } }
  };

  const webPushCalls = [];
  const inAppCalls = [];
  let webPushMockOverride = null;

  require.cache[webPushPath] = {
    id: webPushPath,
    filename: webPushPath,
    loaded: true,
    exports: {
      broadcastWebPush: async (payload) => {
        if (typeof webPushMockOverride === 'function') {
          return await webPushMockOverride(payload);
        }
        webPushCalls.push(payload);
        return { success: true, count: 2, totalDevices: 3, sent: 2, failed: 0 };
      }
    }
  };

  require.cache[userFavPath] = {
    id: userFavPath,
    filename: userFavPath,
    loaded: true,
    exports: {
      userFavoritesDB: {
        addGlobalNotification: async (payload) => {
          inAppCalls.push(payload);
          return true;
        }
      }
    }
  };

  const dispatcher = require('../services/dealNotificationDispatcher');
  const whatsappChannelService = require('../services/whatsappChannelService');
  const { isNotifiablePromoDealCard } = require('../services/saleLiveNotificationService');
  const { checkAndNotifySlotDeals } = require('../services/slotDealsNotificationService');

  await test('default config enables webPush & inAppGlobal and gates Telegram general & WhatsApp channel', async () => {
    const cfg = await dispatcher.getDealNotificationChannelsConfig(null);
    assert.strictEqual(cfg.webPush.enabled, true);
    assert.strictEqual(cfg.inAppGlobal.enabled, true);
    assert.strictEqual(cfg.telegramGeneralTopic.enabled, false);
    assert.strictEqual(cfg.telegramGeneralTopic.topicKey, 'general');
    assert.strictEqual(cfg.whatsappChannel.enabled, false);
  });

  await test('dispatchDealNotifications triggers webPush + inApp now and skips Telegram/WhatsApp while disabled', async () => {
    webPushCalls.length = 0;
    inAppCalls.length = 0;

    const res = await dispatcher.dispatchDealNotifications({
      webPush: { title: '🔥 3 PM Picks LIVE!', body: 'Top deals now live', link: 'https://lowerdeal.com/sale/3pm' },
      inApp: { title: '🔥 3 PM Picks LIVE!', message: 'Tap to view deals', link: '/sale/3pm' },
      telegram: { text: '3 PM Picks Live!' },
      whatsapp: { title: '3 PM Picks Live!', body: 'Tap to browse deals' }
    }, null);

    assert.strictEqual(res.success, true);
    assert.strictEqual(webPushCalls.length, 1);
    assert.strictEqual(inAppCalls.length, 1);
    assert.strictEqual(res.webPush.sent, 2);
    assert.strictEqual(res.inAppSuccess, true);
    assert.strictEqual(res.telegram.skipped, true);
    assert.strictEqual(res.telegram.reason, 'disabled_pending_config');
    assert.strictEqual(res.whatsapp.skipped, true);
    assert.strictEqual(res.whatsapp.reason, 'disabled_pending_config');
  });

  await test('dispatchDealNotifications routes to Telegram General topic with message_thread_id when enabled', async () => {
    const origFetch = global.fetch;
    const origToken = process.env.DEALS_GLOBAL_BOT_KEY;
    const fetchRequests = [];
    process.env.DEALS_GLOBAL_BOT_KEY = 'test_bot_token_123';
    global.fetch = async (url, opts) => {
      fetchRequests.push({ url, body: JSON.parse(opts.body) });
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 999 } })
      };
    };

    try {
      const res = await dispatcher.dispatchDealNotifications({
        webPush: { title: '🔥 5 PM Deals LIVE!', body: 'Deals live', link: 'https://lowerdeal.com/sale/5pm' },
        inApp: { title: '🔥 5 PM Deals LIVE!', message: 'Deals live', link: '/sale/5pm' },
        telegram: { text: '*5 PM DEALS LIVE*', photoUrl: 'https://lowerdeal.com/img.jpg' },
        whatsapp: { title: '5 PM Deals' },
        channelOverrides: {
          telegramGeneralTopic: {
            enabled: true,
            chatId: '-1001888310864',
            threadId: 1
          }
        }
      }, null);

      assert.strictEqual(res.telegram.success, true);
      assert.strictEqual(res.telegram.threadId, 1);
      assert.strictEqual(fetchRequests.length, 1);
      assert(fetchRequests[0].url.includes('/sendPhoto'));
      assert.strictEqual(fetchRequests[0].body.chat_id, '-1001888310864');
      assert.strictEqual(fetchRequests[0].body.message_thread_id, 1);
    } finally {
      global.fetch = origFetch;
      if (origToken === undefined) delete process.env.DEALS_GLOBAL_BOT_KEY;
      else process.env.DEALS_GLOBAL_BOT_KEY = origToken;
    }
  });

  await test('WhatsApp channel dispatcher validates target and supports webhook + cloud queue when enabled', async () => {
    // Missing target check
    const missing = await whatsappChannelService.sendWhatsAppChannelAlert({
      text: 'Hello Deal',
      config: { enabled: true }
    });
    assert.strictEqual(missing.skipped, true);
    assert.strictEqual(missing.reason, 'missing_channel_target');

    // Webhook dispatch check
    const origFetch = global.fetch;
    const webhookHits = [];
    global.fetch = async (url, opts) => {
      webhookHits.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, text: async () => 'OK' };
    };

    try {
      const res = await dispatcher.dispatchDealNotifications({
        webPush: { title: 'Test', body: 'Test body' },
        inApp: { title: 'Test', message: 'Test msg' },
        telegram: { text: 'TG' },
        whatsapp: {
          title: '5 PM Deals Live',
          body: 'Top offers',
          link: 'https://lowerdeal.com/sale/5pm'
        },
        channelOverrides: {
          whatsappChannel: {
            enabled: true,
            channelId: '0029VaExampleChannel',
            webhookUrl: 'https://wa-gateway.example.com/send'
          }
        }
      }, null);

      assert.strictEqual(res.whatsapp.success, true);
      assert.strictEqual(res.whatsapp.mode, 'webhook');
      assert.strictEqual(webhookHits.length, 1);
      assert.strictEqual(webhookHits[0].body.channelId, '0029VaExampleChannel');
      assert(webhookHits[0].body.text.includes('5 PM Deals Live'));
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('WhatsApp nested channel resolution mirrors Telegram topics and delegates remote runs to local 9222 daemon', async () => {
    const nestedCfg = {
      enabled: true,
      debuggerPort: 9222,
      deals: {
        enabled: true,
        defaultChannel: 'general',
        channels: {
          general: { enabled: true, name: 'General Deals', channelUrl: 'https://web.whatsapp.com/channel/general123' },
          amazon: { enabled: true, name: 'Amazon Deals', channelUrl: 'https://web.whatsapp.com/channel/amz123' },
          flipkart: { enabled: true, name: 'Flipkart Deals', channelUrl: 'https://web.whatsapp.com/channel/fk123' }
        }
      },
      stocks: {
        enabled: true,
        defaultChannel: 'general',
        channels: {
          high_conviction: { enabled: true, name: 'High Conviction', channelUrl: 'https://web.whatsapp.com/channel/stk123' }
        }
      }
    };

    const amzDest = whatsappChannelService.resolveWhatsAppDestinations({ domain: 'deals', platform: 'amazon', slot: '3pm' }, nestedCfg);
    assert.strictEqual(amzDest.mode, 'local_9222');
    assert.strictEqual(amzDest.debuggerPort, 9222);
    assert.deepStrictEqual(amzDest.targets.map(t => t.key), ['amazon', 'general']);

    const stockDest = whatsappChannelService.resolveWhatsAppDestinations({ domain: 'stocks', topicKey: 'high_conviction' }, nestedCfg);
    assert.deepStrictEqual(stockDest.targets.map(t => t.key), ['high_conviction']);

    // Verify CI / GitHub Actions delegates to targetDaemon='local' in Firebase commandsQueue
    const origCI = process.env.CI;
    const origGH = process.env.GITHUB_ACTIONS;
    process.env.CI = 'true';
    process.env.GITHUB_ACTIONS = 'true';

    const writtenNodes = [];
    const pushedQueue = [];
    const mockDb = {
      ref: (p) => ({
        set: async (val) => { writtenNodes.push({ p, val }); },
        push: async (val) => { pushedQueue.push({ p, val }); }
      })
    };
    const origApps = require.cache[adminPath].exports.apps;
    require.cache[adminPath].exports.apps = [{ name: '[DEFAULT]', database: () => mockDb }];

    try {
      const queuedRes = await whatsappChannelService.sendWhatsAppChannelAlert({
        title: '3 PM Picks Live',
        body: 'Amazon 3PM picks live',
        domain: 'deals',
        platform: 'amazon',
        slot: '3pm',
        config: nestedCfg
      });

      assert.strictEqual(queuedRes.success, true);
      assert.strictEqual(queuedRes.queued, true);
      assert.strictEqual(queuedRes.targetDaemon, 'local');
      assert.strictEqual(queuedRes.debuggerPort, 9222);
      assert.strictEqual(pushedQueue.length, 1);
      assert.strictEqual(pushedQueue[0].val.targetDaemon, 'local');
      assert(pushedQueue[0].val.command.includes('sendWhatsappChannelAlert.js --jobId='));
    } finally {
      require.cache[adminPath].exports.apps = origApps;
      if (origCI === undefined) delete process.env.CI;
      else process.env.CI = origCI;
      if (origGH === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = origGH;
    }
  });

  await test('notification failures automatically alert @notifyavi Telegram channel', async () => {
    const origFetch = global.fetch;
    const origBotKey = process.env.TELEGRAM_ALERT_BOT_TOKEN;
    const alertCalls = [];
    process.env.TELEGRAM_ALERT_BOT_TOKEN = 'alert_token_123';
    global.fetch = async (url, opts) => {
      alertCalls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 777 } }) };
    };

    webPushMockOverride = async () => {
      throw new Error('Simulated WebPush VAPID Failure');
    };

    try {
      const res = await dispatcher.dispatchDealNotifications({
        webPush: { title: '🔥 5 PM Deals', body: 'Deals live' },
        inApp: { title: '🔥 5 PM Deals', message: 'Deals live', link: '/sale/5pm' },
        telegram: { text: '5 PM Deals' },
        whatsapp: { title: '5 PM Deals' }
      }, null);

      assert.strictEqual(res.failureAlertTriggered, true);
      assert.strictEqual(alertCalls.length, 1);
      assert.strictEqual(alertCalls[0].body.chat_id, '@notifyavi');
      assert(alertCalls[0].body.text.includes('NOTIFICATION FAILURE ALERT'));
      assert(alertCalls[0].body.text.includes('Simulated WebPush VAPID Failure'));
    } finally {
      webPushMockOverride = null;
      global.fetch = origFetch;
      if (origBotKey === undefined) delete process.env.TELEGRAM_ALERT_BOT_TOKEN;
      else process.env.TELEGRAM_ALERT_BOT_TOKEN = origBotKey;
    }
  });

  await test('checkAndNotifySlotDeals handles 3pm, 5pm, and custom "other" deals with Web Push only', async () => {
    const sampleDeals = [
      {
        title: 'Sony WH-1000XM5 Wireless Headphones',
        price: 24990,
        mrp: 34990,
        discount: '29',
        photo: 'https://m.media-amazon.com/images/I/test.jpg',
        dealDate: '2026-11-10'
      }
    ];

    for (const slotArg of ['3pm', '5pm', 'Lightning Deals']) {
      webPushCalls.length = 0;
      const res = await checkAndNotifySlotDeals({
        slot: slotArg,
        label: slotArg === 'Lightning Deals' ? 'Lightning Deals' : undefined,
        date: '2026-11-10',
        force: true,
        deals: sampleDeals
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.count, 1);
      assert.strictEqual(webPushCalls.length, 1);
      assert.strictEqual(res.telegram.skipped, true);
      assert.strictEqual(res.whatsapp.skipped, true);
    }
  });

  await test('isNotifiablePromoDealCard accepts timed/live/event deal cards and filters generic category tiles & expired cards', () => {
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'amazon_handpicked_promo', title: 'Handpicked Deals - 3 PM Picks', isActive: true }), true);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'flipkart_5pm_promo', title: '5 PM Deals', isActive: true }), true);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'amazon_8pm_promo', title: '8PM Deals Live Now', isActive: true }), true);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'sale_event', title: 'Great Indian Festival Drops', isActive: true }), true);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'amazon_promo_scraped_7', title: 'Under ₹299 Deals on dishwash', isActive: true }), false);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'amazon_promo_scraped_8', title: 'Lowest prices ever', priceBadge: 'Live Now', isActive: true }), false);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'amazon_promo_scraped_10', title: 'Starting ₹99 Festive wall makeover', isActive: true }), false);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'old_promo', title: '8PM Deals Live Now', isActive: false }), false);
    assert.strictEqual(isNotifiablePromoDealCard({ id: 'expired_promo', title: '3 PM Picks', isActive: true, isExpired: true }), false);
  });

  await test('notifications API route loads cleanly without eager selenium-webdriver import (512MB cloud compliance)', () => {
    // Clear any cached selenium-webdriver before requiring API route
    Object.keys(require.cache).forEach(k => {
      if (k.includes('selenium-webdriver') || k.includes('chromedriver')) delete require.cache[k];
    });
    const notificationsRouter = require(path.resolve(__dirname, '../server/api/routes/notifications'));
    assert.strictEqual(typeof notificationsRouter, 'function');
    const seleniumLoaded = Object.keys(require.cache).some(k => k.includes('selenium-webdriver'));
    assert.strictEqual(seleniumLoaded, false);
  });

  console.log(`\n📊 Test Summary: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runTests().catch(err => {
  console.error('Fatal test harness error:', err);
  process.exit(1);
});
