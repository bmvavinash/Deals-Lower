const net = require('net');
const crypto = require('crypto');
const TelegramBot = require('node-telegram-bot-api');
const constants = require('../config/constants');
const { parseStockMessage, generateSignalId } = require('./stockSignalParser');
const { getLiveQuote, resolveSignalTickerAndQuote } = require('./marketQuoteService');
const {
  saveRawMessage,
  saveSignals,
  getAllSignals,
  getPendingClarifications,
  resolveClarification
} = require('../database/stocksMultiDB');
const { generateBestInsights } = require('./stockInsightsAggregator');
const { dispatchToTopic, getTelegramConfig } = require('./genericTelegramDispatcher');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('telegramTradeIngestionService');

let botInstance = null;
let isPolling = false;
let processedMessageIds = new Set();
let stats = {
  startedAt: null,
  mode: 'idle',
  reason: null,
  lastError: null,
  messagesReceived: 0,
  signalsIngested: 0,
  clarificationsPending: 0,
  lastSignalAt: null
};

// Map to track clarification questions: botMsgId -> signalId
const pendingQuestionMap = new Map();

function isPortInUse(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const tester = net.createConnection({ port, host });
    tester.once('connect', () => {
      tester.destroy();
      resolve(true);
    });
    tester.once('error', () => {
      tester.destroy();
      resolve(false);
    });
    setTimeout(() => {
      tester.destroy();
      resolve(false);
    }, 600);
  });
}

function classifyForwardedWhatsAppMeta(msg, text) {
  const config = getTelegramConfig();
  const threadId = msg.message_thread_id || null;
  const rawTopicName = msg.reply_to_message?.forum_topic_created?.name || '';
  const forwardSource = msg.forward_from_chat?.title || msg.forward_origin?.chat?.title || msg.forward_from?.first_name || null;
  const ingestionTopicId = Number(config?.stocks?.topics?.ingestion || 6);
  const isStocksGroup = String(msg.chat?.id || '') === String(config?.stocks?.chatId || '-1004332585915') ||
    String(msg.chat?.username || '').toLowerCase() === 'dealsequity';
  const isForwardTopic = (threadId && Number(threadId) === ingestionTopicId) || /forward|ingest|whatsapp/i.test(rawTopicName);

  const lower = (text || '').toLowerCase();
  const inferredGroup = /\b(india watchlist|global watchlist|watchlist model|removed from watchlist|conviction\s*[-–:])\b/i.test(lower)
    ? 'Watchlist model (Telegram Fwd)'
    : /\b(soic|stock to sell|full exit|complete exit|partial exit|buy upto|re-?initiate)\b/i.test(lower) || isForwardTopic
      ? 'SOIC 3yr Research (Telegram Fwd)'
      : (forwardSource ? `Telegram Fwd: ${forwardSource}` : (rawTopicName ? `Telegram Forward: ${rawTopicName}` : `Telegram: ${msg.chat?.title || 'Direct'}`));

  const sourceLabel = (isForwardTopic || isStocksGroup || forwardSource)
    ? `WhatsApp: ${inferredGroup}`
    : inferredGroup;

  return {
    threadId,
    rawTopicName: rawTopicName || (isForwardTopic ? 'Forward / Ingestion' : ''),
    forwardSource,
    isStocksGroup,
    isForwardTopic,
    inferredGroup,
    sourceLabel
  };
}

/**
 * Unified processor for incoming Telegram stock / forwarded WhatsApp messages.
 * Called safely by:
 *   1. telegramTradeIngestionService poller
 *   2. dataSources/autoTelegramAll.js when shared Deals bot is running
 *   3. POST /api/stocks/equity/telegram-ingest
 */
