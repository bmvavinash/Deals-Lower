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
const { dispatchUserWhatsappAlerts } = require('./whatsappStockAlertService');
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
    const excludedStocks = Array.isArray(portfolio.excludedStocks) ? portfolio.excludedStocks : [];
    const settings = portfolio.strategySettings || {};
    const starCapping = settings.starCapping || {};
    const notificationScope = ['ALL', 'EXCLUDE_MUTED', 'FAVORITES_AND_HOLDINGS', 'FAVORITES_ONLY'].includes(settings.notificationScope)
      ? settings.notificationScope
      : 'ALL';
    const favoriteSet = new Set(
      favorites.map(f => String(f || '').toUpperCase().trim()).filter(Boolean)
    );
    const excludedSet = new Set(
      excludedStocks.map(f => String(f || '').toUpperCase().trim()).filter(Boolean)
    );

    if (holdings.length === 0 && favorites.length === 0) {
      return {
        userId,
        notificationScope,
        totalHoldings: 0,
        totalFavorites: 0,
        totalExcluded: excludedStocks.length,
        excludedStocks,
        suppressedByScopeCount: 0,
        suppressedByMuteCount: 0,
        aggregatedPositions: [],
        favoritePositions: [],
        triggeredAlerts: [],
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
      if (!sig.symbol) return;
      const k = sig.symbol.toUpperCase().trim();
      if (!signalMap.has(k)) {
        signalMap.set(k, sig);
      } else {
        const existing = signalMap.get(k);
        const existingRating = Number(existing.rating || existing.consensusRating || 0);
        const newRating = Number(sig.rating || sig.consensusRating || 0);
        const bestRating = Math.max(existingRating, newRating);
        if (newRating > existingRating || (newRating === existingRating && (sig.isSourceOfTruth || (sig.sourcePriority && sig.sourcePriority < existing.sourcePriority)))) {
          signalMap.set(k, { ...existing, ...sig, rating: bestRating });
        } else {
          signalMap.set(k, { ...existing, rating: bestRating });
        }
      }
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
    const cooldownMs = (settings.cooldownHours || 6) * 60 * 60 * 1000;
    const now = Date.now();
    const portfolioMode = String(settings.portfolioMode || 'RIGOROUS').toUpperCase(); // 'RIGOROUS' | 'LONG_TERM'
    const defaultStockSaturation = Number(settings.defaultStockSaturation || 30000);
    const saturationOverrides = settings.stockSaturationOverrides || {};

    // Pre-fetch live quotes concurrently in chunks of 8 for all aggregated symbols + favorites
    const quoteMap = new Map();
    const symbolsToQuote = Array.from(new Set([
      ...Array.from(symbolMap.keys()),
      ...favorites.map(f => String(f || '').toUpperCase().trim()).filter(Boolean)
    ]));
    const CHUNK_SIZE = 8;
    for (let i = 0; i < symbolsToQuote.length; i += CHUNK_SIZE) {
      const chunk = symbolsToQuote.slice(i, i + CHUNK_SIZE);
      await Promise.all(chunk.map(async (s) => {
        try {
          const q = await getLiveQuote(s);
          if (q && typeof q.ltp === 'number' && q.ltp > 0) {
            quoteMap.set(s, q);
          }
        } catch (_) {}
      }));
    }

    // 3. Evaluate each aggregated position
    for (const [sym, pos] of symbolMap.entries()) {
      const weightedAvgBuy = pos.totalQuantity > 0 ? (pos.totalInvested / pos.totalQuantity) : 0;
      const scraped = signalMap.get(sym) || insightMap.get(sym) || null;

      // Scraped Star Rating comes directly from WhatsApp / Google Sheets insights (irrespective of capital)
      let starRating = Number(scraped?.rating || scraped?.consensusRating || 0);
      if (Array.isArray(scraped?.sourcesBreakdown) && scraped.sourcesBreakdown.length > 0) {
        for (const sb of scraped.sourcesBreakdown) {
          const r = Number(sb.rating || 0);
          if (r > starRating) starRating = r;
        }
      }
      const starKey = starRating >= 5 ? 'star5' : (starRating === 4 ? 'star4' : (starRating === 3 ? 'star3' : (starRating === 2 ? 'star2' : (starRating === 1 ? 'star1' : 'unrated'))));
      const starBasedCap = Number(starCapping[starKey] || 25000);

      // Saturation Point: Default allocation target (e.g. ₹30,000) or per-stock custom override (Edit Cap)
      const customSaturation = Number(saturationOverrides[sym] || 0);
      // When a user sets a custom saturation/cap override for a stock, it takes precedence as the effective cap
      const maxCap = customSaturation > 0 ? customSaturation : starBasedCap;
      const effectiveSaturation = maxCap;
      const isSaturated = pos.totalInvested >= effectiveSaturation;
      const saturationRemaining = Math.max(0, effectiveSaturation - pos.totalInvested);
      const saturationPercent = effectiveSaturation > 0 ? Math.min(100, Math.round((pos.totalInvested / effectiveSaturation) * 100)) : 100;

      // Determine Live CMP: prioritize real-time exchange quote via Yahoo Finance (with memory cache)
      let liveQuote = quoteMap.get(sym);
      if (!liveQuote) {
        try {
          liveQuote = await getLiveQuote(sym);
          if (liveQuote && typeof liveQuote.ltp === 'number' && liveQuote.ltp > 0) {
            quoteMap.set(sym, liveQuote);
          }
        } catch (_) {}
      }

      let cmp = Number(liveQuote?.ltp || liveQuote?.price || 0);
      let dayChangePercent = Number(liveQuote?.dayChangePercent || 0);
      let cmpUpdatedAt = liveQuote?.updatedAt || null;

      // Fallback to scraped advisory signal CMP only if live quote was completely unavailable
      if (!cmp) {
        cmp = Number(scraped?.currentCMP || 0);
        dayChangePercent = Number(scraped?.dayChangePercent || 0);
        cmpUpdatedAt = scraped?.cmpUpdatedAt || null;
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
      const isAdvisoryExit = advisoryStatus === 'TRIGGERED' || 
                             advisoryAction.includes('SELL') || 
                             advisoryAction.includes('EXIT') || 
                             advisoryAction.includes('COMPLETE_EXIT') ||
                             advisoryAction.includes('REMOVED');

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
        // Saturation tracking
        effectiveSaturation,
        saturationRemaining: Math.round(saturationRemaining),
        saturationPercent,
        isSaturated,
        portfolioMode,
        dematAccounts: pos.accounts,
        holdingsBreakdown: pos.holdingsBreakdown,
        advisoryStatus,
        advisoryAction,
        source: scraped?.source || 'Advisory',
        isFavorite: favoriteSet.has(sym),
        isExcluded: excludedSet.has(sym),
        strategyStatus: isSaturated ? 'SATURATED' : 'HOLD'
      };

      // ──────────────────────────────────────────────────────────────────────────
      // INVIOLABLE UNIVERSAL RULE: ADVISORY EXIT / SELL NOTIFICATION
      // User requirement: "whenever an exit notification is provided, you should trigger
      // it irrespective of the stock position or the modes."
      // Triggers immediately regardless of P&L, saturation, or portfolioMode!
      // ──────────────────────────────────────────────────────────────────────────
      if (isAdvisoryExit && cmp > 0) {
        positionSummary.strategyStatus = 'ADVISORY_EXIT';
        const recentExitAlert = (portfolio.alertsHistory || []).find(a => 
          a.symbol === sym && 
          a.alertType === 'ADVISORY_EXIT' && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentExitAlert || options.forceCheck) {
          const gainPercentStr = pnlPercent >= 0 ? `+${pnlPercent.toFixed(1)}%` : `${pnlPercent.toFixed(1)}%`;
          const exitAlert = {
            userId,
            symbol: sym,
            alertType: 'ADVISORY_EXIT',
            priority: 'HIGH',
            isWhatsappEntryOrExit: true,
            source: scraped?.source || 'WhatsApp / Advisory',
            starRating,
            cmp,
            weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
            pnlPercent: positionSummary.pnlPercent,
            pnlAmount: positionSummary.pnlAmount,
            totalInvested: positionSummary.totalInvested,
            dematAccounts: pos.accounts,
            portfolioMode,
            title: `🚨 [CRITICAL EXIT CALL] ADVISORY EXIT: ${sym}`,
            message: `*${sym}* advisory signal has transitioned to *${advisoryStatus}* (${advisoryAction || 'EXIT'})!\n` +
              `• *Live CMP*: ${formatINR(cmp)} (Avg Buy: ${formatINR(weightedAvgBuy)})\n` +
              `• *Your P&L*: ${gainPercentStr} (${formatINR(pnlAmount)})\n` +
              `• *Accounts Holding*: ${pos.accounts.join(', ')}\n` +
              `• *Active Mode*: ${portfolioMode === 'RIGOROUS' ? '⚡ Rigorous' : '🛡️ Long-Term'}\n` +
              `• *Action*: Immediate exit/review recommended irrespective of position or profit.`
          };
          triggeredAlerts.push(exitAlert);
        }
      }

      // If not an exit call, evaluate mode-specific Dip Buys and Profit Sells:
      if (!isAdvisoryExit && cmp > 0) {
        if (portfolioMode === 'RIGOROUS') {
          // ──────────────────────────────────────────────────────────────────────────
          // RIGOROUS MODE:
          // 1. Buy notification triggered whenever stock is reduced by 2% to 3%
          //    UNTIL the saturation point (e.g. ₹30k) is reached.
          // 2. Sell notification triggered whenever stock is increasing by 5%.
          // 3. Targeted for 5, 4, 3-star stocks.
          // ──────────────────────────────────────────────────────────────────────────
          const rigorousStarFilter = settings.rigorousStarFilter || [3, 4, 5];
          const isStarEligible = rigorousStarFilter.includes(starRating) || starRating === 0;
          const dipThreshold = Number(settings.rigorousDipPercent || settings.buyDipThresholdPercent || 2.5); // 2% - 3% dip
          const surgeThreshold = Number(settings.rigorousProfitPercent || settings.sellProfitThresholdPercent || 5.0); // +5% surge

          // Check Rigorous DIP / BUY:
          if (isStarEligible && pnlPercent <= -dipThreshold) {
            if (!isSaturated) {
              positionSummary.strategyStatus = 'BUY_DIP';
              const dipPercentAbs = Math.abs(pnlPercent).toFixed(1);

              // Cooldown with tiered dip step check:
              // If price dropped further by >= 2% below previous alert, trigger next accumulation tranche
              const recentAlert = (portfolio.alertsHistory || []).find(a => 
                a.symbol === sym && 
                a.alertType === 'RIGOROUS_BUY_DIP' && 
                (now - new Date(a.sentAt).getTime()) < cooldownMs
              );

              const priceDippedFurther = recentAlert && recentAlert.cmp ? (cmp <= Number(recentAlert.cmp) * 0.98) : false;

              if (!recentAlert || priceDippedFurther || options.forceCheck) {
                const suggestedTranche = Math.min(saturationRemaining, Math.max(Math.round(cmp), Math.round(effectiveSaturation * 0.2)));
                const alert = {
                  userId,
                  symbol: sym,
                  alertType: 'RIGOROUS_BUY_DIP',
                  starRating,
                  cmp,
                  weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
                  pnlPercent: positionSummary.pnlPercent,
                  totalInvested: positionSummary.totalInvested,
                  effectiveSaturation,
                  saturationRemaining,
                  saturationPercent,
                  suggestedTranche,
                  dematAccounts: pos.accounts,
                  portfolioMode: 'RIGOROUS',
                  title: `⚡ [RIGOROUS MODE] BUY DIP: ${sym} (${starRating}★ | -${dipPercentAbs}%)`,
                  message: `*${sym}* has reduced by *-${dipPercentAbs}%* below your average cost price!\n` +
                    `• *Live CMP*: ${formatINR(cmp)} (Avg Cost: ${formatINR(weightedAvgBuy)})\n` +
                    `• *Conviction*: ${starRating}★ Stock\n` +
                    `• *Current Invested*: ${formatINR(pos.totalInvested)} / ${formatINR(effectiveSaturation)} Saturation (${saturationPercent}% filled)\n` +
                    `• *Room Under Saturation*: ${formatINR(saturationRemaining)}\n` +
                    `• *Suggested Accumulation Tranche*: ~${formatINR(suggestedTranche)}\n` +
                    `• *Accounts Holding*: ${pos.accounts.join(', ')}\n` +
                    `• *Mode*: ⚡ Rigorous Accumulation`
                };
                triggeredAlerts.push(alert);
              }
            } else {
              // Saturation point reached: Stop buying alerts!
              positionSummary.strategyStatus = 'SATURATED';
            }
          }

          // Check Rigorous SURGE / SELL:
          if (pnlPercent >= surgeThreshold && pos.totalQuantity > 0) {
            positionSummary.strategyStatus = 'SELL_PROFIT';
            const gainPercentStr = `+${pnlPercent.toFixed(1)}%`;

            const recentAlert = (portfolio.alertsHistory || []).find(a => 
              a.symbol === sym && 
              a.alertType === 'RIGOROUS_PROFIT_BOOK' && 
              (now - new Date(a.sentAt).getTime()) < cooldownMs
            );

            const surgedFurther = recentAlert && recentAlert.cmp ? (cmp >= Number(recentAlert.cmp) * 1.03) : false;

            if (!recentAlert || surgedFurther || options.forceCheck) {
              const alert = {
                userId,
                symbol: sym,
                alertType: 'RIGOROUS_PROFIT_BOOK',
                starRating,
                cmp,
                weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
                pnlPercent: positionSummary.pnlPercent,
                pnlAmount: positionSummary.pnlAmount,
                totalInvested: positionSummary.totalInvested,
                dematAccounts: pos.accounts,
                portfolioMode: 'RIGOROUS',
                title: `🎯 [RIGOROUS MODE] SELL / +5% SURGE: ${sym} (${gainPercentStr})`,
                message: `*${sym}* has surged by *${gainPercentStr}* above your cost price!\n` +
                  `• *Live CMP*: ${formatINR(cmp)} (Avg Buy: ${formatINR(weightedAvgBuy)})\n` +
                  `• *Unrealized Gain*: ${gainPercentStr} (${formatINR(pnlAmount)})\n` +
                  `• *Total Current Value*: ${formatINR(currentMarketValue)} on ${formatINR(pos.totalInvested)} invested\n` +
                  `• *Accounts Holding*: ${pos.accounts.join(', ')}\n` +
                  `• *Action*: Consider booking partial/full swing profits.`
              };
              triggeredAlerts.push(alert);
            }
          }
        } else {
          // ──────────────────────────────────────────────────────────────────────────
          // LONG-TERM ACCUMULATION MODE:
          // Gradual micro-dip (2-3%) and micro-surge (+5%) alerts are NOT required.
          // Focuses on entry positions and deep accumulation under saturation point.
          // ──────────────────────────────────────────────────────────────────────────
          const longTermDip = Number(settings.longTermDipPercent || 10.0);
          const longTermProfit = Number(settings.longTermProfitPercent || 25.0);

          if (pnlPercent <= -longTermDip && !isSaturated) {
            positionSummary.strategyStatus = 'BUY_DIP';
            const dipPercentAbs = Math.abs(pnlPercent).toFixed(1);

            const recentAlert = (portfolio.alertsHistory || []).find(a => 
              a.symbol === sym && 
              a.alertType === 'LONG_TERM_ACCUMULATE' && 
              (now - new Date(a.sentAt).getTime()) < cooldownMs
            );

            if (!recentAlert || options.forceCheck) {
              const suggestedTranche = Math.min(saturationRemaining, Math.max(Math.round(cmp), Math.round(effectiveSaturation * 0.25)));
              const alert = {
                userId,
                symbol: sym,
                alertType: 'LONG_TERM_ACCUMULATE',
                starRating,
                cmp,
                weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
                pnlPercent: positionSummary.pnlPercent,
                totalInvested: positionSummary.totalInvested,
                effectiveSaturation,
                saturationRemaining,
                saturationPercent,
                suggestedTranche,
                dematAccounts: pos.accounts,
                portfolioMode: 'LONG_TERM',
                title: `🛡️ [LONG-TERM] DEEP ACCUMULATION DIP: ${sym} (${starRating}★ | -${dipPercentAbs}%)`,
                message: `*${sym}* is available at a deep *-${dipPercentAbs}%* discount for long-term compounding!\n` +
                  `• *Live CMP*: ${formatINR(cmp)} (Avg Cost: ${formatINR(weightedAvgBuy)})\n` +
                  `• *Current Invested*: ${formatINR(pos.totalInvested)} / ${formatINR(effectiveSaturation)} Saturation (${saturationPercent}% filled)\n` +
                  `• *Room Remaining*: ${formatINR(saturationRemaining)}\n` +
                  `• *Suggested Tranche*: ~${formatINR(suggestedTranche)}\n` +
                  `• *Mode*: 🛡️ Long-Term Accumulation`
              };
              triggeredAlerts.push(alert);
            }
          } else if (pnlPercent >= longTermProfit && pos.totalQuantity > 0) {
            positionSummary.strategyStatus = 'SELL_PROFIT';
            const gainPercentStr = `+${pnlPercent.toFixed(1)}%`;

            const recentAlert = (portfolio.alertsHistory || []).find(a => 
              a.symbol === sym && 
              a.alertType === 'LONG_TERM_TARGET' && 
              (now - new Date(a.sentAt).getTime()) < cooldownMs
            );

            if (!recentAlert || options.forceCheck) {
              const alert = {
                userId,
                symbol: sym,
                alertType: 'LONG_TERM_TARGET',
                starRating,
                cmp,
                weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
                pnlPercent: positionSummary.pnlPercent,
                pnlAmount: positionSummary.pnlAmount,
                totalInvested: positionSummary.totalInvested,
                dematAccounts: pos.accounts,
                portfolioMode: 'LONG_TERM',
                title: `🎯 [LONG-TERM] MAJOR PROFIT MILESTONE: ${sym} (${gainPercentStr})`,
                message: `*${sym}* has achieved a major long-term milestone of *${gainPercentStr}*!\n` +
                  `• *Live CMP*: ${formatINR(cmp)} (Avg Cost: ${formatINR(weightedAvgBuy)})\n` +
                  `• *P&L*: ${gainPercentStr} (${formatINR(pnlAmount)})\n` +
                  `• *Current Value*: ${formatINR(currentMarketValue)} on ${formatINR(pos.totalInvested)} invested\n` +
                  `• *Action*: Long-term target achieved. Review rebalancing.`
              };
              triggeredAlerts.push(alert);
            }
          }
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

      const scraped = signalMap.get(favSym) || insightMap.get(favSym) || null;
      let liveQuote = quoteMap.get(favSym);
      if (!liveQuote) {
        try {
          liveQuote = await getLiveQuote(favSym);
          if (liveQuote && typeof liveQuote.ltp === 'number' && liveQuote.ltp > 0) {
            quoteMap.set(favSym, liveQuote);
          }
        } catch (_) {}
      }

      let cmp = Number(liveQuote?.ltp || liveQuote?.price || 0);
      let dayChangePercent = Number(liveQuote?.dayChangePercent || 0);
      let cmpUpdatedAt = liveQuote?.updatedAt || null;

      if (!cmp) {
        cmp = Number(scraped?.currentCMP || 0);
        dayChangePercent = Number(scraped?.dayChangePercent || 0);
        cmpUpdatedAt = scraped?.cmpUpdatedAt || null;
      }

      let starRating = Number(scraped?.rating || scraped?.consensusRating || 0);
      if (Array.isArray(scraped?.sourcesBreakdown) && scraped.sourcesBreakdown.length > 0) {
        for (const sb of scraped.sourcesBreakdown) {
          const r = Number(sb.rating || 0);
          if (r > starRating) starRating = r;
        }
      }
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


    // ──────────────────────────────────────────────────────────────────────────
    // 3c. Universal WhatsApp Entry & Advisory Exit Check across all active signals
    // Requirement:
    // 1. "whenever an exit notification is provided, you should trigger it irrespective of the stock position or the modes."
    // 2. "entry and Exits via whatsapp should be coming on all notification scopes"
    // ──────────────────────────────────────────────────────────────────────────
    const allSignalsList = [...insightMap.values(), ...signalMap.values()];
    const seenExitSymbols = new Set(aggregatedPositions.map(p => p.symbol));
    const seenWaEntrySymbols = new Set(triggeredAlerts.filter(a => (a.alertType || '').includes('BUY') || a.alertType === 'WHATSAPP_ENTRY').map(a => a.symbol));

    for (const sig of allSignalsList) {
      const sym = (sig.symbol || '').toUpperCase().trim();
      if (!sym) continue;

      const act = (sig.action || '').toUpperCase();
      const st = sig.status || '';
      const isWhatsappSignal = Boolean(sig.isSourceOfTruth || (sig.source || '').toLowerCase().includes('whatsapp'));
      const isExit = st === 'TRIGGERED' || 
                     act.includes('EXIT') || 
                     act.includes('SELL') || 
                     act.includes('COMPLETE_EXIT') || 
                     act.includes('REMOVED');

      if (isExit) {
        if (seenExitSymbols.has(sym)) continue;
        seenExitSymbols.add(sym);
        const cmp = Number(sig.currentCMP || 0);
        const star = Number(sig.rating || sig.consensusRating || 0);

        const recentExit = (portfolio.alertsHistory || []).find(a => 
          a.symbol === sym && 
          a.alertType === 'ADVISORY_EXIT' && 
          (now - new Date(a.sentAt).getTime()) < cooldownMs
        );

        if (!recentExit || options.forceCheck) {
          const exitAlert = {
            userId,
            symbol: sym,
            alertType: 'ADVISORY_EXIT',
            priority: 'HIGH',
            isWhatsappEntryOrExit: true,
            source: sig.source || 'WhatsApp / Advisory',
            starRating: star,
            cmp,
            dematAccounts: [],
            portfolioMode,
            title: `🚨 [CRITICAL EXIT CALL] ADVISORY EXIT: ${sym}`,
            message: `*${sym}* has received an official advisory *${act || 'EXIT'}* call (${st})!\n` +
              `• *Live CMP*: ${formatINR(cmp)}\n` +
              `• *Conviction*: ${star > 0 ? `${star}★` : 'Advisory'}\n` +
              `• *Source*: ${sig.source || 'WhatsApp / Advisory'}\n` +
              `• *Active Mode*: ${portfolioMode === 'RIGOROUS' ? '⚡ Rigorous' : '🛡️ Long-Term'}\n` +
              `• *Action*: Universal exit notification triggered across all modes & scopes.`
          };
          triggeredAlerts.push(exitAlert);
        }
        continue;
      }

      // Universal WhatsApp Entry Check (active BUY / REINITIATE in Buy Range from WhatsApp source of truth)
      const isBuyEntry = (act === 'BUY' || act === 'REINITIATE') && !sig.isExpired && st !== 'EXPIRED';
      if (isWhatsappSignal && isBuyEntry && !seenWaEntrySymbols.has(sym)) {
        const cmp = Number(sig.currentCMP || 0);
        const buyCeiling = Number(sig.entryMax || sig.entryPrice || 0);
        const inEntryZone = st === 'IN_BUY_RANGE' || st === 'NEAR_BUY' || (buyCeiling > 0 && cmp > 0 && cmp <= buyCeiling * 1.02);

        if (inEntryZone && cmp > 0) {
          seenWaEntrySymbols.add(sym);
          const star = Number(sig.rating || sig.consensusRating || 0);
          const recentEntry = (portfolio.alertsHistory || []).find(a =>
            a.symbol === sym &&
            a.alertType === 'WHATSAPP_ENTRY' &&
            (now - new Date(a.sentAt).getTime()) < cooldownMs
          );

          if (!recentEntry || options.forceCheck) {
            const discountPct = buyCeiling > 0 ? (((buyCeiling - cmp) / buyCeiling) * 100).toFixed(1) : null;
            const entryAlert = {
              userId,
              symbol: sym,
              alertType: 'WHATSAPP_ENTRY',
              priority: 'HIGH',
              isWhatsappEntryOrExit: true,
              source: sig.source || 'WhatsApp Research',
              starRating: star,
              cmp,
              entryPrice: buyCeiling,
              dematAccounts: [],
              portfolioMode,
              title: `🟢 [WHATSAPP ENTRY CALL] BUY ZONE: ${sym}${star > 0 ? ` (${star}★)` : ''}`,
              message: `*${sym}* is in active WhatsApp Research *Buy Entry Zone*!\n` +
                `• *Live CMP*: ${formatINR(cmp)}${buyCeiling > 0 ? ` (Buy Upto: ${formatINR(buyCeiling)}${discountPct && Number(discountPct) > 0 ? ` | ${discountPct}% discount` : ''})` : ''}\n` +
                `• *Conviction*: ${star > 0 ? `${star}★` : 'WhatsApp Signal'}\n` +
                `• *Source*: ${sig.source || 'WhatsApp Research'}\n` +
                `• *Action*: WhatsApp Entry alert delivered across all notification scopes.`
            };
            triggeredAlerts.push(entryAlert);
          }
        }
      }
    }

    // 3d. Apply User-Specific Notification Scope Filtering:
    //   'ALL'                    -> All triggered notifications
    //   'EXCLUDE_MUTED'          -> All notifications EXCEPT explicitly de-starred / muted stocks
    //   'FAVORITES_AND_HOLDINGS' -> Starred Favorites + Holdings + WhatsApp Entry/Exit
    //   'FAVORITES_ONLY'         -> Starred Favorites + WhatsApp Entry/Exit
    const ownedSet = new Set(Array.from(symbolMap.keys()));
    const annotatedAlerts = triggeredAlerts.map(a => {
      const sym = (a.symbol || '').toUpperCase().trim();
      const sig = signalMap.get(sym) || insightMap.get(sym) || null;
      const fromWhatsapp = Boolean(
        a.isWhatsappEntryOrExit ||
        (a.source || '').toLowerCase().includes('whatsapp') ||
        sig?.isSourceOfTruth ||
        (sig?.source || '').toLowerCase().includes('whatsapp')
      );
      const isEntryOrExitType = a.alertType === 'ADVISORY_EXIT' || a.alertType === 'WHATSAPP_ENTRY';
      const bypassScope = Boolean(a.isWhatsappEntryOrExit || (fromWhatsapp && (isEntryOrExitType || (a.alertType || '').includes('WATCHLIST'))));
      return {
        ...a,
        isFavorite: Boolean(a.isFavorite || favoriteSet.has(sym)),
        isExcluded: excludedSet.has(sym),
        isWhatsappEntryOrExit: bypassScope
      };
    });

    let scopedAlerts = annotatedAlerts;
    if (notificationScope === 'FAVORITES_ONLY') {
      scopedAlerts = annotatedAlerts.filter(a => a.isFavorite || a.isWhatsappEntryOrExit);
    } else if (notificationScope === 'FAVORITES_AND_HOLDINGS') {
      scopedAlerts = annotatedAlerts.filter(a => a.isFavorite || ownedSet.has((a.symbol || '').toUpperCase().trim()) || a.isWhatsappEntryOrExit);
    } else if (notificationScope === 'EXCLUDE_MUTED') {
      scopedAlerts = annotatedAlerts.filter(a => !a.isExcluded);
    }

    const suppressedByScopeCount = annotatedAlerts.length - scopedAlerts.length;
    const suppressedByMuteCount = notificationScope === 'EXCLUDE_MUTED' ? suppressedByScopeCount : 0;
    if (suppressedByScopeCount > 0) {
      logger.info(`[Scope Filter] User ${userId} (${notificationScope}): Kept ${scopedAlerts.length}/${annotatedAlerts.length} alerts (${suppressedByScopeCount} filtered out).`);
    }

    // 4. Dispatch Telegram Notifications (if enabled and requested)
    if (options.dispatchTelegram && settings.enableTelegram && scopedAlerts.length > 0) {
      await dispatchUserTelegramAlerts(portfolio, scopedAlerts);
    }

    // 5. Dispatch WhatsApp Notifications with Anti-Spam (if enabled and requested)
    if (options.dispatchWhatsapp !== false && settings.enableWhatsapp && scopedAlerts.length > 0) {
      await dispatchUserWhatsappAlerts(portfolio, scopedAlerts, options);
    }

    // Portfolio Totals
    const totalInvestedAll = aggregatedPositions.reduce((acc, p) => acc + p.totalInvested, 0);
    const totalCurrentValueAll = aggregatedPositions.reduce((acc, p) => acc + p.currentMarketValue, 0);
    const totalPnlAmountAll = totalCurrentValueAll - totalInvestedAll;
    const totalPnlPercentAll = totalInvestedAll > 0 ? ((totalPnlAmountAll / totalInvestedAll) * 100) : 0;

    return {
      userId,
      notificationScope,
      excludedStocks,
      allTriggeredAlertsCount: annotatedAlerts.length,
      suppressedByScopeCount,
      suppressedByMuteCount,
      portfolioSummary: {
        totalInvested: Math.round(totalInvestedAll),
        totalCurrentValue: Math.round(totalCurrentValueAll),
        totalPnlAmount: Math.round(totalPnlAmountAll),
        totalPnlPercent: Math.round(totalPnlPercentAll * 10) / 10,
        totalHoldingsCount: holdings.length,
        totalFavoritesCount: favorites.length,
        totalExcludedCount: excludedStocks.length,
        uniqueStocksCount: aggregatedPositions.length
      },
      aggregatedPositions,
      favoritePositions,
      triggeredAlerts: scopedAlerts,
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
      
      const threadId = (alert.alertType === 'BUY_DIP' || alert.alertType === 'WHATSAPP_ENTRY' || (alert.alertType || '').includes('BUY')) ? 3 : 4; // Thread 3 = buy_trades, Thread 4 = sell_trades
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
  const portfolios = await getAllUserPortfolios();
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
  dispatchUserTelegramAlerts,
  dispatchUserWhatsappAlerts
};
