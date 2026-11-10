'use strict';

/**
 * Unified Deal Notification Dispatcher
 *
 * Manages configurable channel routing for all deals (3pm, 5pm, 8pm, 9pm, or other deals):
 * - webPush:              Browser Web Push notifications (enabled by default now)
 * - inAppGlobal:          Global In-App bell notifications (enabled by default now)
 * - telegramGeneralTopic: Telegram supergroup General topic via message_thread_id (disabled until configured)
 * - whatsappChannel:      Nested WhatsApp Channels via local Chrome 9222 (disabled until configured)
 * - failureAlert:         Dispatches failure notifications to @notifyavi Telegram channel
 */

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { broadcastWebPush } = require('./webPushService');
const { userFavoritesDB } = require('../database/firebaseDB/userFavoritesDB');
const { notifyNotificationFailure } = require('./notificationFailureAlertService');

const logger = getModuleLogger('deal-notification-dispatcher');

const CHANNELS_CONFIG_PATH = path.join(__dirname, '../config/dealNotificationChannels.json');
const TELEGRAM_TOPICS_PATH = path.join(__dirname, '../config/telegramTopicsConfig.json');
const WHATSAPP_CHANNELS_PATH = path.join(__dirname, '../config/whatsappChannelsConfig.json');
const FIREBASE_CONFIG_NODE = 'config/dealNotificationChannels';

const DEFAULT_CHANNELS_CONFIG = {
  webPush: { enabled: true },
  inAppGlobal: { enabled: true },
  telegramGeneralTopic: {
    enabled: false,
    channelId: '@dealshubglobal',
    chatId: '-1001888310864',
    topicKey: 'general',
    threadId: null,
    parseMode: 'Markdown',
    includePhoto: true
  },
  whatsappChannel: {
    enabled: false,
    executionTarget: 'local',
    useExistingChrome: true,
    debuggerPort: 9222,
    delayMs: 4000,
    webhookUrl: '',
    channelName: '',
    channelId: '',
    channelUrl: '',
    deals: {
      enabled: false,
      defaultChannel: 'general',
      channels: {
        general: { enabled: false, name: '', channelId: '', channelUrl: '' },
        amazon: { enabled: false, name: '', channelId: '', channelUrl: '' },
        flipkart: { enabled: false, name: '', channelId: '', channelUrl: '' },
        myntra: { enabled: false, name: '', channelId: '', channelUrl: '' },
        ajio: { enabled: false, name: '', channelId: '', channelUrl: '' },
        electronics: { enabled: false, name: '', channelId: '', channelUrl: '' },
        fashion: { enabled: false, name: '', channelId: '', channelUrl: '' },
        slot_deals: { enabled: false, name: '', channelId: '', channelUrl: '' }
      }
    },
    stocks: {
      enabled: false,
      defaultChannel: 'general',
      channels: {
        general: { enabled: false, name: '', channelId: '', channelUrl: '' },
        high_conviction: { enabled: false, name: '', channelId: '', channelUrl: '' },
        buy_trades: { enabled: false, name: '', channelId: '', channelUrl: '' },
        sell_trades: { enabled: false, name: '', channelId: '', channelUrl: '' }
      }
    }
  },
  failureAlert: {
    enabled: true,
    telegramChannel: '@notifyavi'
  },
  slotSchedule: {
    notifyAllDeals: true,
    checkPlatformsIntervalCron: '*/30 * * * *',
    slots: ['12pm', '3pm', '5pm', '6pm', '8pm', '9pm']
  }
};

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    logger.warn(`Failed to parse JSON config at ${filePath}:`, { error: err.message });
  }
  return fallback;
}

function getPrimaryDb() {
  try {
    const app = admin.apps.find(a => a.name === '[DEFAULT]');
    if (app) return app.database();
  } catch (_) {}
  return null;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function deepMergeObjects(target, source) {
  if (!isPlainObject(source)) return target;
  const output = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (isPlainObject(val) && isPlainObject(output[key])) {
      output[key] = deepMergeObjects(output[key], val);
    } else {
      output[key] = val;
    }
  }
  return output;
}

function deepMergeChannelsConfig(base, ...overrides) {
  let merged = deepMergeObjects({}, base);
  for (const src of overrides) {
    if (isPlainObject(src)) {
      merged = deepMergeObjects(merged, src);
    }
  }
  return merged;
}

/**
 * Loads notification channel configuration by merging defaults, telegramTopicsConfig.json,
 * whatsappChannelsConfig.json (nested domain channels), dealNotificationChannels.json,
 * and Firebase RTDB overrides.
 */
