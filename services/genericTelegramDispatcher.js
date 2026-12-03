const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const path = require('path');
const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('genericTelegramDispatcher');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'telegramTopicsConfig.json');

// In-memory bot cache
let botInstance = null;
let lastOutboundTime = 0;
const MIN_DISPATCH_INTERVAL_MS = 1500; // 1.5s between messages to avoid Telegram 429 rate limit

// Strict Channel Identifier sets to prevent cross-domain contamination
const DEALS_CHANNEL_IDENTIFIERS = ['@dealshubglobal', '@dealshubglobal2', '-1001888310864'];
const STOCKS_CHANNEL_IDENTIFIERS = ['@dealsequity', '-1004332585915'];

/**
 * Load Telegram topics and channels configuration
 */
function getTelegramConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      return JSON.parse(raw);
    }
  } catch (err) {
    logger.warn('Failed to load telegramTopicsConfig.json, using defaults:', { error: err.message });
  }

  return {
    stocks: {
      channelId: process.env.STOCKS_TELEGRAM_CHANNEL_ID || '@dealsequity',
      chatId: '-1004332585915',
      channelType: 'group_with_topics',
      topics: {
        high_conviction: 2,
        buy_trades: 3,
        sell_trades: 4,
        ingestion: 6,
        daily_insights: 2
      },
      batching: { enabled: true, maxItemsPerMessage: 10 },
      alertThresholds: { minRatingForBuyAlert: 3, minDiscountPercent: 2, cooldownHours: 12 }
    },
    deals: {
      channelId: '@dealshubglobal',
      chatId: '-1001888310864',
      channelType: 'supergroup_forum',
      topics: { electronics: null, fashion: null, amazon: null, flipkart: null, general: null }
    }
  };
}

/**
 * Save updated Telegram topics and channels configuration
 */
function saveTelegramConfig(newConfig) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(newConfig, null, 2), 'utf8');
    logger.info('Updated telegramTopicsConfig.json successfully.');
    return true;
  } catch (err) {
    logger.error('Failed to save telegramTopicsConfig.json:', { error: err.message });
    return false;
  }
}

/**
 * Get or initialize Telegram Bot client
 */
function getBot() {
  const botToken = process.env.STOCKS_TELEGRAM_BOT_TOKEN || constants.TelegramBotKey;
  if (!botToken) return null;
  if (!botInstance) {
    try {
      botInstance = new TelegramBot(botToken);
    } catch (e) {
      logger.error('Failed to instantiate TelegramBot:', { error: e.message });
      return null;
    }
  }
  return botInstance;
}

/**
 * Throttle outbound messages to avoid 429 rate limits
 */
async function rateLimitWait() {
  const now = Date.now();
  const waitMs = Math.max(0, MIN_DISPATCH_INTERVAL_MS - (now - lastOutboundTime));
  if (waitMs > 0) {
    await new Promise(r => setTimeout(r, waitMs));
  }
  lastOutboundTime = Date.now();
}

/**
 * Resolve target chat ID and optional thread/topic ID for domain and category
 * ENFORCES AIR-TIGHT SEPARATION: Stocks messages can NEVER reach Deals channels
 */
function resolveDestination(domain = 'stocks', category = null) {
  const config = getTelegramConfig();
  const domainConfig = config[domain];

  if (!domainConfig) {
    return { targetChatId: null, threadId: null, isConfigured: false };
  }

  let targetChatId = domain === 'stocks'
    ? (process.env.STOCKS_TELEGRAM_CHANNEL_ID || domainConfig.channelId || '@dealsequity')
    : (domainConfig.channelId || '@dealshubglobal');

  // CRITICAL CONSTRAINT 1: For stocks domain, strictly BAN @dealshubglobal
  if (domain === 'stocks' && DEALS_CHANNEL_IDENTIFIERS.includes(targetChatId)) {
    logger.error(`[AIR-TIGHT BLOCKED] Attempted to send STOCKS alert to DEALS channel: ${targetChatId}. Re-routing to @dealsequity.`);
    targetChatId = '@dealsequity';
  }

  // CRITICAL CONSTRAINT 2: For deals domain, strictly BAN @dealsequity
  if (domain === 'deals' && STOCKS_CHANNEL_IDENTIFIERS.includes(targetChatId)) {
    logger.error(`[AIR-TIGHT BLOCKED] Attempted to send DEALS alert to STOCKS channel: ${targetChatId}. Re-routing to @dealshubglobal.`);
    targetChatId = '@dealshubglobal';
  }

  const isConfigured = Boolean(targetChatId && targetChatId.trim().length > 0);
  const threadId = category && domainConfig.topics?.[category] ? Number(domainConfig.topics[category]) : null;

  return {
    targetChatId,
    threadId,
    isConfigured,
    channelType: domainConfig.channelType || 'channel'
  };
}

