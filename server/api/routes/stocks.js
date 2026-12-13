const express = require('express');
const router = express.Router();
const { getModuleLogger } = require('../../../logger/logger');
// Lazy-loaded getGoogleSheetRecommendations (heavy module)
const {
  getAllSignals,
  updateSignal,
  getPendingClarifications,
  resolveClarification,
  saveSignals,
  getRawMessages,
  purgeDuplicateRawMessages,
  deleteRawMessage,
  deleteRawMessagesBulk,
  findWhatsAppDuplicatesAndNoise,
  isDeletedRawMessage,
  getSheetSnapshots,
  getWhatsAppScrapeStatus,
  getResearchWebsites,
  saveResearchWebsite,
  deleteResearchWebsite,
  getAllStockIntel,
  getStockIntel,
  memoryDB
} = require('../../../database/stocksMultiDB');
const { getLiveQuote, resolveSignalTickerAndQuote } = require('../../../services/marketQuoteService');
const { parseStockMessage, generateSignalId } = require('../../../services/stockSignalParser');
const { generateBestInsights } = require('../../../services/stockInsightsAggregator');
// Lazy-loaded extractActiveWhatsAppChat and extractGoogleSheetSignals to respect 512MB RAM cloud budget
const { 
  checkAndTriggerSignalNotification, 
  evaluateAllSignalAlerts, 
  getTriggeredNotifications 
} = require('../../../services/stockAlertNotificationService');
const { 
  refreshQuotesNow, 
  refreshPrioritizedQuotesNow,
  startAutoRefresher, 
  stopAutoRefresher, 
  getRefresherStatus 
} = require('../../../services/marketQuoteRefresher');
const { 
  getTelegramConfig, 
  saveTelegramConfig, 
  sendRawTelegramMessage, 
  resolveDestination,
  dispatchGroupedTradeAlerts
} = require('../../../services/genericTelegramDispatcher');

const logger = getModuleLogger('stocks-api');

// ─────────────────────────────────────────────────────────────
// EQUITY HUB ENDPOINTS
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/stocks/equity/signals
 * Get all parsed trade signals enriched with real-time CMP
 */