async function getDealNotificationChannelsConfig(primaryDb = getPrimaryDb()) {
  const localChannels = readJsonSafe(CHANNELS_CONFIG_PATH, {});
  const topicsCfg = readJsonSafe(TELEGRAM_TOPICS_PATH, {});
  const waNestedCfg = readJsonSafe(WHATSAPP_CHANNELS_PATH, {});

  const topicsAndWaOverride = {};
  if (topicsCfg && topicsCfg.deals) {
    topicsAndWaOverride.telegramGeneralTopic = {
      ...(topicsCfg.deals.channelId ? { channelId: topicsCfg.deals.channelId } : {}),
      ...(topicsCfg.deals.chatId ? { chatId: topicsCfg.deals.chatId } : {})
    };
    const generalThread = topicsCfg.deals.topics?.general;
    if (generalThread !== undefined && generalThread !== null && Number(generalThread) > 0) {
      topicsAndWaOverride.telegramGeneralTopic.threadId = Number(generalThread);
    }
  }
  if (waNestedCfg && (waNestedCfg.deals || waNestedCfg.stocks)) {
    topicsAndWaOverride.whatsappChannel = {
      ...(waNestedCfg.deals ? { deals: waNestedCfg.deals } : {}),
      ...(waNestedCfg.stocks ? { stocks: waNestedCfg.stocks } : {})
    };
  }

  let firebaseChannels = {};
  if (primaryDb) {
    try {
      const snap = await Promise.race([
        primaryDb.ref(FIREBASE_CONFIG_NODE).once('value'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000))
      ]);
      if (snap && snap.exists()) {
        firebaseChannels = snap.val() || {};
      }
    } catch (err) {
      logger.debug('Using local dealNotificationChannels config (Firebase read skipped):', { error: err.message });
    }
  }

  return deepMergeChannelsConfig(DEFAULT_CHANNELS_CONFIG, topicsAndWaOverride, localChannels, firebaseChannels);
}

/**
 * Updates and persists channel configuration to Firebase RTDB and local JSON files
 * (including telegramTopicsConfig.json and whatsappChannelsConfig.json).
 */
async function saveDealNotificationChannelsConfig(updates = {}, primaryDb = getPrimaryDb()) {
  const current = await getDealNotificationChannelsConfig(primaryDb);
  const next = deepMergeChannelsConfig(current, updates);
  next.updatedAt = new Date().toISOString();

  // Persist to local dealNotificationChannels.json (best-effort)
  try {
    const filePayload = {
      webPush: next.webPush,
      inAppGlobal: next.inAppGlobal,
      telegramGeneralTopic: next.telegramGeneralTopic,
      whatsappChannel: next.whatsappChannel,
      failureAlert: next.failureAlert,
      slotSchedule: next.slotSchedule
    };
    fs.writeFileSync(CHANNELS_CONFIG_PATH, JSON.stringify(filePayload, null, 2) + '\n', 'utf8');
  } catch (fsErr) {
    logger.warn('Could not persist dealNotificationChannels.json locally:', { error: fsErr.message });
  }

  // Sync general topic threadId back to config/telegramTopicsConfig.json
  try {
    const topicsCfg = readJsonSafe(TELEGRAM_TOPICS_PATH, null);
    if (topicsCfg && topicsCfg.deals && updates.telegramGeneralTopic) {
      if (next.telegramGeneralTopic.chatId) topicsCfg.deals.chatId = String(next.telegramGeneralTopic.chatId);
      if (next.telegramGeneralTopic.channelId) topicsCfg.deals.channelId = String(next.telegramGeneralTopic.channelId);
      topicsCfg.deals.topics = topicsCfg.deals.topics || {};
      if (updates.telegramGeneralTopic.threadId !== undefined) {
        topicsCfg.deals.topics.general = next.telegramGeneralTopic.threadId === null || next.telegramGeneralTopic.threadId === ''
          ? null
          : Number(next.telegramGeneralTopic.threadId);
      }
      fs.writeFileSync(TELEGRAM_TOPICS_PATH, JSON.stringify(topicsCfg, null, 2) + '\n', 'utf8');
    }
  } catch (topicErr) {
    logger.warn('Could not sync telegramTopicsConfig.json:', { error: topicErr.message });
  }

  // Sync nested WhatsApp channels to config/whatsappChannelsConfig.json
  try {
    const waNestedPayload = {
      deals: next.whatsappChannel.deals || DEFAULT_CHANNELS_CONFIG.whatsappChannel.deals,
      stocks: next.whatsappChannel.stocks || DEFAULT_CHANNELS_CONFIG.whatsappChannel.stocks
    };
    fs.writeFileSync(WHATSAPP_CHANNELS_PATH, JSON.stringify(waNestedPayload, null, 2) + '\n', 'utf8');
  } catch (waFsErr) {
    logger.warn('Could not sync whatsappChannelsConfig.json:', { error: waFsErr.message });
  }

  if (primaryDb) {
    await primaryDb.ref(FIREBASE_CONFIG_NODE).set(next);
  }

  return next;
}