/**
 * Low-level send message method supporting channel or forum topic
 */
async function sendRawTelegramMessage(targetChatId, text, threadId = null) {
  if (!targetChatId || !text) {
    return { success: false, reason: 'MISSING_TARGET_OR_TEXT' };
  }

  const bot = getBot();
  if (!bot) {
    return { success: false, reason: 'NO_BOT_TOKEN' };
  }

  await rateLimitWait();

  try {
    const options = { parse_mode: 'Markdown' };
    if (threadId) {
      options.message_thread_id = threadId;
    }

    await bot.sendMessage(targetChatId, text, options);
    logger.info(`✅ Dispatched Telegram message to ${targetChatId} (Topic Thread: ${threadId || 'Default'})`);
    return { success: true };
  } catch (err) {
    logger.error(`❌ Telegram send error to ${targetChatId} (Topic ${threadId}): ${err.message}`);
    return { success: false, error: err.message };
  }
}

/**
 * Send a single alert message to appropriate topic
 */
async function sendSingleAlert(alert, domain = 'stocks') {
  let category = 'buy_trades';
  const action = (alert.action || '').toUpperCase();
  const type = alert.type || '';
  const rating = Number(alert.rating || 0);

  if (type === 'EXIT_TRIGGERED' || action.includes('SELL') || action.includes('EXIT')) {
    category = 'sell_trades';
  } else if (rating >= 4 || alert.isSourceOfTruth) {
    category = 'high_conviction';
  }

  const { targetChatId, threadId, isConfigured } = resolveDestination(domain, category);

  if (!isConfigured) {
    logger.info(`[Telegram Notification Pending] Waiting for valid channel configuration. Alert stored in Multi-DB.`);
    return { success: false, reason: 'WAITING_FOR_CHANNEL_CONFIGURATION' };
  }

  const badgeEmoji = category === 'sell_trades' ? '🎯' : rating >= 4 ? '⭐' : '🟢';
  const formattedText = `${badgeEmoji} *${alert.title}*\n━━━━━━━━━━━━━━━━━━━━━━\n${alert.message}\n\n🕒 _Triggered at ${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}_`;

  return await sendRawTelegramMessage(targetChatId, formattedText, threadId);
}

