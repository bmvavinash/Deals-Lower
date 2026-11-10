'use strict';

/**
 * Unified Deal Notification Dispatcher
 *
 * Manages configurable channel routing for all deals (3pm, 5pm, 8pm, 9pm, or other deals):
 * - webPush:              Browser Web Push notifications (enabled by default now)
 * - inAppGlobal:          Global In-App bell notifications (enabled by default now)
 * - telegramGeneralTopic: Telegram supergroup General topic via message_thread_id (disabled until configured)
 * - whatsappChannel:      WhatsApp Channel broadcast (disabled until configured)
 */

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { broadcastWebPush } = require('./webPushService');
const { userFavoritesDB } = require('../database/firebaseDB/userFavoritesDB');

const logger = getModuleLogger('deal-notification-dispatcher');

const CHANNELS_CONFIG_PATH = path.join(__dirname, '../config/dealNotificationChannels.json');
const TELEGRAM_TOPICS_PATH = path.join(__dirname, '../config/telegramTopicsConfig.json');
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
    channelName: '',
    channelId: '',
    channelUrl: '',
    webhookUrl: '',
    useExistingChrome: true,
    debuggerPort: 9222,
    delayMs: 4000
  },
  slotSchedule: {
    notifyAllDeals: true,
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

function deepMergeChannelsConfig(base, ...overrides) {
  const merged = {
    webPush: { ...base.webPush },
    inAppGlobal: { ...base.inAppGlobal },
    telegramGeneralTopic: { ...base.telegramGeneralTopic },
    whatsappChannel: { ...base.whatsappChannel },
    slotSchedule: { ...base.slotSchedule }
  };

  for (const src of overrides) {
    if (!src || typeof src !== 'object') continue;
    for (const key of Object.keys(merged)) {
      if (src[key] && typeof src[key] === 'object') {
        Object.assign(merged[key], src[key]);
      }
    }
  }
  return merged;
}

/**
 * Loads notification channel configuration by merging defaults, local JSON files,
 * telegramTopicsConfig.json (`deals.topics.general`), and Firebase RTDB overrides.
 */
async function getDealNotificationChannelsConfig(primaryDb = getPrimaryDb()) {
  const localChannels = readJsonSafe(CHANNELS_CONFIG_PATH, {});
  const topicsCfg = readJsonSafe(TELEGRAM_TOPICS_PATH, {});

  const topicsOverride = {};
  if (topicsCfg && topicsCfg.deals) {
    topicsOverride.telegramGeneralTopic = {
      ...(topicsCfg.deals.channelId ? { channelId: topicsCfg.deals.channelId } : {}),
      ...(topicsCfg.deals.chatId ? { chatId: topicsCfg.deals.chatId } : {})
    };
    const generalThread = topicsCfg.deals.topics?.general;
    if (generalThread !== undefined && generalThread !== null && Number(generalThread) > 0) {
      topicsOverride.telegramGeneralTopic.threadId = Number(generalThread);
    }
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

  return deepMergeChannelsConfig(DEFAULT_CHANNELS_CONFIG, topicsOverride, localChannels, firebaseChannels);
}

/**
 * Updates and persists channel configuration to Firebase RTDB and local JSON files.
 */
async function saveDealNotificationChannelsConfig(updates = {}, primaryDb = getPrimaryDb()) {
  const current = await getDealNotificationChannelsConfig(primaryDb);
  const next = deepMergeChannelsConfig(current, updates);
  next.updatedAt = new Date().toISOString();

  // Persist to local config file (best-effort)
  try {
    const filePayload = {
      webPush: next.webPush,
      inAppGlobal: next.inAppGlobal,
      telegramGeneralTopic: next.telegramGeneralTopic,
      whatsappChannel: next.whatsappChannel,
      slotSchedule: next.slotSchedule
    };
    fs.writeFileSync(CHANNELS_CONFIG_PATH, JSON.stringify(filePayload, null, 2) + '\n', 'utf8');
  } catch (fsErr) {
    logger.warn('Could not persist dealNotificationChannels.json locally:', { error: fsErr.message });
  }

  // Sync general topic threadId back to config/telegramTopicsConfig.json if updated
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
    return { success: false, skipped: true, reason: 'missing_bot_token' };
  }

  const targetChat = config.chatId || config.channelId;
  if (!targetChat) {
    return { success: false, skipped: true, reason: 'missing_chat_target' };
  }

  const hasThreadId = config.threadId !== null && config.threadId !== undefined && config.threadId !== '';
  const parsedThreadId = hasThreadId ? Number(config.threadId) : null;
  if (parsedThreadId !== null && (Number.isNaN(parsedThreadId) || parsedThreadId <= 0)) {
    return { success: false, skipped: true, reason: 'invalid_thread_id' };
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
 * Dispatches deal notifications across enabled channels:
 * 1. Web Push (enabled now)
 * 2. In-App Global Bell Notification (enabled now)
 * 3. Telegram General Topic (coded cleanly, disabled until configured)
 * 4. WhatsApp Channel (coded cleanly, disabled until configured)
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
    } catch (pushErr) {
      logger.error('Deal Web Push broadcast failed:', { error: pushErr.message });
      pushResult = { success: false, sent: 0, failed: 0, error: pushErr.message };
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
    } catch (inAppErr) {
      logger.warn('Failed to record global in-app notification:', { error: inAppErr.message });
    }
  }

  // 3. Telegram General Topic Notification (Configurable for later)
  const tgResult = await sendTelegramGeneralTopicAlert({
    text: telegram.text || webPush.body || '',
    photoUrl: telegram.photoUrl || '',
    config: config.telegramGeneralTopic
  });

  // 4. WhatsApp Channel Notification (Configurable for later; lazy-loaded only if enabled)
  let waResult = { success: false, skipped: true, reason: 'disabled_pending_config' };
  if (config.whatsappChannel.enabled === true) {
    try {
      const { sendWhatsAppChannelAlert } = require('./whatsappChannelService');
      waResult = await sendWhatsAppChannelAlert({
        ...whatsapp,
        config: config.whatsappChannel
      });
    } catch (waErr) {
      logger.error('WhatsApp Channel dispatch error:', { error: waErr.message });
      waResult = { success: false, error: waErr.message };
    }
  }

  return {
    success: Boolean(pushResult.sent > 0 || pushResult.success || inAppSuccess || tgResult.success || waResult.success),
    webPush: pushResult,
    inAppSuccess: Boolean(inAppSuccess),
    telegram: tgResult,
    whatsapp: waResult,
    activeChannels: {
      webPush: config.webPush.enabled !== false,
      inAppGlobal: config.inAppGlobal.enabled !== false,
      telegramGeneralTopic: config.telegramGeneralTopic.enabled === true,
      whatsappChannel: config.whatsappChannel.enabled === true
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