/**
 * Dispatches a Telegram notification specifically to the configured `general` topic
 * (using `message_thread_id` when configured for supergroup forums).
 */
async function sendTelegramGeneralTopicAlert({
  text = '',
  photoUrl = '',
  config = {}
} = {}) {
  if (config.enabled !== true) {
    return {
      success: false,
      skipped: true,
      reason: 'disabled_pending_config'
    };
  }

  const token = process.env.DEALS_GLOBAL_BOT_KEY ||
    process.env.TELEGRAM_BOT_KEY ||
    constants.DealsGlobalBotKey ||
    constants.TelegramBotKey;

  if (!token) {
    logger.warn('Telegram bot key not configured, skipping Telegram General topic alert.');
    return { success: false, error: 'missing_bot_token' };
  }

  const targetChat = config.chatId || config.channelId;
  if (!targetChat) {
    return { success: false, error: 'missing_chat_target' };
  }

  const hasThreadId = config.threadId !== null && config.threadId !== undefined && config.threadId !== '';
  const parsedThreadId = hasThreadId ? Number(config.threadId) : null;
  if (parsedThreadId !== null && (Number.isNaN(parsedThreadId) || parsedThreadId <= 0)) {
    return { success: false, error: 'invalid_thread_id' };
  }

  const usePhoto = Boolean(photoUrl && config.includePhoto !== false);
  const endpoint = usePhoto
    ? `https://api.telegram.org/bot${token}/sendPhoto`
    : `https://api.telegram.org/bot${token}/sendMessage`;

  const body = usePhoto
    ? { chat_id: targetChat, photo: photoUrl, caption: text }
    : { chat_id: targetChat, text };

  if (config.parseMode) {
    body.parse_mode = config.parseMode;
  }
  if (parsedThreadId) {
    body.message_thread_id = parsedThreadId;
  } else {
    logger.info('Telegram general topic enabled without explicit threadId; sending to group root/General chat.');
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (data.ok) {
      logger.info(`✅ Telegram General topic alert delivered to ${targetChat} (thread=${parsedThreadId || 'root'})`, {
        messageId: data.result?.message_id
      });
      return {
        success: true,
        chatId: targetChat,
        threadId: parsedThreadId,
        topicKey: config.topicKey || 'general',
        messageId: data.result?.message_id
      };
    }

    logger.warn(`⚠️ Telegram General topic alert failed for ${targetChat}: ${data.description}`);
    return {
      success: false,
      chatId: targetChat,
      threadId: parsedThreadId,
      error: data.description
    };
  } catch (err) {
    logger.error(`❌ Error sending Telegram General topic alert to ${targetChat}:`, { error: err.message });
    return { success: false, error: err.message };
  }
}

/**
 * Sends failure alerts to @notifyavi when any enabled channel experiences an actual failure.
 */
async function reportChannelFailures({
  failures = [],
  context = 'Deal Notification',
  failureConfig = {}
} = {}) {
  if (failureConfig.enabled === false || failures.length === 0) return;
  for (const f of failures) {
    await notifyNotificationFailure({
      channel: f.channel,
      context,
      error: f.error,
      details: f.details
    });
  }
}

/**
 * Dispatches deal notifications across enabled channels:
 * 1. Web Push (enabled now)
 * 2. In-App Global Bell Notification (enabled now)
 * 3. Telegram General Topic (disabled until configured)
 * 4. Nested WhatsApp Channels via Local Chrome 9222 (disabled until configured)
 * 5. @notifyavi Telegram alert on any genuine channel failure
 */
