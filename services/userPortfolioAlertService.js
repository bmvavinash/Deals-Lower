const { getModuleLogger } = require('../logger/logger');
const { 
  getUserPortfolio, 
  getAllUserPortfolios, 
  getTelegramChatIdForUsername, 
  recordUserAlert 
} = require('../database/userPortfolioDB');
const { getBestInsights, getAllSignals } = require('../database/stocksMultiDB');
const { getLiveQuote } = require('./marketQuoteService');
const { sendRawTelegramMessage, getBot } = require('./genericTelegramDispatcher');
const constants = require('../config/constants');

const logger = getModuleLogger('userPortfolioAlertService');

/**
 * Format currency in Indian format
 */
function formatINR(num) {
  if (num === null || num === undefined || isNaN(num)) return '₹0';
  return '₹' + Number(num).toLocaleString('en-IN', { maximumFractionDigits: 1 });
}

/**
 * Evaluate single user's portfolio against live CMP and scraped multi-source insights
 * @param {string} userId - User identifier
 * @param {object} options - { dispatchTelegram: boolean, forceCheck: boolean }
 * @returns {object} Evaluation summary, insights, and triggered alerts
 */
async function evaluateUserPortfolio(userId = 'default_user', options = { dispatchTelegram: true, forceCheck: false }) {
  try {
    const portfolio = await getUserPortfolio(userId);
    const holdings = portfolio.holdings || [];
    const favorites = Array.isArray(portfolio.favorites) ? portfolio.favorites : [];
    const settings = portfolio.strategySettings || {};
    const starCapping = settings.starCapping || {};

    if (holdings.length === 0 && favorites.length === 0) {
      return {
        userId,
        totalHoldings: 0,
        totalFavorites: 0,
        aggregatedPositions: [],
        favoritePositions: [],
        alerts: [],
        message: 'No holdings or favorites in portfolio.'
      };
    }

    // 1. Fetch latest scraped insights and signals from Multi-Engine DB
    const [scrapedInsights, allSignals] = await Promise.all([
      getBestInsights().catch(() => []),
      getAllSignals().catch(() => [])
    ]);

    // Create lookup maps for fast matching
    const insightMap = new Map();
    (scrapedInsights || []).forEach(ins => {
      if (ins.symbol) insightMap.set(ins.symbol.toUpperCase().trim(), ins);
    });

    const signalMap = new Map();
    (allSignals || []).forEach(sig => {
      if (sig.symbol) signalMap.set(sig.symbol.toUpperCase().trim(), sig);
    });

    // 2. Aggregate holdings per symbol across multiple Demat accounts (Zerodha, Groww, Fortify Demat, etc.)
    const symbolMap = new Map();
    for (const h of holdings) {
      const sym = (h.symbol || '').toUpperCase().trim();
      if (!sym) continue;

      if (!symbolMap.has(sym)) {
        symbolMap.set(sym, {
          symbol: sym,
          totalQuantity: 0,
          totalInvested: 0,
          accounts: [],
          holdingsBreakdown: []
        });
      }

      const item = symbolMap.get(sym);
      const qty = Number(h.quantity) || 0;
      const buyPrice = Number(h.avgBuyPrice) || 0;
      const invested = qty * buyPrice;

      item.totalQuantity += qty;
      item.totalInvested += invested;
      if (!item.accounts.includes(h.dematAccount)) {
        item.accounts.push(h.dematAccount);
      }
      item.holdingsBreakdown.push({
        id: h.id,
        dematAccount: h.dematAccount,
        quantity: qty,
        avgBuyPrice: buyPrice,
        investedAmount: invested
      });
    }

    const aggregatedPositions = [];
    const triggeredAlerts = [];
    const cooldownMs = (settings.cooldownHours || 12) * 60 * 60 * 1000;
    const now = Date.now();

    // 3. Evaluate each aggregated position
    for (const [sym, pos] of symbolMap.entries()) {
      const weightedAvgBuy = pos.totalQuantity > 0 ? (pos.totalInvested / pos.totalQuantity) : 0;
      const scraped = insightMap.get(sym) || signalMap.get(sym) || null;

      // Scraped Star Rating comes directly from WhatsApp / Google Sheets insights (irrespective of capital)
      const starRating = Number(scraped?.rating || scraped?.consensusRating || 0);
      const starKey = starRating >= 5 ? 'star5' : (starRating === 4 ? 'star4' : (starRating === 3 ? 'star3' : (starRating === 2 ? 'star2' : (starRating === 1 ? 'star1' : 'unrated'))));
      const maxCap = Number(starCapping[starKey] || 25000);

      // Determine Live CMP
      let cmp = Number(scraped?.currentCMP || 0);
      let dayChangePercent = Number(scraped?.dayChangePercent || 0);
      let cmpUpdatedAt = scraped?.cmpUpdatedAt || null;

      if (!cmp) {
        try {
          const quote = await getLiveQuote(sym);
          cmp = Number(quote?.ltp || quote?.price || 0);
          dayChangePercent = Number(quote?.dayChangePercent || 0);
          cmpUpdatedAt = quote?.updatedAt || new Date().toISOString();
        } catch (_) {}
      }

      // Calculations
      const currentMarketValue = cmp > 0 ? (pos.totalQuantity * cmp) : pos.totalInvested;
      const pnlAmount = cmp > 0 ? (currentMarketValue - pos.totalInvested) : 0;
      const pnlPercent = weightedAvgBuy > 0 && cmp > 0 ? (((cmp - weightedAvgBuy) / weightedAvgBuy) * 100) : 0;
      const capUtilizationPercent = maxCap > 0 ? ((pos.totalInvested / maxCap) * 100) : 100;
      const remainingCap = Math.max(0, maxCap - pos.totalInvested);
      const isCapReached = pos.totalInvested >= maxCap;

      // Advisory state
      const advisoryStatus = scraped?.status || 'MONITORING';
      const advisoryAction = (scraped?.action || '').toUpperCase();
      const isAdvisoryExit = advisoryStatus === 'TRIGGERED' || advisoryAction.includes('SELL') || advisoryAction.includes('EXIT');

      const positionSummary = {
        symbol: sym,
        companyName: scraped?.companyName || sym,
        totalQuantity: pos.totalQuantity,
        weightedAvgBuyPrice: Math.round(weightedAvgBuy * 100) / 100,
        totalInvested: Math.round(pos.totalInvested),
        cmp,
        dayChangePercent,
        cmpUpdatedAt: cmpUpdatedAt || new Date().toISOString(),
        currentMarketValue: Math.round(currentMarketValue),
        pnlAmount: Math.round(pnlAmount),
        pnlPercent: Math.round(pnlPercent * 10) / 10,
        starRating,
        maxCap,
        remainingCap: Math.round(remainingCap),
        capUtilizationPercent: Math.round(capUtilizationPercent),
        isCapReached,
        dematAccounts: pos.accounts,
        holdingsBreakdown: pos.holdingsBreakdown,
        advisoryStatus,
        advisoryAction,
        source: scraped?.source || 'Advisory',
        strategyStatus: 'HOLD'
      };

      // ──────────────────────────────────────────────────────────────────────────
      // STRATEGY ENGINE: BUY / DIP ACCUMULATION CHECK
      // Rule: Price drop >= buyDipThresholdPercent (e.g. 10%) from avg buy price
      //       AND user has NOT reached max cap for this star rating.
      // ──────────────────────────────────────────────────────────────────────────
      const buyDipThreshold = Number(settings.buyDipThresholdPercent || 10);
      const isDipMet = pnlPercent <= -buyDipThreshold;

      if (isDipMet && !isCapReached && cmp > 0) {
        positionSummary.strategyStatus = 'BUY_DIP';
        const dipPercentAbs = Math.abs(pnlPercent).toFixed(1);

        // Check cooldown
        const recentAlert = (portfolio.alertsHistory || []).find(a => 
          a.symbol === sym && 
          a.alertType === 'BUY_DIP' && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentAlert || options.forceCheck) {
          const suggestedTranche = Math.min(remainingCap, Math.round(maxCap * 0.2));
          const alert = {
            userId,
            symbol: sym,
            alertType: 'BUY_DIP',
            starRating,
            cmp,
            weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
            pnlPercent: positionSummary.pnlPercent,
            totalInvested: positionSummary.totalInvested,
            maxCap,
            remainingCap,
            suggestedTranche,
            dematAccounts: pos.accounts,
            title: `🟢 BUY / DIP ACCUMULATION ALERT: ${sym} (${starRating}★)`,
            message: `*${sym}* has dipped *${dipPercentAbs}%* below your average buy price!\n` +
              `• *Live CMP*: ${formatINR(cmp)} (Avg Buy: ${formatINR(weightedAvgBuy)})\n` +
              `• *Scraped Conviction*: ${starRating}★ Stock\n` +
              `• *Current Invested*: ${formatINR(pos.totalInvested)} / ${formatINR(maxCap)} Cap (${positionSummary.capUtilizationPercent}% filled)\n` +
              `• *Remaining Room*: ${formatINR(remainingCap)}\n` +
              `• *Suggested Next Tranche*: ~${formatINR(suggestedTranche)}\n` +
              `• *Accounts Holding*: ${pos.accounts.join(', ')}`
          };
          triggeredAlerts.push(alert);
        }
      } else if (isCapReached) {
        positionSummary.strategyStatus = 'CAP_REACHED';
      }

      // ──────────────────────────────────────────────────────────────────────────
      // STRATEGY ENGINE: SELL / PROFIT BOOKING & ADVISORY EXIT CHECK
      // Rule: Price gain >= sellProfitThresholdPercent (e.g. 20%) OR Advisory Exit.
      // STRICT INVIOLABLE RULE: User MUST own the stock to receive a sell alert!
      // (Guaranteed because we only loop through user's active holdings).
      // ──────────────────────────────────────────────────────────────────────────
      const sellProfitThreshold = Number(settings.sellProfitThresholdPercent || 20);
      const isProfitTargetMet = pnlPercent >= sellProfitThreshold;
      const isAdvisorySellTriggered = settings.sellOnAdvisoryExit && isAdvisoryExit;

      if ((isProfitTargetMet || isAdvisorySellTriggered) && cmp > 0) {
        positionSummary.strategyStatus = 'SELL_PROFIT';
        const alertType = isAdvisorySellTriggered ? 'ADVISORY_EXIT' : 'PROFIT_BOOKING';

        // Check cooldown
        const recentAlert = (portfolio.alertsHistory || []).find(a => 
          a.symbol === sym && 
          a.alertType === alertType && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentAlert || options.forceCheck) {
          const gainPercentStr = pnlPercent > 0 ? `+${pnlPercent.toFixed(1)}%` : `${pnlPercent.toFixed(1)}%`;
          const alert = {
            userId,
            symbol: sym,
            alertType,
            starRating,
            cmp,
            weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
            pnlPercent: positionSummary.pnlPercent,
            pnlAmount: positionSummary.pnlAmount,
            totalInvested: positionSummary.totalInvested,
            dematAccounts: pos.accounts,
            title: isAdvisorySellTriggered
              ? `🚨 ADVISORY EXIT / SELL ALERT: ${sym}`
              : `🎯 PROFIT BOOKING TARGET MET: ${sym} (${gainPercentStr})`,
            message: isAdvisorySellTriggered
              ? `*${sym}* advisory signal has transitioned to *${advisoryStatus}* (${advisoryAction || 'EXIT'})!\n` +
                `• *Live CMP*: ${formatINR(cmp)} (Avg Buy: ${formatINR(weightedAvgBuy)})\n` +
                `• *Your P&L*: ${gainPercentStr} (${formatINR(pnlAmount)})\n` +
                `• *Accounts Holding*: ${pos.accounts.join(', ')}\n` +
                `• *Action*: Recommend reviewing or exiting holdings.`
              : `*${sym}* has achieved your profit target of *+${sellProfitThreshold}%*!\n` +
                `• *Live CMP*: ${formatINR(cmp)} (Avg Buy: ${formatINR(weightedAvgBuy)})\n` +
                `• *Unrealized Profit*: ${gainPercentStr} (${formatINR(pnlAmount)})\n` +
                `• *Current Value*: ${formatINR(currentMarketValue)} on ${formatINR(pos.totalInvested)} invested\n` +
                `• *Accounts Holding*: ${pos.accounts.join(', ')}\n` +
                `• *Action*: Consider booking partial or full profits.`
          };
          triggeredAlerts.push(alert);
        }
      }

      aggregatedPositions.push(positionSummary);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // 3b. Evaluate Favorite Watchlist Stocks (User's preferred stocks)
    // Rule: Trigger priority notifications when preferred stocks enter Buy Range,
    //       Safe Dip, or Approach Target / Exit, even if user holds 0 qty yet.
    // ──────────────────────────────────────────────────────────────────────────
    const favoritePositions = [];
    for (const rawFav of favorites) {
      const favSym = String(rawFav || '').toUpperCase().trim();
      if (!favSym) continue;

      const scraped = insightMap.get(favSym) || signalMap.get(favSym) || null;
      let cmp = Number(scraped?.currentCMP || 0);
      let dayChangePercent = Number(scraped?.dayChangePercent || 0);
      let cmpUpdatedAt = scraped?.cmpUpdatedAt || null;

      if (!cmp) {
        try {
          const quote = await getLiveQuote(favSym);
          cmp = Number(quote?.ltp || quote?.price || 0);
          dayChangePercent = Number(quote?.dayChangePercent || 0);
          cmpUpdatedAt = quote?.updatedAt || new Date().toISOString();
        } catch (_) {}
      }

      const starRating = Number(scraped?.rating || scraped?.consensusRating || 0);
      const isOwned = symbolMap.has(favSym);
      const entryPrice = Number(scraped?.entryPrice || scraped?.entryMin || 0);
      const target1 = Number(scraped?.target1 || 0);
      const status = scraped?.status || 'MONITORING';
      const action = (scraped?.action || '').toUpperCase();

      const favSummary = {
        symbol: favSym,
        companyName: scraped?.companyName || favSym,
        cmp,
        dayChangePercent,
        cmpUpdatedAt: cmpUpdatedAt || new Date().toISOString(),
        starRating,
        entryPrice,
        target1,
        status,
        action,
        isOwned,
        isFavorite: true
      };
      favoritePositions.push(favSummary);

      // Check Watchlist Entry Alert (e.g. when price is in Buy Range or Safe Zone)
      const isInBuyRange = status === 'IN_BUY_RANGE' || status === 'NEAR_BUY' || (entryPrice > 0 && cmp > 0 && cmp <= entryPrice * 1.02);
      if (isInBuyRange && cmp > 0) {
        const recentAlert = (portfolio.alertsHistory || []).find(a => 
          a.symbol === favSym && 
          a.alertType === 'WATCHLIST_BUY_ZONE' && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentAlert || options.forceCheck) {
          const alert = {
            userId,
            symbol: favSym,
            alertType: 'WATCHLIST_BUY_ZONE',
            starRating,
            cmp,
            entryPrice,
            target1,
            isFavorite: true,
            title: `⭐ [WATCHLIST FAVORITE] IN BUY RANGE: ${favSym} (${starRating}★)`,
            message: `*${favSym}* (Your Watchlist Favorite) is currently in the *Safe Buy Range*!\n` +
              `• *Live CMP*: ${formatINR(cmp)}\n` +
              `• *Target*: ${target1 > 0 ? formatINR(target1) : 'Open'}\n` +
              `• *Conviction*: ${starRating}★\n` +
              `• *Status*: ${status}\n` +
              `• *Action*: Opportunity to initiate accumulation.`
          };
          triggeredAlerts.push(alert);
        }
      }

      // Check Watchlist Target / Exit Alert
      const isTargetOrExit = status === 'NEAR_TARGET' || status === 'TARGET_MET' || action.includes('EXIT') || action.includes('SELL');
      if (isTargetOrExit && cmp > 0) {
        const recentAlert = (portfolio.alertsHistory || []).find(a => 
          a.symbol === favSym && 
          a.alertType === 'WATCHLIST_TARGET_ALERT' && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentAlert || options.forceCheck) {
          const alert = {
            userId,
            symbol: favSym,
            alertType: 'WATCHLIST_TARGET_ALERT',
            starRating,
            cmp,
            target1,
            isFavorite: true,
            title: `🎯 [WATCHLIST FAVORITE] TARGET / EXIT ALERT: ${favSym}`,
            message: `*${favSym}* (Your Watchlist Favorite) is approaching its Target or Advisory Exit!\n` +
              `• *Live CMP*: ${formatINR(cmp)}\n` +
              `• *Target*: ${target1 > 0 ? formatINR(target1) : 'Open'}\n` +
              `• *Status*: ${status} (${action || 'EXIT'})\n` +
              `• *Action*: Review price levels for execution.`
          };
          triggeredAlerts.push(alert);
        }
      }
    }

    // 4. Dispatch Telegram Notifications (if enabled and requested)
    if (options.dispatchTelegram && settings.enableTelegram && triggeredAlerts.length > 0) {
      await dispatchUserTelegramAlerts(portfolio, triggeredAlerts);
    }

    // Portfolio Totals
    const totalInvestedAll = aggregatedPositions.reduce((acc, p) => acc + p.totalInvested, 0);
    const totalCurrentValueAll = aggregatedPositions.reduce((acc, p) => acc + p.currentMarketValue, 0);
    const totalPnlAmountAll = totalCurrentValueAll - totalInvestedAll;
    const totalPnlPercentAll = totalInvestedAll > 0 ? ((totalPnlAmountAll / totalInvestedAll) * 100) : 0;

    return {
      userId,
      portfolioSummary: {
        totalInvested: Math.round(totalInvestedAll),
        totalCurrentValue: Math.round(totalCurrentValueAll),
        totalPnlAmount: Math.round(totalPnlAmountAll),
        totalPnlPercent: Math.round(totalPnlPercentAll * 10) / 10,
        totalHoldingsCount: holdings.length,
        totalFavoritesCount: favorites.length,
        uniqueStocksCount: aggregatedPositions.length
      },
      aggregatedPositions,
      favoritePositions,
      triggeredAlerts,
      timestamp: new Date().toISOString()
    };
  } catch (err) {
    logger.error('Error evaluating user portfolio alerts:', { userId, error: err.message, stack: err.stack });
    throw err;
  }
}

/**
 * Dispatch Telegram Notifications to User
 * Pattern (from User Q&A Answer 1):
 * 1. Direct message to user's Telegram chatId (if user started the bot with their username).
 * 2. Fallback to tagging @username in Telegram channel/topic (@dealsequity).
 */
async function dispatchUserTelegramAlerts(portfolio, alerts = []) {
  if (!alerts || alerts.length === 0) return;

  const rawUsername = portfolio.telegram?.username || '';
  const cleanUsername = rawUsername.replace(/^@/, '').trim();
  const configuredChatId = portfolio.telegram?.chatId || null;
  const discoveredChatId = cleanUsername ? getTelegramChatIdForUsername(cleanUsername) : null;
  const targetChatId = configuredChatId || discoveredChatId;

  const bot = getBot();

  for (const alert of alerts) {
    let delivered = false;

    // A. Direct Bot Message (if chat_id is available)
    if (targetChatId) {
      try {
        const directText = `${alert.title}\n\n${alert.message}\n\n_Sent to your personal Stocks Portfolio Alert Hub_`;
        const dmRes = await sendRawTelegramMessage(targetChatId, directText);
        if (dmRes.success) {
          delivered = true;
          logger.info(`Delivered direct Telegram alert to user ${portfolio.userId} (chatId: ${targetChatId})`, { symbol: alert.symbol });
        }
      } catch (dmErr) {
        logger.warn(`Failed direct message to chatId ${targetChatId}, falling back to channel topic: ${dmErr.message}`);
      }
    }

    // B. Fallback: Tag @username in the Stocks Channel Topic (@dealsequity)
    if (!delivered) {
      const mentionTag = cleanUsername ? `@${cleanUsername}` : `User ${portfolio.userId.replace(/_/g, ' ')}`;
      const rawText = `${alert.title}\n\n${alert.message}\n\n📢 Attention: ${mentionTag} (Personal Portfolio Alert)`;
      // Clean underscores to prevent Telegram Markdown 400 Bad Request parser error
      const channelText = rawText.replace(/_/g, ' ');
      
      const threadId = alert.alertType === 'BUY_DIP' ? 3 : 4; // Thread 3 = buy_trades, Thread 4 = sell_trades
      const channelResult = await sendRawTelegramMessage('@dealsequity', channelText, threadId);
      if (channelResult.success) {
        delivered = true;
        logger.info(`Dispatched fallback Telegram alert to @dealsequity thread ${threadId} for ${mentionTag}`);
      }
    }

    // Record alert in history to enforce 12h cooldown
    if (delivered) {
      await recordUserAlert(portfolio.userId, {
        symbol: alert.symbol,
        alertType: alert.alertType,
        cmp: alert.cmp,
        weightedAvgBuyPrice: alert.weightedAvgBuyPrice,
        pnlPercent: alert.pnlPercent,
        deliveredVia: targetChatId ? 'direct_bot' : 'channel_mention'
      });
    }
  }
}

/**
 * Evaluate all registered users' portfolios
 */
async function evaluateAllUsersPortfolios(options = { dispatchTelegram: true }) {
  const portfolios = getAllUserPortfolios();
  logger.info(`Starting portfolio evaluation across ${portfolios.length} registered user profiles...`);

  const results = [];
  for (const p of portfolios) {
    try {
      const evalResult = await evaluateUserPortfolio(p.userId, options);
      results.push(evalResult);
    } catch (err) {
      logger.warn(`Failed evaluating portfolio for user ${p.userId}:`, { error: err.message });
    }
  }

  return results;
}

module.exports = {
  evaluateUserPortfolio,
  evaluateAllUsersPortfolios,
  dispatchUserTelegramAlerts
};