router.get('/equity/signals', async (req, res, next) => {
  try {
    const { action, status, source } = req.query;
    const signals = await getAllSignals({ action, status, source });

    res.json({
      success: true,
      count: signals.length,
      data: signals,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error fetching equity signals, returning memory fallback', { error: error.message });
    try {
      const fallbackList = Object.values(memoryDB.signals || {});
      return res.json({
        success: true,
        count: fallbackList.length,
        data: fallbackList,
        fallback: true,
        timestamp: new Date().toISOString()
      });
    } catch (_) {}
    next(error);
  }
});

/**
 * GET /api/stocks/equity/insights
 * Get top high-conviction "Best Insights" across recommendation engines
 */
router.get('/equity/insights', async (req, res, next) => {
  try {
    const insights = await generateBestInsights();
    res.json({
      success: true,
      count: insights.length,
      data: insights,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error generating equity insights, returning memory fallback', { error: error.message });
    try {
      const fallbackInsights = memoryDB.insights || [];
      return res.json({
        success: true,
        count: fallbackInsights.length,
        data: fallbackInsights,
        fallback: true,
        timestamp: new Date().toISOString()
      });
    } catch (_) {}
    next(error);
  }
});

/**
 * POST /api/stocks/equity/extract-whatsapp
 * Trigger live extraction from WhatsApp Web for target groups (SOIC 3yr Research & Watchlist model)
 */
router.post('/equity/extract-whatsapp', async (req, res, next) => {
  try {
    const { extractMultipleWhatsAppChats } = require('../../../services/whatsappLiveExtractor');
    const port = req.body.port ? parseInt(req.body.port, 10) : 9223;
    const groups = req.body.groups && Array.isArray(req.body.groups) ? req.body.groups : undefined;
    const result = await extractMultipleWhatsAppChats({ port, groups });
    res.json(result);
  } catch (error) {
    logger.error('Error in WhatsApp multi-group extraction endpoint', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/whatsapp-groups-status
 * Get the latest scrape timestamp and metadata for WhatsApp groups (SOIC 3yr Research & Watchlist model)
 */
router.get('/equity/whatsapp-groups-status', async (req, res, next) => {
  try {
    const status = await getWhatsAppScrapeStatus();
    res.json({
      success: true,
      data: status,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error fetching WhatsApp groups status', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/stocks/equity/extract-sheets
 * Trigger live extraction from Google Sheet open on Chrome port 9223 (or custom)
 */
router.post('/equity/extract-sheets', async (req, res, next) => {
  try {
    const { extractGoogleSheetSignals } = require('../../../services/googleSheetLiveExtractor');
    const port = req.body.port ? parseInt(req.body.port, 10) : 9223;
    const result = await extractGoogleSheetSignals({ port });
    res.json(result);
  } catch (error) {
    logger.error('Error in Google Sheet live extraction endpoint', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/stocks/equity/parse-text
 * Test-parse raw text and optionally store to database
 */
router.post('/equity/parse-text', async (req, res, next) => {
  try {
    const { text, source, saveToDB } = req.body;
    if (!text) {
      return res.status(400).json({ success: false, message: 'Text field is required' });
    }

    const parseResult = parseStockMessage(text, {
      source: source || 'Manual Input',
      timestamp: new Date().toISOString()
    });

    if (parseResult.isTradeSignal && parseResult.signals.length > 0) {
      // Auto-resolve any unmapped tickers via trusted web sources & enrich with CMP
      const enriched = await Promise.all(
        parseResult.signals.map(async (sig) => {
          const resolved = await resolveSignalTickerAndQuote(sig);
          if (resolved?.symbol) {
            resolved.id = generateSignalId(resolved.symbol, resolved.action, resolved.entryPrice, resolved.timestamp, resolved.source);
          }
          return resolved;
        })
      );

      if (saveToDB) {
        await saveSignals(enriched);
      }

      return res.json({
        success: true,
        isTradeSignal: true,
        signals: enriched,
        rawText: text
      });
    }

    res.json({
      success: true,
      isTradeSignal: false,
      reason: parseResult.reason || 'No stock signal patterns recognized',
      signals: [],
      rawText: text
    });
  } catch (error) {
    logger.error('Error parsing text endpoint', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/clarifications
 * Get pending doubts/unclear stock names
 */
router.get('/equity/clarifications', async (req, res, next) => {
  try {
    const doubts = await getPendingClarifications();
    res.json({
      success: true,
      count: doubts.length,
      data: doubts
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/stocks/equity/resolve-clarification
 * Resolve a doubt question by mapping to correct NSE symbol
 */
router.post('/equity/resolve-clarification', async (req, res, next) => {
  try {
    const { signalId, symbol, notes } = req.body;
    if (!signalId || !symbol) {
      return res.status(400).json({ success: false, message: 'signalId and symbol are required' });
    }

    const updated = await resolveClarification(signalId, symbol, notes || 'Resolved via web dashboard');
    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stocks/equity/quote/:symbol
 * Get live market quote from Yahoo Finance
 */
router.get('/equity/quote/:symbol', async (req, res, next) => {
  try {
    const { symbol } = req.params;
    const quote = await getLiveQuote(symbol);
    if (!quote) {
      return res.status(404).json({ success: false, message: `Could not fetch quote for ${symbol}` });
    }
    res.json({ success: true, data: quote });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stocks/equity/notifications
 * Get real-time triggered alerts sorted strictly descending by timestamp (latest first)
 */
router.get('/equity/notifications', async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '80', 10) || 80, 200);
    const notifications = await getTriggeredNotifications(limit);
    res.json({
      success: true,
      count: notifications.length,
      data: notifications,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error fetching equity notifications', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/whatsapp-feed
 * Get deduplicated WhatsApp & Telegram-forwarded messages across all groups (sorted descending by timestamp)
 * Also backfills any stored WhatsApp research signals so full history renders even when Chrome 9223 is down.
 */
router.get('/equity/whatsapp-feed', async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '300', 10) || 300, 500);
    const messages = await getRawMessages(limit, 'whatsapp');

    // Backfill any WhatsApp signals whose rawText is not yet represented in rawMessages
    const existingNormSet = new Set(
      messages.map(m => `${(m.chatTitle || m.source || '').toLowerCase()}|${(m.text || '').toLowerCase().replace(/\s+/g, ' ').trim()}`)
    );
    const existingTextSet = new Set(
      messages.map(m => (m.text || '').toLowerCase().replace(/\s+/g, ' ').trim())
    );

    const allSignals = await getAllSignals().catch(() => []);
    const backfilled = [];
    for (const s of allSignals) {
      const src = (s.source || '').toLowerCase();
      if (!src.includes('whatsapp') || !s.rawText) continue;
      const archId = `SIG_ARCHIVE_${s.id}`;
      if (isDeletedRawMessage(archId)) continue;
      const normTxt = s.rawText.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!normTxt || existingTextSet.has(normTxt)) continue;
      const grpName = s.whatsappGroup === 'Watchlist' || src.includes('watchlist')
        ? 'Watchlist model'
        : (s.whatsappGroup === 'SOIC' || src.includes('soic') ? 'SOIC 3yr Research' : (s.source || 'WhatsApp Archive'));
      existingTextSet.add(normTxt);
      backfilled.push({
        id: archId,
        source: `WhatsApp: ${grpName}`,
        sourceType: 'whatsapp',
        chatTitle: grpName,
        header: s.rawHeader || null,
        sender: s.sender || grpName,
        text: s.rawText,
        timestamp: s.timestamp || s.updatedAt || new Date().toISOString(),
        matchedSymbols: s.symbol ? [s.symbol] : [],
        isTradeSignal: true,
        action: s.action || null,
        fromSignalArchive: true
      });
    }

    const combined = [...messages, ...backfilled]
      .map(m => {
        const cleanChat = String(m.chatTitle || m.source || 'WhatsApp')
          .replace(/^WhatsApp:\s*/i, '')
          .trim() || 'WhatsApp';
        return { ...m, chatTitle: cleanChat };
      })
      .sort((a, b) => (new Date(b.timestamp || 0).getTime() || 0) - (new Date(a.timestamp || 0).getTime() || 0))
      .slice(0, limit);

    const groupsSummary = {};
    combined.forEach(m => {
      const grp = m.chatTitle || 'WhatsApp';
      groupsSummary[grp] = (groupsSummary[grp] || 0) + 1;
    });

    res.json({
      success: true,
      count: combined.length,
      groupsSummary,
      data: combined,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error fetching WhatsApp feed', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/stocks/equity/dedup-whatsapp
 * Permanently purge duplicate WhatsApp raw_messages in local & Firebase store
 */
router.post('/equity/dedup-whatsapp', async (req, res, next) => {
  try {
    const result = await purgeDuplicateRawMessages();
    res.json({
      success: true,
      data: result,
      message: `Removed ${result.removedCount} duplicate WhatsApp message(s). Retained ${result.afterCount} unique messages.`
    });
  } catch (error) {
    logger.error('Error deduplicating WhatsApp messages', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/whatsapp-duplicates
 * Suggest duplicate / cross-posted / personal noise WhatsApp messages for review & selective deletion
 */
router.get('/equity/whatsapp-duplicates', async (req, res, next) => {
  try {
    const report = await findWhatsAppDuplicatesAndNoise();
    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    logger.error('Error scanning WhatsApp duplicates:', { error: error.message });
    next(error);
  }
});

/**
 * DELETE /api/stocks/equity/whatsapp-feed/:id
 * Delete a single WhatsApp or Telegram-forwarded message permanently
 */
router.delete('/equity/whatsapp-feed/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await deleteRawMessage(id, req.body || {});
    res.json({
      success: true,
      data: result,
      message: `Deleted WhatsApp message (${id}).`
    });
  } catch (error) {
    logger.error('Error deleting WhatsApp message:', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/stocks/equity/whatsapp-feed/delete-bulk
 * Delete multiple selected / suggested duplicate WhatsApp messages
 */
router.post('/equity/whatsapp-feed/delete-bulk', async (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : (Array.isArray(req.body?.ids) ? req.body.ids : []);
    const result = await deleteRawMessagesBulk(items);
    res.json({
      success: true,
      data: result,
      message: `Deleted ${result.deletedCount} WhatsApp message(s).`
    });
  } catch (error) {
    logger.error('Error bulk deleting WhatsApp messages:', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/telegram-status
 * Check Telegram ingestion listener & Forward Topic (Topic 6) configuration status
 */
router.get('/equity/telegram-status', (req, res) => {
  const { getTelegramIngestionStatus } = require('../../../services/telegramTradeIngestionService');
  const config = getTelegramConfig();
  res.json({
    success: true,
    data: {
      ...getTelegramIngestionStatus(),
      channel: config?.stocks?.channelId || '@dealsequity',
      chatId: config?.stocks?.chatId || '-1004332585915',
      topics: config?.stocks?.topics || {}
    }
  });
});

/**
 * POST /api/stocks/equity/telegram-ingest
 * Direct / Forward fallback ingestion endpoint when WhatsApp port 9223 is down
 */
router.post('/equity/telegram-ingest', async (req, res, next) => {
  try {
    const { text, group, sender, topicName } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, error: 'Message text is required.' });
    }
    const { ingestTelegramTextPayload } = require('../../../services/telegramTradeIngestionService');
    const result = await ingestTelegramTextPayload({ text, group, sender, topicName });
    res.json({
      success: true,
      data: result,
      message: result.signalsIngested > 0
        ? `Ingested ${result.signalsIngested} trade signal(s) & saved to feed.`
        : 'Message saved to WhatsApp/Forward feed archive.'
    });
  } catch (error) {
    logger.error('Error in telegram-ingest endpoint', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/sheet-snapshots
 * Get latest captured Google Sheet tab screenshots & metadata (for reference modal previews)
 */
router.get('/equity/sheet-snapshots', async (req, res, next) => {
  try {
    const snapshots = await getSheetSnapshots();
    res.json({
      success: true,
      data: snapshots,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error fetching Google Sheet snapshots', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/stocks/equity/trigger-check
 * Force real-time CMP evaluation across all stored signals and dispatch alerts
 */
router.post('/equity/trigger-check', async (req, res, next) => {
  try {
    const rawSignals = await getAllSignals();
    // Refresh live CMP for all active signals
    const enriched = await Promise.all(
      rawSignals.map(async (sig) => {
        try {
          const quote = await getLiveQuote(sig.symbol);
          return evaluateSignalWithCMP(sig, quote) || sig;
        } catch (e) {
          return sig;
        }
      })
    );

    const triggered = await evaluateAllSignalAlerts(enriched);
    const allNotifications = await getTriggeredNotifications(50);

    res.json({
      success: true,
      triggeredNowCount: triggered.length,
      triggeredNow: triggered,
      notifications: allNotifications,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error triggering equity check', { error: error.message });
    next(error);
  }
});

/**
 * PUT /api/stocks/equity/signals/:id/status
 * Manually update status of a signal (e.g. CLOSED, ACTIVE, TGT1_HIT)
 */
router.put('/equity/signals/:id/status', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, note } = req.body;
    const updated = await updateSignal(id, { status, manualNote: note });
    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

// ─────────────────────────────────────────────────────────────
// LEGACY / PORTAL ENDPOINTS (Preserved for compatibility)
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/stocks/zerodha
 * Get Zerodha holdings data
 */
router.get('/zerodha', async (req, res, next) => {
  try {
    const admin = require('firebase-admin');
    try {
      const db = admin.database();
      const snapshot = await db.ref('stocks/zerodha').once('value');
      const data = snapshot.val();
      
      if (data) {
        return res.json({
          success: true,
          data: Array.isArray(data) ? data : Object.values(data),
          source: 'firebase',
          timestamp: new Date().toISOString()
        });
      }
    } catch (firebaseError) {
      logger.warn('Could not fetch from Firebase', { error: firebaseError.message });
    }

    res.json({
      success: false,
      message: 'Zerodha data requires active driver session or stored Firebase data.'
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stocks/recommendations
 * Get stock recommendations from Google Sheets / Firebase
 */
router.get('/recommendations', async (req, res, next) => {
  try {
    const admin = require('firebase-admin');
    try {
      const db = admin.database();
      const snapshot = await db.ref('stocks/recommendations').once('value');
      const data = snapshot.val();
      
      if (data) {
        return res.json({
          success: true,
          data: Array.isArray(data) ? data : Object.values(data),
          source: 'firebase',
          timestamp: new Date().toISOString()
        });
      }
    } catch (firebaseError) {
      logger.warn('Could not fetch recommendations from Firebase', { error: firebaseError.message });
    }

    try {
      const getGoogleSheetRecommendations = require('../../../Stock/Scheduler/getGoogleSheetRecommendations');
      const recommendations = await getGoogleSheetRecommendations();
      return res.json({
        success: true,
        data: recommendations,
        source: 'google-sheets',
        timestamp: new Date().toISOString()
      });
    } catch (gsError) {
      logger.warn('Google Sheets not available, falling back to empty list', { error: gsError.message });
      return res.json({ success: true, data: [], source: 'fallback' });
    }
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stocks
 * Overview summary of all stocks data
 */
router.get('/', async (req, res, next) => {
  try {
    const signals = await getAllSignals();
    const insights = await generateBestInsights();
    res.json({
      success: true,
      data: {
        totalSignals: signals.length,
        totalInsights: insights.length,
        recentSignals: signals.slice(0, 5),
        topInsights: insights.slice(0, 5)
      }
    });
  } catch (error) {
    next(error);
  }
});

// ─────────────────────────────────────────────────────────────
// CMP REFRESHER & TELEGRAM TOPICS ENDPOINTS
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/stocks/equity/refresh-quotes
 * Force instant quote refresh for all stocks in Multi-DB
 */
router.post('/equity/refresh-quotes', async (req, res, next) => {
  try {
    const force = req.body?.force !== false;
    const prioritized = req.body?.prioritized === true || req.query?.prioritized === 'true';
    const result = prioritized 
      ? await refreshPrioritizedQuotesNow(force)
      : await refreshQuotesNow(force);
    res.json({
      success: result.status === 'success',
      data: result
    });
  } catch (error) {
    logger.error('Error in refresh-quotes endpoint', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/stocks/equity/refresher-status
 * Get status of background quote refresher
 */
router.get('/equity/refresher-status', (req, res) => {
  try {
    const status = getRefresherStatus();
    res.json({ success: true, data: status });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/refresher-start
 * Start background automatic quote refresher
 */
router.post('/equity/refresher-start', (req, res) => {
  try {
    const intervalSec = Number(req.body?.intervalSeconds) || 30;
    const status = startAutoRefresher(intervalSec * 1000);
    res.json({ success: true, data: status });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/refresher-stop
 * Stop background automatic quote refresher
 */
router.post('/equity/refresher-stop', (req, res) => {
  try {
    const status = stopAutoRefresher();
    res.json({ success: true, data: status });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/equity/telegram-config
 * Get current Telegram topics configuration
 */
router.get('/equity/telegram-config', (req, res) => {
  try {
    const config = getTelegramConfig();
    res.json({ success: true, data: config });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/telegram-config
 * Update Telegram topics / channel configuration
 */
router.post('/equity/telegram-config', (req, res) => {
  try {
    const { domain = 'stocks', channelId, topics, batching, alertThresholds } = req.body;
    const config = getTelegramConfig();

    if (!config[domain]) {
      config[domain] = {};
    }

    if (channelId !== undefined) {
      // Ensure never set to @dealshubglobal for stocks
      if (domain === 'stocks' && channelId === '@dealshubglobal') {
        return res.status(400).json({
          success: false,
          message: 'Cannot set stocks channel to @dealshubglobal. Please provide your dedicated stocks group/channel ID.'
        });
      }
      config[domain].channelId = channelId.trim();
    }

    if (topics && typeof topics === 'object') {
      config[domain].topics = {
        ...config[domain].topics,
        ...topics
      };
    }

    if (batching && typeof batching === 'object') {
      config[domain].batching = {
        ...config[domain].batching,
        ...batching
      };
    }

    if (alertThresholds && typeof alertThresholds === 'object') {
      config[domain].alertThresholds = {
        ...config[domain].alertThresholds,
        ...alertThresholds
      };
    }

    const saved = saveTelegramConfig(config);
    if (!saved) {
      return res.status(500).json({ success: false, message: 'Failed to write configuration file.' });
    }

    res.json({ success: true, data: config[domain] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/telegram-test
 * Send a test message or sample trade digest to specified topic
 */
router.post('/equity/telegram-test', async (req, res) => {
  try {
    const { domain = 'stocks', topic = 'high_conviction', customText } = req.body;
    const dest = resolveDestination(domain, topic);

    if (!dest.isConfigured) {
      return res.status(400).json({
        success: false,
        message: `Telegram target for "${domain}" is not configured yet. Please enter your Group/Channel ID first.`
      });
    }

    const sampleText = customText || (
      `🧪 *TEST MESSAGE - EQUITY HUB TOPIC TEST*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• Target Topic: *${topic}*\n` +
      `• Thread ID: \`${dest.threadId || 'Default'}\`\n` +
      `• Routing System: Generic Multi-Domain Dispatcher\n` +
      `• Status: Connection & Topic Routing Successful! ✅\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}_`
    );

    const sendRes = await sendRawTelegramMessage(dest.targetChatId, sampleText, dest.threadId);
    res.json(sendRes);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// STOCKS MASTER SCHEDULER & TELEGRAM INGESTION ENDPOINTS
// ─────────────────────────────────────────────────────────────
const {
  startMasterScheduler,
  stopMasterScheduler,
  getSchedulerState,
  runWhatsAppScheduledJob,
  runCMPRefresherJob,
  runGoogleSheetsScheduledJob
} = require('../../../services/stocksMasterScheduler');

/**
 * GET /api/stocks/scheduler/status
 */
router.get('/scheduler/status', (req, res) => {
  res.json({
    success: true,
    data: getSchedulerState()
  });
});

/**
 * POST /api/stocks/scheduler/start
 */
router.post('/scheduler/start', (req, res) => {
  const result = startMasterScheduler();
  res.json(result);
});

/**
 * POST /api/stocks/scheduler/stop
 */
router.post('/scheduler/stop', (req, res) => {
  const result = stopMasterScheduler();
  res.json({
    ...result,
    isMasterActive: true,
    message: 'Stocks Master Scheduler is permanently locked in Always-Active mode.'
  });
});

/**
 * POST /api/stocks/sync-trigger (and alias /equity/sync-trigger)
 * Webhook/trigger endpoint called whenever local scripts (e.g. WhatsApp/Sheets 9223 extractors)
 * push fresh advisory or holdings data to Firebase RTDB.
 * Forces server to instantly:
 * 1. Reload signals from Firebase RTDB
 * 2. Run high-frequency CMP quote updates for active holdings
 * 3. Evaluate user portfolio alerts and dispatch Telegram alerts if thresholds met
 */
router.post(['/sync-trigger', '/equity/sync-trigger'], async (req, res) => {
  try {
    logger.info('⚡ Stocks Sync Trigger received from local extractor/webhook. Initiating immediate synchronization...');
    
    // 1. Trigger CMP refresher for all stocks
    const { runCMPRefresherJob } = require('../../../services/stocksMasterScheduler');
    const refreshResult = await runCMPRefresherJob();
    
    // 2. Evaluate User Portfolio Alerts across all registered users
    let evaluatedUsers = 0;
    try {
      const { evaluateAllUserPortfolios } = require('../../../services/userPortfolioAlertService');
      const evalRes = await evaluateAllUserPortfolios({ forceCheck: true });
      evaluatedUsers = evalRes?.evaluatedCount || 0;
    } catch (e) {
      logger.warn('Portfolio alert evaluation during sync-trigger warning:', e.message);
    }

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      message: 'Immediate market synchronization complete',
      cmpRefreshed: refreshResult?.refreshedCount || 0,
      portfoliosEvaluated: evaluatedUsers,
      schedulerState: getSchedulerState()
    });
  } catch (err) {
    logger.error('Error handling stocks sync-trigger', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/stocks/scheduler/trigger-whatsapp
 */
router.post('/scheduler/trigger-whatsapp', async (req, res) => {
  try {
    await runWhatsAppScheduledJob();
    res.json({ success: true, state: getSchedulerState() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/stocks/scheduler/trigger-cmp
 */
router.post('/scheduler/trigger-cmp', async (req, res) => {
  try {
    await runCMPRefresherJob();
    res.json({ success: true, state: getSchedulerState() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/stocks/scheduler/trigger-sheets
 */
router.post('/scheduler/trigger-sheets', async (req, res) => {
  try {
    await runGoogleSheetsScheduledJob();
    res.json({ success: true, state: getSchedulerState() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// USER PORTFOLIO & PERSONALIZED STRATEGY ALERTS ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────

const {
  getUserPortfolio,
  createUserPortfolio,
  saveUserPortfolio,
  updateStrategySettings,
  addOrUpdateHolding,
  deleteHolding,
  bulkImportHoldings,
  getAllUserPortfolios,
  getUserFavorites,
  toggleUserFavorite,
  setUserFavorites,
  getUserExcludedStocks,
  toggleUserExcludedStock,
  setUserExcludedStocks,
  setStockSaturation
} = require('../../../database/userPortfolioDB');
const { evaluateUserPortfolio } = require('../../../services/userPortfolioAlertService');
const { parseBrokerExcel } = require('../../../services/brokerExcelParser');
const { sendWhatsAppDirectMessage } = require('../../../services/whatsappStockAlertService');

/**
 * GET /api/stocks/portfolio/users
 * List all known user portfolios across all devices (Firebase RTDB synced)
 */
router.get('/portfolio/users', async (req, res) => {
  try {
    const forceSync = req.query.sync === 'true' || req.query.sync === true;
    const portfolios = await getAllUserPortfolios({ forceRemoteSync: forceSync });
    const list = (portfolios || []).map(p => ({
      userId: p.userId,
      telegramUsername: p.strategySettings?.telegramUsername || p.telegram?.username || '',
      holdingsCount: (p.holdings || []).length,
      favoritesCount: (p.favorites || []).length,
      excludedCount: (p.excludedStocks || []).length,
      favorites: Array.isArray(p.favorites) ? p.favorites : [],
      excludedStocks: Array.isArray(p.excludedStocks) ? p.excludedStocks : [],
      mode: p.strategySettings?.portfolioMode || 'RIGOROUS',
      notificationScope: p.strategySettings?.notificationScope || 'ALL',
      saturationAmount: p.strategySettings?.defaultStockSaturation || 30000,
      enableTopSaturation: p.strategySettings?.enableTopSaturation !== false,
      enableLowerSaturation: Boolean(p.strategySettings?.enableLowerSaturation),
      defaultLowerSaturation: p.strategySettings?.defaultLowerSaturation ?? 20000,
      updatedAt: p.updatedAt
    }));
    res.json({ success: true, count: list.length, data: list });
  } catch (error) {
    logger.error('Error listing user portfolios:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/users
 * Register or sync a user profile across devices via Firebase RTDB
 */
router.post('/portfolio/users', async (req, res) => {
  try {
    const { userId, dematAccounts, strategySettings, telegram } = req.body;
    if (!userId || !String(userId).trim()) {
      return res.status(400).json({ success: false, error: 'User ID is required' });
    }
    const cleanId = String(userId).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const created = await createUserPortfolio(cleanId, { dematAccounts, strategySettings, telegram });
    res.json({
      success: true,
      data: {
        userId: created.userId,
        holdingsCount: (created.holdings || []).length,
        strategySettings: created.strategySettings,
        updatedAt: created.updatedAt
      },
      message: `User profile "${cleanId}" successfully created and synced to cloud.`
    });
  } catch (error) {
    logger.error('Error creating user profile:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/portfolio
 * Get user's stock portfolio, holdings, Demat accounts, and strategy settings
 */
router.get('/portfolio', async (req, res) => {
  try {
    const userId = req.query.userId || req.query.user || req.headers['x-user-id'] || 'default_user';
    const forceSync = req.query.sync === 'true' || req.query.sync === true;
    const portfolio = await getUserPortfolio(userId, { forceRemoteSync: forceSync });
    res.json({
      success: true,
      data: portfolio,
      syncedAt: portfolio.updatedAt
    });
  } catch (error) {
    logger.error('Error fetching user portfolio:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/settings
 * Update strategy settings, WhatsApp & Telegram configuration for user
 */
router.post('/portfolio/settings', async (req, res) => {
  try {
    const { userId = 'default_user', telegram, whatsapp, strategySettings, dematAccounts } = req.body;
    const updates = {};
    if (telegram) updates.telegram = telegram;
    if (whatsapp) updates.whatsapp = whatsapp;
    if (dematAccounts && Array.isArray(dematAccounts)) updates.dematAccounts = dematAccounts;

    let saved = await saveUserPortfolio(userId, updates);
    if (strategySettings) {
      saved = await updateStrategySettings(userId, strategySettings);
    }

    res.json({
      success: true,
      data: saved,
      message: 'Portfolio settings updated successfully.'
    });
  } catch (error) {
    logger.error('Error updating portfolio settings:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/test-telegram
 * Dispatch a live test notification to user's Telegram
 */
router.post('/portfolio/test-telegram', async (req, res) => {
  try {
    const { userId = 'default_user', chatId, username } = req.body;
    const portfolio = await getUserPortfolio(userId);
    const targetChatId = chatId || portfolio.telegram?.chatId || portfolio.strategySettings?.telegramChatId;

    if (!targetChatId) {
      return res.status(400).json({
        success: false,
        error: 'No Telegram Chat ID found. Please click "Connect Telegram Bot" or tap Start in @all1appbot first!'
      });
    }

    const testText = `🔔 *[TEST ALERT] DealsOptimised Stock Alerts Hub*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `Hello! Your 1-to-1 Telegram alerts are working perfectly.\n\n` +
      `• *Linked User*: \`${userId}\`\n` +
      `• *Chat ID*: \`${targetChatId}\`\n` +
      `• *Channels Active*: 🟢 Buy Dips • 🎯 Profit Targets • 🚨 Advisory Exits\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST_`;

    const result = await sendRawTelegramMessage(targetChatId, testText);
    res.json({
      success: result.success,
      message: result.success ? `Test Telegram message sent to Chat ID ${targetChatId}!` : 'Failed sending Telegram test',
      result
    });
  } catch (error) {
    logger.error('Error testing Telegram alert:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/test-whatsapp
 * Dispatch a live test notification to user's WhatsApp via local Chrome
 */
router.post('/portfolio/test-whatsapp', async (req, res) => {
  try {
    const { userId = 'default_user', phone } = req.body;
    const portfolio = await getUserPortfolio(userId);
    const targetPhone = phone || portfolio.strategySettings?.whatsappPhone || portfolio.whatsapp?.phone;

    if (!targetPhone) {
      return res.status(400).json({
        success: false,
        error: 'No WhatsApp phone number provided. Please enter your WhatsApp number (e.g. 919951797149).'
      });
    }

    const testText = `🔔 *[TEST ALERT] DealsOptimised Stock Alerts Hub*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `Hello! Your WhatsApp stock notifications are active and ready.\n\n` +
      `• *Linked User*: ${userId}\n` +
      `• *Anti-Spam*: Active (6h cooldown per stock • Max 5 alerts/day)\n` +
      `• *Channels Active*: 🟢 Buy Dips • 🎯 Profit Targets • 🚨 Advisory Exits\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST_`;

    const result = await sendWhatsAppDirectMessage(targetPhone, testText);
    res.json({
      success: true,
      message: `Test WhatsApp message sent to ${targetPhone}!`,
      result
    });
  } catch (error) {
    logger.error('Error testing WhatsApp alert:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/saturation
 * Set custom saturation point for a specific stock
 */
router.post('/portfolio/saturation', async (req, res) => {
  try {
    const {
      userId = 'default_user',
      symbol,
      saturationAmount,
      lowerSaturationAmount,
      topEnabled,
      lowerEnabled
    } = req.body;
    if (!symbol) {
      return res.status(400).json({ success: false, error: 'Stock symbol is required.' });
    }
    const saved = await setStockSaturation(userId, symbol, saturationAmount, {
      lowerSaturationAmount,
      topEnabled,
      lowerEnabled
    });
    res.json({
      success: true,
      data: saved.strategySettings,
      message: `Updated saturation settings for ${symbol}`
    });
  } catch (error) {
    logger.error('Error setting stock saturation:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/holdings
 * Add or update a stock holding
 */
router.post('/portfolio/holdings', async (req, res) => {
  try {
    const { userId = 'default_user', holding } = req.body;
    if (!holding || !holding.symbol) {
      return res.status(400).json({ success: false, error: 'Stock symbol is required.' });
    }

    const saved = await addOrUpdateHolding(userId, holding);
    res.json({
      success: true,
      data: saved,
      message: `Holding for ${holding.symbol} saved successfully.`
    });
  } catch (error) {
    logger.error('Error saving holding:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/stocks/portfolio/holdings/:id
 * Delete a stock holding
 */
router.delete('/portfolio/holdings/:id', async (req, res) => {
  try {
    const userId = req.query.userId || req.query.user || req.headers['x-user-id'] || 'default_user';
    const holdingId = req.params.id;

    const saved = await deleteHolding(userId, holdingId);
    res.json({
      success: true,
      data: saved,
      message: 'Holding deleted successfully.'
    });
  } catch (error) {
    logger.error('Error deleting holding:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/parse-excel
 * Parse uploaded Zerodha / Broker Excel or CSV file without modifying portfolio (Preview mode)
 */
router.post('/portfolio/parse-excel', async (req, res) => {
  try {
    const { fileBase64, fileName, dematAccount, rawText, filePath } = req.body;
    let input = fileBase64 || rawText || filePath;
    if (!input) {
      return res.status(400).json({ success: false, error: 'No file data provided (expected fileBase64, rawText, or filePath).' });
    }

    const result = parseBrokerExcel(input, { dematAccount, fileName });
    res.json({
      success: true,
      ...result,
      message: `Extracted ${result.totalHoldings} holdings from ${result.brokerDetected} Excel.`
    });
  } catch (error) {
    logger.error('Error parsing broker Excel:', { error: error.message });
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/upload-excel
 * Parse and immediately import Zerodha / Broker Excel holdings into user's portfolio
 */
router.post('/portfolio/upload-excel', async (req, res) => {
  try {
    const { userId = 'default_user', fileBase64, fileName, dematAccount, replaceExisting = false, rawText, filePath } = req.body;
    let input = fileBase64 || rawText || filePath;
    if (!input) {
      return res.status(400).json({ success: false, error: 'No file data provided (expected fileBase64, rawText, or filePath).' });
    }

    const parseResult = parseBrokerExcel(input, { dematAccount, fileName });
    const importResult = await bulkImportHoldings(userId, parseResult.holdings, replaceExisting);

    // Trigger instant evaluation in background
    evaluateUserPortfolio(userId, { dispatchTelegram: false, forceCheck: true }).catch(() => {});

    res.json({
      success: true,
      brokerDetected: parseResult.brokerDetected,
      sheetName: parseResult.sheetName,
      extractedHoldings: parseResult.totalHoldings,
      totalInvested: parseResult.totalInvested,
      totalCurrentValue: parseResult.totalCurrentValue,
      totalPnl: parseResult.totalPnl,
      totalPnlPercent: parseResult.totalPnlPercent,
      importResult,
      firebaseSynced: importResult.firebaseSynced,
      message: `Successfully extracted and imported ${importResult.importedCount} holdings from ${parseResult.brokerDetected} Excel (Cloud Database Synced: ${importResult.firebaseSynced ? 'YES' : 'Local Only'}).`
    });
  } catch (error) {
    logger.error('Error uploading broker Excel:', { error: error.message });
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/bulk-import
 * Bulk import holdings from Excel/CSV parsed records
 */
router.post('/portfolio/bulk-import', async (req, res) => {
  try {
    const { userId = 'default_user', holdings = [], replaceExisting = false } = req.body;
    if (!Array.isArray(holdings) || holdings.length === 0) {
      return res.status(400).json({ success: false, error: 'Holdings array cannot be empty.' });
    }

    const result = await bulkImportHoldings(userId, holdings, replaceExisting);
    res.json({
      success: true,
      ...result,
      firebaseSynced: result.firebaseSynced,
      message: `Successfully imported ${result.importedCount} holdings (Cloud Database Synced: ${result.firebaseSynced ? 'YES' : 'Local Only'}).`
    });
  } catch (error) {
    logger.error('Error bulk importing holdings:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/portfolio/insights
 * Real-time evaluation of user holdings against live CMP and scraped multi-source insights
 */
router.get('/portfolio/insights', async (req, res) => {
  try {
    const userId = req.query.userId || req.query.user || req.headers['x-user-id'] || 'default_user';
    const evaluation = await evaluateUserPortfolio(userId, { dispatchTelegram: false, forceCheck: false });
    res.json({
      success: true,
      data: evaluation
    });
  } catch (error) {
    logger.error('Error evaluating portfolio insights:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/portfolio/evaluate-alerts
 * Trigger evaluation and dispatch personal Telegram & WhatsApp notifications for buy dips or profit targets
 */
router.post('/portfolio/evaluate-alerts', async (req, res) => {
  try {
    const { userId = 'default_user', forceCheck = false, dispatchWhatsapp = true } = req.body;
    const evaluation = await evaluateUserPortfolio(userId, { 
      dispatchTelegram: true, 
      dispatchWhatsapp: Boolean(dispatchWhatsapp),
      forceCheck: Boolean(forceCheck) 
    });
    res.json({
      success: true,
      data: evaluation,
      message: `Evaluated ${evaluation.aggregatedPositions?.length || 0} stocks. ${evaluation.triggeredAlerts?.length || 0} alerts evaluated.`
    });
  } catch (error) {
    logger.error('Error triggering portfolio alerts:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/favorites
 * Get favorite stock symbols for a user
 */
router.get('/favorites', async (req, res) => {
  try {
    const userId = req.query.userId || req.query.user || req.headers['x-user-id'] || 'default_user';
    const favorites = await getUserFavorites(userId);
    res.json({
      success: true,
      data: favorites
    });
  } catch (error) {
    logger.error('Error fetching user favorites:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/favorites/toggle
 * Toggle favorite status of a stock symbol
 */
router.post('/favorites/toggle', async (req, res) => {
  try {
    const { userId = 'default_user', symbol } = req.body;
    if (!symbol) {
      return res.status(400).json({ success: false, error: 'Stock symbol is required.' });
    }
    const result = await toggleUserFavorite(userId, symbol);
    res.json({
      success: true,
      data: result,
      message: result.isFavorite ? `Added ${result.symbol} to watchlist favorites.` : `Removed ${result.symbol} from watchlist favorites.`
    });
  } catch (error) {
    logger.error('Error toggling stock favorite:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/favorites
 * Set complete favorites list for a user
 */
router.post('/favorites', async (req, res) => {
  try {
    const { userId = 'default_user', favorites = [] } = req.body;
    const result = await setUserFavorites(userId, favorites);
    res.json({
      success: true,
      data: result.favorites,
      favorites: result.favorites,
      excludedStocks: result.excludedStocks,
      message: 'Favorites updated successfully.'
    });
  } catch (error) {
    logger.error('Error setting favorites:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/excluded
 * Get muted / de-starred stock symbols for a user
 */
router.get('/excluded', async (req, res) => {
  try {
    const userId = req.query.userId || req.query.user || req.headers['x-user-id'] || 'default_user';
    const excludedStocks = await getUserExcludedStocks(userId);
    res.json({
      success: true,
      data: excludedStocks
    });
  } catch (error) {
    logger.error('Error fetching excluded stocks:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/excluded/toggle
 * Toggle de-starred / muted (excluded) status for a stock symbol
 */
router.post('/excluded/toggle', async (req, res) => {
  try {
    const { userId = 'default_user', symbol } = req.body;
    if (!symbol) {
      return res.status(400).json({ success: false, error: 'Stock symbol is required.' });
    }
    const result = await toggleUserExcludedStock(userId, symbol);
    res.json({
      success: true,
      data: result,
      message: result.isExcluded ? `Muted ${result.symbol} notifications.` : `Unmuted ${result.symbol} notifications.`
    });
  } catch (error) {
    logger.error('Error toggling excluded stock:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/excluded
 * Set complete excluded (de-starred / muted) stocks list for a user
 */
router.post('/excluded', async (req, res) => {
  try {
    const { userId = 'default_user', excludedStocks = [] } = req.body;
    const result = await setUserExcludedStocks(userId, excludedStocks);
    res.json({
      success: true,
      data: result.excludedStocks,
      excludedStocks: result.excludedStocks,
      favorites: result.favorites,
      message: 'Excluded stocks updated successfully.'
    });
  } catch (error) {
    logger.error('Error setting excluded stocks:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────
// MULTI-WEBSITE STOCK RESEARCH & TRANSITION/M&A INTEL ROUTES
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/stocks/equity/intel
 * Return all stored stock intelligence profiles (fundamentals, progress & events)
 */
router.get('/equity/intel', async (req, res) => {
  try {
    const intelMap = await getAllStockIntel();
    res.json({
      success: true,
      count: Object.keys(intelMap || {}).length,
      data: intelMap || {},
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Error reading all stock intel:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/equity/intel/:symbol
 * Return stored intel for a specific stock; auto-scrapes once if missing or refresh=true
 */
router.get('/equity/intel/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').toUpperCase().trim();
    if (!symbol) return res.status(400).json({ success: false, error: 'Symbol is required' });

    const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
    let intel = refresh ? null : await getStockIntel(symbol);

    if (!intel || refresh) {
      const { scrapeStockIntelligence } = require('../../../services/stockResearchScraperService');
      intel = await scrapeStockIntelligence(symbol, {
        companyName: req.query.companyName || undefined,
        notifyNewEvents: true,
        updateWebsiteTimestamps: true
      });
    }

    res.json({
      success: true,
      data: intel,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error(`Error fetching stock intel for ${req.params.symbol}:`, { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/intel/:symbol/scrape
 * Force live scrape across all enabled websites for one stock
 */
router.post('/equity/intel/:symbol/scrape', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').toUpperCase().trim();
    if (!symbol) return res.status(400).json({ success: false, error: 'Symbol is required' });

    const { scrapeStockIntelligence } = require('../../../services/stockResearchScraperService');
    const intel = await scrapeStockIntelligence(symbol, {
      companyName: req.body?.companyName,
      notifyNewEvents: true,
      updateWebsiteTimestamps: true
    });

    res.json({
      success: true,
      data: intel,
      message: `Scraped ${intel?.scrapedSiteCount || 0}/${intel?.totalSitesChecked || 0} websites for ${symbol}`
    });
  } catch (error) {
    logger.error(`Error scraping stock intel for ${req.params.symbol}:`, { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/intel/scrape-all
 * Trigger multi-website research scrape across tracked stocks (signals, holdings & favorites)
 */
router.post('/equity/intel/scrape-all', async (req, res) => {
  try {
    const { scrapeAllTrackedStocks } = require('../../../services/stockResearchScraperService');
    const limit = req.body?.limit ? parseInt(req.body.limit, 10) : 25;
    const symbol = req.body?.symbol || null;
    const result = await scrapeAllTrackedStocks({ limit, symbol });
    res.json({
      success: true,
      data: result,
      message: `Scraped ${result.scrapedCount} stocks; ${result.notifiedEvents} new transition/acquisition alerts.`
    });
  } catch (error) {
    logger.error('Error in scrape-all stock intel:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/stocks/equity/websites
 * List all configured stock research websites (Screener, Tijori, Trendlyne, Tickertape, News, Custom)
 */
router.get('/equity/websites', async (req, res) => {
  try {
    const sites = await getResearchWebsites();
    res.json({
      success: true,
      count: sites.length,
      data: sites
    });
  } catch (error) {
    logger.error('Error listing research websites:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/stocks/equity/websites
 * Add or update a stock research website
 */
router.post('/equity/websites', async (req, res) => {
  try {
    const saved = await saveResearchWebsite(req.body || {});
    const all = await getResearchWebsites();
    res.json({
      success: true,
      data: saved,
      websites: all,
      message: `Saved research website "${saved.name}".`
    });
  } catch (error) {
    logger.error('Error saving research website:', { error: error.message });
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/stocks/equity/websites/:id/toggle
 * Enable or disable a research website
 */
router.patch('/equity/websites/:id/toggle', async (req, res) => {
  try {
    const sites = await getResearchWebsites();
    const target = sites.find(s => s.id === req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'Website not found' });

    const saved = await saveResearchWebsite({ ...target, enabled: !target.enabled });
    const updatedList = await getResearchWebsites();
    res.json({
      success: true,
      data: saved,
      websites: updatedList
    });
  } catch (error) {
    logger.error('Error toggling research website:', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/stocks/equity/websites/:id
 * Remove a custom research website
 */
router.delete('/equity/websites/:id', async (req, res) => {
  try {
    const result = await deleteResearchWebsite(req.params.id);
    if (!result.deleted) {
      return res.status(404).json({ success: false, error: 'Website not found' });
    }
    const updatedList = await getResearchWebsites();
    res.json({
      success: true,
      websites: updatedList,
      message: 'Custom research website removed.'
    });
  } catch (error) {
    logger.error('Error deleting research website:', { error: error.message });
    res.status(400).json({ success: false, error: error.message });
  }
});

module.exports = router;