async function dispatchDealNotifications({
  webPush = {},
  inApp = {},
  telegram = {},
  whatsapp = {},
  channelOverrides = {}
} = {}, primaryDb = getPrimaryDb()) {
  const baseConfig = await getDealNotificationChannelsConfig(primaryDb);
  const config = deepMergeChannelsConfig(baseConfig, channelOverrides);
  const failures = [];
  const contextTitle = webPush?.title || inApp?.title || whatsapp?.title || 'Deal Notification';

  // 1. Web Push Notification (Active by default)
  let pushResult = { success: true, skipped: true, reason: 'disabled', sent: 0, failed: 0 };
  if (config.webPush.enabled !== false && webPush && webPush.title) {
    try {
      pushResult = await broadcastWebPush({
        title: webPush.title,
        body: webPush.body,
        link: webPush.link || 'https://lowerdeal.com',
        icon: webPush.icon || 'https://lowerdeal.com/logo192.png',
        badge: webPush.badge || 'https://lowerdeal.com/logo192.png',
        extraData: webPush.extraData || {}
      });
      logger.info(`📢 Deal Web Push dispatched: ${pushResult.sent || 0} delivered, ${pushResult.failed || 0} failed.`);
      if (pushResult.success === false || ((pushResult.failed || 0) > 0 && (pushResult.sent || 0) === 0)) {
        failures.push({
          channel: 'Web Push',
          error: pushResult.error || `All ${pushResult.failed} Web Push deliveries failed`
        });
      }
    } catch (pushErr) {
      logger.error('Deal Web Push broadcast failed:', { error: pushErr.message });
      pushResult = { success: false, sent: 0, failed: 0, error: pushErr.message };
      failures.push({ channel: 'Web Push', error: pushErr.message });
    }
  }

  // 2. Global In-App Notification (Web Bell dropdown on LowerDeal)
  let inAppSuccess = false;
  if (config.inAppGlobal.enabled !== false && inApp && inApp.title) {
    try {
      inAppSuccess = await userFavoritesDB.addGlobalNotification({
        title: inApp.title,
        message: inApp.message,
        channel: inApp.channel || 'Global Broadcast',
        link: inApp.link || '/'
      });
      logger.info(`📱 Global in-app web notification recorded: success=${Boolean(inAppSuccess)}`);
      if (!inAppSuccess) {
        failures.push({ channel: 'In-App Global Notification', error: 'addGlobalNotification returned false' });
      }
    } catch (inAppErr) {
      logger.warn('Failed to record global in-app notification:', { error: inAppErr.message });
      failures.push({ channel: 'In-App Global Notification', error: inAppErr.message });
    }
  }

  // 3. Telegram General Topic Notification (Configurable for later)
  const tgResult = await sendTelegramGeneralTopicAlert({
    text: telegram.text || webPush.body || '',
    photoUrl: telegram.photoUrl || '',
    config: config.telegramGeneralTopic
  });
  if (config.telegramGeneralTopic.enabled === true && !tgResult.success && !tgResult.skipped) {
    failures.push({
      channel: 'Telegram General Topic',
      error: tgResult.error || 'Telegram delivery failed',
      details: `chatId=${tgResult.chatId || config.telegramGeneralTopic.chatId}`
    });
  }

  // 4. WhatsApp Nested Channels (Configurable for later; lazy-loaded only if enabled)
  const waMasterEnabled = config.whatsappChannel.enabled === true ||
    config.whatsappChannel.deals?.enabled === true ||
    config.whatsappChannel.stocks?.enabled === true;

  let waResult = { success: false, skipped: true, reason: 'disabled_pending_config' };
  if (waMasterEnabled) {
    try {
      const { sendWhatsAppChannelAlert } = require('./whatsappChannelService');
      waResult = await sendWhatsAppChannelAlert({
        ...whatsapp,
        config: config.whatsappChannel
      });
      if (!waResult.success && !waResult.skipped) {
        failures.push({
          channel: 'WhatsApp Channel (Local 9222)',
          error: waResult.error || waResult.reason || 'WhatsApp dispatch failed'
        });
      }
    } catch (waErr) {
      logger.error('WhatsApp Channel dispatch error:', { error: waErr.message });
      waResult = { success: false, error: waErr.message };
      failures.push({ channel: 'WhatsApp Channel (Local 9222)', error: waErr.message });
    }
  }

  // 5. Alert @notifyavi on any channel failure
  await reportChannelFailures({
    failures,
    context: contextTitle,
    failureConfig: config.failureAlert
  });

  return {
    success: Boolean(pushResult.sent > 0 || pushResult.success || inAppSuccess || tgResult.success || waResult.success),
    webPush: pushResult,
    inAppSuccess: Boolean(inAppSuccess),
    telegram: tgResult,
    whatsapp: waResult,
    failureAlertTriggered: failures.length > 0,
    activeChannels: {
      webPush: config.webPush.enabled !== false,
      inAppGlobal: config.inAppGlobal.enabled !== false,
      telegramGeneralTopic: config.telegramGeneralTopic.enabled === true,
      whatsappChannel: waMasterEnabled
    }
  };
}

module.exports = {
  CHANNELS_CONFIG_PATH,
  FIREBASE_CONFIG_NODE,
  DEFAULT_CHANNELS_CONFIG,
  getDealNotificationChannelsConfig,
  saveDealNotificationChannelsConfig,
  sendTelegramGeneralTopicAlert,
  dispatchDealNotifications
};