async function processIncomingTelegramMessage(msg, activeBot = null) {
  if (!msg) return { processed: false, reason: 'EMPTY_MSG' };

  const botClient = activeBot || botInstance;
  const chatId = msg.chat?.id;
  const messageId = msg.message_id || `${Date.now()}`;
  const dedupMemKey = `${chatId || 'local'}:${messageId}`;
  if (processedMessageIds.has(dedupMemKey)) {
    return { processed: false, reason: 'DUPLICATE_MSG_ID' };
  }
  processedMessageIds.add(dedupMemKey);
  if (processedMessageIds.size > 2000) {
    const first = Array.from(processedMessageIds)[0];
    processedMessageIds.delete(first);
  }

  const text = msg.text || msg.caption;
  if (!text || text.startsWith('/')) {
    return { processed: false, reason: 'EMPTY_OR_COMMAND' };
  }

  const senderName = msg.from ? `${msg.from.first_name || ''} ${msg.from.last_name || ''}`.trim() : (msg.chat?.title || 'Telegram User');
  const meta = classifyForwardedWhatsAppMeta(msg, text);

  // Hard guard: Never ingest shopping deals channels (except explicit @dealsequity or Forward topic)
  const isShoppingChannel = [-1001888310864, -1001944640108, -1002251488682].includes(Number(chatId)) ||
    (!meta.isStocksGroup && !meta.isForwardTopic && /deal|loot|coupon|discount|amazon|flipkart|fkrt|amzn/i.test(meta.sourceLabel));
  if (isShoppingChannel || (!meta.isStocksGroup && !meta.isForwardTopic && /https?:\/\/(?:www\.)?(?:amazon\.in|amzn\.to|flipkart\.com|fkrt\.it)/i.test(text))) {
    return { processed: false, reason: 'SHOPPING_DEALS_IGNORED' };
  }

  stats.messagesReceived++;

  // 1. Check if user is replying to a bot doubt question
  if (msg.reply_to_message && pendingQuestionMap.has(msg.reply_to_message.message_id)) {
    const signalId = pendingQuestionMap.get(msg.reply_to_message.message_id);
    const resolvedSymbol = text.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

    if (resolvedSymbol.length >= 2 && resolvedSymbol.length <= 15) {
      const quote = await getLiveQuote(resolvedSymbol);
      await resolveClarification(signalId, resolvedSymbol, `Resolved via Telegram reply from ${senderName}`);
      pendingQuestionMap.delete(msg.reply_to_message.message_id);

      const ltpText = quote ? `Live CMP: ₹${quote.ltp}` : 'Symbol confirmed';
      if (botClient && chatId) {
        const sendOpts = { parse_mode: 'Markdown' };
        if (meta.threadId) sendOpts.message_thread_id = meta.threadId;
        await botClient.sendMessage(chatId, `✅ Clarification recorded! Ticker confirmed as *${resolvedSymbol}* (${ltpText}). Signal active in Multi-DB.`, sendOpts).catch(() => {});
      }
      return { processed: true, resolvedClarification: resolvedSymbol };
    }
  }

  // 2. Parse trade signals
  const msgTimestamp = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
  const parseResult = parseStockMessage(text, {
    source: meta.sourceLabel,
    sender: senderName,
    timestamp: msgTimestamp
  });

  const matchedSymbols = [...new Set((parseResult.signals || []).map(s => s.symbol).filter(Boolean))];
  const deterministicId = 'TG_FWD_' + crypto
    .createHash('sha1')
    .update(`${meta.inferredGroup.toLowerCase()}|${senderName.toLowerCase()}|${msgTimestamp.slice(0, 16)}|${text.toLowerCase().replace(/\s+/g, ' ').trim()}`)
    .digest('hex')
    .slice(0, 16);

  // 3. Audit log raw message (tagged as telegram_forward + searchable inside WhatsApp Feed)
  await saveRawMessage({
    id: deterministicId,
    source: meta.sourceLabel,
    sourceType: 'telegram_forward',
    chatTitle: meta.inferredGroup,
    topicName: meta.rawTopicName || null,
    messageThreadId: meta.threadId || null,
    text,
    sender: senderName,
    chatId,
    messageId,
    matchedSymbols,
    isTradeSignal: Boolean(parseResult.isTradeSignal),
    timestamp: msgTimestamp
  });

  if (!parseResult.isTradeSignal || parseResult.signals.length === 0) {
    logger.debug(`Saved forwarded Telegram message (${meta.sourceLabel}), no structured trade call extracted.`);
    return { processed: true, rawSaved: true, signalsIngested: 0 };
  }

  logger.info(`✨ Parsed ${parseResult.signals.length} trade signal(s) from Telegram message (${meta.sourceLabel}).`);

  const enrichedSignals = [];
  for (const sig of parseResult.signals) {
    try {
      const evaluated = await resolveSignalTickerAndQuote(sig);
      if (evaluated?.symbol) {
        evaluated.id = generateSignalId(evaluated.symbol, evaluated.action, evaluated.entryPrice, evaluated.timestamp, evaluated.source || meta.sourceLabel);
      }
      enrichedSignals.push(evaluated || sig);
    } catch (e) {
      enrichedSignals.push(sig);
    }
  }

  // 4. Save to Multi-DB
  await saveSignals(enrichedSignals);
  stats.signalsIngested += enrichedSignals.length;
  stats.lastSignalAt = new Date().toISOString();

  // 5. Send acknowledgment (to same forum topic thread!) and route to dedicated topic
  for (const sig of enrichedSignals) {
    if (sig.requiresClarification) {
      const questionText = `❓ *Ticker Clarification Needed*\n` +
        `Unmapped Name: *"${sig.companyName}"*\n` +
        `Call: *${sig.action}* @ ₹${sig.entryPrice || '-'}\n` +
        `Reason: ${sig.clarificationReason}\n\n` +
        `👉 *Please reply directly to this message* with the correct NSE ticker (e.g. \`TATAMOTORS\` or \`RELIANCE\`).\n` +
        `\`ID: ${sig.id}\``;

      if (botClient && chatId) {
        const opts = { parse_mode: 'Markdown' };
        if (meta.threadId) opts.message_thread_id = meta.threadId;
        const sentMsg = await botClient.sendMessage(chatId, questionText, opts).catch(() => null);
        if (sentMsg?.message_id) pendingQuestionMap.set(sentMsg.message_id, sig.id);
      }
    } else {
      const cmpText = sig.currentCMP ? ` | Live CMP: *₹${sig.currentCMP}* (${sig.status})` : '';
      const targetText = sig.target1 ? ` | Tgt: ₹${sig.target1}` : '';
      const slText = sig.stopLoss ? ` | SL: ₹${sig.stopLoss}` : '';
      const stars = sig.rating ? ` (${'⭐'.repeat(Math.round(sig.rating))})` : '';

      const ack = `✅ *Trade Ingested via Telegram Forward*: [${sig.action}] *${sig.symbol}*${stars} @ ₹${sig.entryPrice || '-'}${cmpText}${targetText}${slText}\n` +
        `_Saved to Multi-DB & live market tracking active._`;

      if (botClient && chatId) {
        const opts = { parse_mode: 'Markdown', reply_to_message_id: msg.message_id };
        if (meta.threadId) opts.message_thread_id = meta.threadId;
        botClient.sendMessage(chatId, ack, opts).catch(() => {
          const fallbackOpts = { parse_mode: 'Markdown' };
          if (meta.threadId) fallbackOpts.message_thread_id = meta.threadId;
          botClient.sendMessage(chatId, ack, fallbackOpts).catch(() => {});
        });
      }

      routeSignalToTopic(sig).catch(e => logger.debug('Topic dispatch note:', { error: e.message }));
    }
  }

  // 6. Regenerate best insights in background
  generateBestInsights().catch(e => logger.warn('Insight regeneration note:', { error: e.message }));

  return {
    processed: true,
    rawSaved: true,
    signalsIngested: enrichedSignals.length,
    signals: enrichedSignals
  };
}