function cleanMd(str = '') {
  return String(str || '').replace(/[_*`\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Group multiple alerts into at most 2 concise digest messages (1 Exit digest + 1 Buy digest):
 * - Reduces description size: Stock Symbol | Buy/Sell Target | CMP | Explicit Source
 * - Never exceeds 2 channel messages per evaluation sweep (even if 1 or 20 alerts trigger)
 */
async function dispatchGroupedTradeAlerts(alerts, domain = 'stocks') {
  if (!Array.isArray(alerts) || alerts.length === 0) return { dispatched: 0, batchesSent: 0 };

  const exits = alerts.filter(a =>
    a.zone === 'SELL_ZONE' ||
    a.type === 'EXIT_TRIGGERED' ||
    a.type === 'TGT1_HIT' ||
    a.type === 'TGT2_HIT' ||
    a.type === 'SL_HIT' ||
    a.action?.includes('SELL') ||
    a.action?.includes('EXIT')
  );

  const buys = alerts.filter(a =>
    !exits.includes(a) &&
    (a.zone === 'BUY_ZONE' || a.type === 'BUY_ZONE_ENTERED' || a.action === 'BUY' || a.action === 'REINITIATE') &&
    (Number(a.rating || 0) >= 3 || a.isSourceOfTruth)
  );

  let totalDispatched = 0;
  const nowStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

  // 1. Consolidated Exits & Targets Digest (sell_trades topic -> max 1 message)
  if (exits.length > 0) {
    const dest = resolveDestination(domain, 'sell_trades');
    if (dest.isConfigured) {
      let msg = `🎯 *SELL / EXIT ZONE (${exits.length})*\n`;
      exits.slice(0, 15).forEach(e => {
        const tgt = e.level ? `₹${e.level}` : '-';
        const src = cleanMd(e.source || 'Advisory');
        const tag = e.type === 'SL_HIT' ? 'SL' : e.type === 'TGT2_HIT' ? 'T2' : e.type === 'TGT1_HIT' ? 'T1' : 'Exit';
        msg += `• *${e.symbol}* | ${tag}: ${tgt} | CMP: ₹${e.currentCMP} | _${src}_\n`;
      });
      if (exits.length > 15) msg += `_+${exits.length - 15} more exits_\n`;
      msg += `🕒 ${nowStr} IST`;

      const res = await sendRawTelegramMessage(dest.targetChatId, msg, dest.threadId);
      if (res.success) totalDispatched++;
    }
  }

  // 2. Consolidated Buy Zone Digest (high_conviction if any >=4★/WhatsApp SoT else buy_trades -> max 1 message)
  if (buys.length > 0) {
    const hasHighConv = buys.some(b => Number(b.rating || 0) >= 4 || b.isSourceOfTruth);
    const topicCategory = hasHighConv ? 'high_conviction' : 'buy_trades';
    const dest = resolveDestination(domain, topicCategory);
    if (dest.isConfigured) {
      let msg = `🟢 *BUY ZONE (${buys.length})*\n`;
      buys.slice(0, 15).forEach(b => {
        const tgt = b.level ? `₹${b.level}` : '-';
        const src = cleanMd(b.source || 'Advisory');
        const ratingBadge = Number(b.rating || 0) > 0 ? ` ${b.rating}★` : '';
        msg += `• *${b.symbol}*${ratingBadge} | Buy ≤ ${tgt} | CMP: ₹${b.currentCMP} | _${src}_\n`;
      });
      if (buys.length > 15) msg += `_+${buys.length - 15} more buys_\n`;
      msg += `🕒 ${nowStr} IST`;

      const res = await sendRawTelegramMessage(dest.targetChatId, msg, dest.threadId);
      if (res.success) totalDispatched++;
    }
  }

  return {
    totalAlertsGrouped: alerts.length,
    batchesSent: totalDispatched,
    exitsCount: exits.length,
    buysCount: buys.length
  };
}

/**
 * Dispatch concise notification for a new or updated WhatsApp advisory (1st Priority Source of Truth)
 */
async function dispatchWhatsAppAdvisoryAlert(signal, domain = 'stocks') {
  if (!signal || !signal.symbol) return { success: false };

  const symbol = signal.symbol.toUpperCase();
  const action = (signal.action || '').toUpperCase();
  const rating = Number(signal.rating || 0);
  const cmp = signal.currentCMP ? `₹${signal.currentCMP}` : '-';
  const level = signal.entryPrice || signal.entryMax || signal.entryMin || signal.target1 || '-';
  const isExit = action.includes('SELL') || action.includes('EXIT');
  const src = cleanMd(signal.source || 'SOIC 3yr Research');

  const category = isExit ? 'sell_trades' : (rating >= 4 || signal.isSourceOfTruth ? 'high_conviction' : 'buy_trades');
  const dest = resolveDestination(domain, category);
  if (!dest.isConfigured) return { success: false, reason: 'NOT_CONFIGURED' };

  const badgeEmoji = isExit ? '🚨' : rating >= 4 ? '⭐' : '🟢';
  const note = signal.rawText ? cleanMd(signal.rawText).slice(0, 120) : '';
  const targetLabel = isExit ? `Exit: ₹${level}` : `Buy ≤ ₹${level}`;

  let text = `${badgeEmoji} *${symbol}* — *${action}*${rating ? ` (${rating}★)` : ''}\n` +
    `${targetLabel} | CMP: ${cmp}\n` +
    `Source: _${src}_` +
    (note ? `\n_${note}_` : '');

  return await sendRawTelegramMessage(dest.targetChatId, text, dest.threadId);
}

module.exports = {
  getTelegramConfig,
  saveTelegramConfig,
  resolveDestination,
  sendSingleAlert,
  dispatchGroupedTradeAlerts,
  dispatchWhatsAppAdvisoryAlert,
  sendRawTelegramMessage,
  getBot,
  DEALS_CHANNEL_IDENTIFIERS,
  STOCKS_CHANNEL_IDENTIFIERS
};