/**
 * Initialize and start Telegram Ingestion Listener / Poller
 */
async function startTelegramIngestion(token = null) {
  const dedicatedToken = token || process.env.STOCKS_TELEGRAM_BOT_TOKEN;
  const isCloud = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.VERCEL);

  let botToken = dedicatedToken;
  let modeLabel = 'dedicated_stocks_bot';

  if (!botToken || botToken === constants.TelegramBotKey) {
    // Shared deals bot token fallback (local PC only when Deals bot 9233 lock is free, unless explicitly enabled in cloud)
    const lockPort = parseInt(process.env.TELEGRAM_BOT_LOCK_PORT || '9233', 10);
    const dealsBotBusy = await isPortInUse(lockPort);

    if (dealsBotBusy) {
      stats.mode = 'delegated_to_deals_bot';
      stats.reason = 'DEALS_BOT_PORT_9233_ACTIVE';
      logger.info('Telegram Trade Ingestion: Port 9233 Deals Bot is active; topic forwarding is delegated via autoTelegramAll.js.');
      return { success: true, status: 'delegated_to_deals_bot', stats };
    }

    if (isCloud && process.env.ENABLE_CLOUD_TELEGRAM_POLL !== 'true') {
      stats.mode = 'cloud_passive_firebase_sync';
      stats.reason = 'SHARED_BOT_CLOUD_PASSIVE';
      logger.info('Telegram Trade Ingestion: Running in cloud passive mode (synced via Local PC & webhook).');
      return { success: false, reason: 'SHARED_BOT_CLOUD_PASSIVE', stats };
    }

    botToken = constants.TelegramBotKey;
    modeLabel = 'shared_bot_local_fallback';
  }

  if (!botToken) {
    stats.mode = 'disabled';
    stats.reason = 'NO_TELEGRAM_TOKEN';
    return { success: false, reason: 'NO_TELEGRAM_TOKEN' };
  }

  if (botInstance && isPolling) {
    logger.info('Telegram Ingestion poller is already running.');
    return { success: true, status: 'already_running', stats };
  }

  try {
    botInstance = new TelegramBot(botToken, { polling: true });
    botInstance.on('polling_error', (err) => {
      const msg = err?.message || '';
      stats.lastError = msg;
      if (msg.includes('409') || msg.includes('Conflict')) {
        logger.warn('Telegram Poller encountered 409 Conflict (another Deals bot instance started). Yielding polling safely.');
        stats.mode = 'yielded_409_conflict';
        stats.reason = '409_CONFLICT_YIELDED';
        isPolling = false;
        if (botInstance) {
          botInstance.stopPolling().catch(() => {});
          botInstance = null;
        }
        return;
      }
      logger.warn('Telegram Poller error (handled):', { error: msg, code: err.code });
    });
    botInstance.on('error', (err) => logger.warn('Telegram Bot error (handled):', { error: err.message }));
    isPolling = true;
    stats.startedAt = new Date().toISOString();
    stats.mode = modeLabel;
    stats.reason = null;

    logger.info(`🚀 Telegram Ingestion Poller active [${modeLabel}]. Ready to ingest forwarded trades 24/7.`);

    // Command: /start
    botInstance.onText(/\/start/, (msg) => {
      const chatId = msg.chat.id;
      const welcome = `📈 *Equity Insights Hub — Automated Ingestion Active*\n\n` +
        `• *Forward / Repost Trades*: Forward any trade message here or post in your trade group/topic.\n` +
        `• Live CMP will be fetched from NSE/Yahoo.\n` +
        `• Signal will be automatically validated, stored in Multi-DB, and routed to topic feeds.\n\n` +
        `*Commands:*\n` +
        `• \`/status\` - Ingestion and bot heartbeat\n` +
        `• \`/signals\` - Recent active trades with CMP\n` +
        `• \`/doubts\` - Pending ambiguous tickers\n` +
        `• \`/resolve <ID> <SYMBOL>\` - Clarify ticker`;
      botInstance.sendMessage(chatId, welcome, { parse_mode: 'Markdown' });
    });

    // Command: /status
    botInstance.onText(/\/status/, (msg) => {
      const chatId = msg.chat.id;
      const reply = `🤖 *Telegram Ingestion Engine Status*\n━━━━━━━━━━━━━━━━━━━━━━\n` +
        `• Status: *Active & Polling* 🟢\n` +
        `• Started At: _${stats.startedAt}_\n` +
        `• Messages Processed: *${stats.messagesReceived}*\n` +
        `• Signals Ingested: *${stats.signalsIngested}*\n` +
        `• Last Signal: _${stats.lastSignalAt || 'None yet'}_\n` +
        `• Pending Clarifications: *${pendingQuestionMap.size}*`;
      botInstance.sendMessage(chatId, reply, { parse_mode: 'Markdown' });
    });

    // Command: /signals
    botInstance.onText(/\/signals/, async (msg) => {
      const chatId = msg.chat.id;
      try {
        const signals = await getAllSignals();
        const top = signals.slice(0, 8);
        if (top.length === 0) {
          return botInstance.sendMessage(chatId, 'No signals recorded yet.');
        }
        let reply = `📊 *Recent Signals (${signals.length} total):*\n━━━━━━━━━━━━━━━━━━━━━━\n`;
        top.forEach((s, idx) => {
          const cmp = s.currentCMP ? `₹${s.currentCMP}` : 'N/A';
          reply += `${idx + 1}. *[${s.action}] ${s.symbol}* | CMP: *${cmp}* | Tgt: ₹${s.target1 || s.entryPrice || '-'}\n` +
            `   Rating: ${s.rating ? '⭐'.repeat(Math.round(s.rating)) : 'Unrated'} | Status: _${s.status || 'ACTIVE'}_\n\n`;
        });
        botInstance.sendMessage(chatId, reply, { parse_mode: 'Markdown' });
      } catch (err) {
        botInstance.sendMessage(chatId, `❌ Error: ${err.message}`);
      }
    });

    // Command: /doubts
    botInstance.onText(/\/doubts/, async (msg) => {
      const chatId = msg.chat.id;
      try {
        const doubts = await getPendingClarifications();
        if (doubts.length === 0) {
          return botInstance.sendMessage(chatId, '✅ No pending ticker doubts. All company names are resolved!');
        }
        let reply = `❓ *Pending Doubts (${doubts.length}):*\n━━━━━━━━━━━━━━━━━━━━━━\n`;
        doubts.forEach((d, idx) => {
          reply += `${idx + 1}. *"${d.companyName}"* (${d.action} @ ₹${d.entryPrice || '-'})\n` +
            `   👉 Reply or send: \`/resolve ${d.signalId} <NSE_SYMBOL>\`\n\n`;
        });
        botInstance.sendMessage(chatId, reply, { parse_mode: 'Markdown' });
      } catch (err) {
        botInstance.sendMessage(chatId, `❌ Error: ${err.message}`);
      }
    });

    // Command: /resolve [ID] [SYMBOL]
    botInstance.onText(/\/resolve\s+(\S+)\s+(\S+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const signalId = match[1];
      const symbol = match[2].toUpperCase().trim();
      try {
        const quote = await getLiveQuote(symbol);
        const updated = await resolveClarification(signalId, symbol, `Resolved by Telegram user ${msg.from?.username || msg.from?.id}`);
        if (updated) {
          const cmpText = quote ? `(CMP: ₹${quote.ltp})` : '';
          botInstance.sendMessage(chatId, `✅ Successfully resolved signal to *${symbol}* ${cmpText}!`, { parse_mode: 'Markdown' });
        } else {
          botInstance.sendMessage(chatId, `⚠️ Could not find pending signal ID: ${signalId}`);
        }
      } catch (err) {
        botInstance.sendMessage(chatId, `❌ Error resolving: ${err.message}`);
      }
    });

    // Main Ingestion Listener: handles messages and channel posts via unified processor
    const handleIncomingMessage = async (msg) => {
      try {
        await processIncomingTelegramMessage(msg, botInstance);
      } catch (err) {
        logger.warn('Telegram incoming message processing error:', { error: err.message });
      }
    };

    botInstance.on('message', handleIncomingMessage);
    botInstance.on('channel_post', handleIncomingMessage);
    botInstance.on('edited_message', handleIncomingMessage);

    return { success: true, status: 'running', stats };
  } catch (err) {
    logger.error('Failed to start Telegram Ingestion poller:', { error: err.message });
    return { success: false, error: err.message };
  }
}

/**
 * Manual / Webhook fallback ingestion for WhatsApp or Telegram Forward text
 */
async function ingestTelegramTextPayload({ text, group = 'SOIC 3yr Research (Manual Fwd)', sender = 'Manual Forward', topicName = 'Forward' } = {}) {
  if (!text || !String(text).trim()) {
    throw new Error('Message text is required');
  }
  const fakeMsg = {
    message_id: `WEB_${Date.now()}`,
    date: Math.floor(Date.now() / 1000),
    chat: { id: '-1004332585915', username: 'dealsequity', title: group },
    from: { first_name: sender },
    message_thread_id: 6,
    reply_to_message: { forum_topic_created: { name: topicName } },
    text: String(text).trim()
  };
  return processIncomingTelegramMessage(fakeMsg, null);
}

/**
 * Route individual signal to its designated topic
 */
async function routeSignalToTopic(sig) {
  const config = getTelegramConfig();
  if (!config.stocks?.channelId) return;

  const rating = Number(sig.rating || 0);

  // 1. High conviction topic (4-5 stars)
  if (rating >= 4 && config.stocks.topics?.high_conviction) {
    const text = `⭐ *4-5★ High Conviction Signal Ingested*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `*${sig.symbol}* (${sig.companyName || sig.symbol})\n` +
      `• Call: *${sig.action}* @ ₹${sig.entryPrice || '-'}\n` +
      `• Live CMP: *₹${sig.currentCMP || 'Pending'}* (${sig.cmpChangePercent || '0'}%)\n` +
      `• Target: *₹${sig.target1 || '-'}* | SL: *₹${sig.stopLoss || '-'}\n` +
      `• Rating: ${'⭐'.repeat(Math.round(rating))} (${rating}/5)\n` +
      `• Horizon: _${sig.callType || 'Positional'}_\n` +
      `• Source: _${sig.source}_\n` +
      `• Status: *${sig.status || 'IN_BUY_RANGE'}*`;

    await dispatchToTopic('stocks', 'high_conviction', text);
    return;
  }

  // 2. Buy Trades topic
  if (sig.action === 'BUY' && config.stocks.topics?.buy_trades) {
    const text = `🟢 *Buy Trade Signal Ingested*\n` +
      `*${sig.symbol}* @ ₹${sig.entryPrice || '-'}\n` +
      `• CMP: *₹${sig.currentCMP || 'Pending'}* | Target: *₹${sig.target1 || '-'}*\n` +
      `• Source: _${sig.source}_ | Status: *${sig.status}*`;
    await dispatchToTopic('stocks', 'buy_trades', text);
    return;
  }

  // 3. Sell / Exit Trades topic
  if ((sig.action === 'SELL' || sig.action === 'PARTIAL_EXIT' || sig.action === 'COMPLETE_EXIT') && config.stocks.topics?.sell_trades) {
    const text = `🎯 *Exit / Sell Trade Ingested*\n` +
      `*${sig.symbol}* (${sig.action}) @ ₹${sig.entryPrice || '-'}\n` +
      `• CMP: *₹${sig.currentCMP || 'Pending'}*\n` +
      `• Source: _${sig.source}_`;
    await dispatchToTopic('stocks', 'sell_trades', text);
  }
}

/**
 * Get current Ingestion status
 */
function getTelegramIngestionStatus() {
  return {
    isPolling,
    hasBotInstance: !!botInstance,
    stats,
    pendingDoubtsCount: pendingQuestionMap.size
  };
}

module.exports = {
  startTelegramIngestion,
  processIncomingTelegramMessage,
  ingestTelegramTextPayload,
  getTelegramIngestionStatus,
  routeSignalToTopic
};
