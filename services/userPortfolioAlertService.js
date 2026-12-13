const { getModuleLogger } = require('../logger/logger');
const { 
  getUserPortfolio, 
  getAllUserPortfolios, 
  getTelegramChatIdForUsername, 
  recordUserAlert,
  updateUserZoneStates
} = require('../database/userPortfolioDB');
const { getBestInsights, getAllSignals } = require('../database/stocksMultiDB');
const { getLiveQuote } = require('./marketQuoteService');
const { sendRawTelegramMessage, getBot } = require('./genericTelegramDispatcher');
const { dispatchUserWhatsappAlerts } = require('./whatsappStockAlertService');
const constants = require('../config/constants');

const logger = getModuleLogger('userPortfolioAlertService');

const ZONE_HYSTERESIS_PCT = 1.5;

// Single-flight lock + minimum 60s interval between multi-user evaluation dispatches
let evalAllInFlight = null;
let lastEvalAllMs = 0;
const MIN_EVAL_ALL_INTERVAL_MS = 60 * 1000;

function cleanMdText(str = '') {
  return String(str || '').replace(/[_*`\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Format currency in Indian format
 */
function formatINR(num) {
  if (num === null || num === undefined || isNaN(num)) return '₹0';
  return '₹' + Number(num).toLocaleString('en-IN', { maximumFractionDigits: 1 });
}

/**
 * Compute price-tiered percentage thresholds.
 * - Normal / LONG_TERM mode: wide zone boundaries, stepPct = 0 (strictly zone transition only).
 * - Regular / RIGOROUS mode: scales dip/profit/step thresholds by share price tier so low-priced
 *   stocks (e.g. ₹10) aren't noisy on 3% ticks while high-priced stocks (e.g. ₹5000) use 3%/5% default.
 */
function getPriceScaledThresholds(price, settings = {}, portfolioMode = 'RIGOROUS') {
  const mode = String(portfolioMode || settings.portfolioMode || 'RIGOROUS').toUpperCase();
  if (mode !== 'RIGOROUS') {
    return {
      dipPct: Number(settings.longTermDipPercent || 10.0),
      profitPct: Number(settings.longTermProfitPercent || 25.0),
      stepPct: 0
    };
  }

  const baseDip = Number(settings.rigorousDipPercent || settings.buyDipThresholdPercent || 3.0);
  const baseProfit = Number(settings.rigorousProfitPercent || settings.sellProfitThresholdPercent || 5.0);
  const useScaled = settings.usePriceScaledThresholds !== false;
  const numPrice = Number(price || 0);

  if (!useScaled || !numPrice || numPrice <= 0) {
    return { dipPct: baseDip, profitPct: baseProfit, stepPct: Math.max(3.0, baseDip) };
  }

  if (numPrice <= 50) {
    return { dipPct: Math.max(baseDip, 10.0), profitPct: Math.max(baseProfit, 15.0), stepPct: 8.0 };
  }
  if (numPrice <= 200) {
    return { dipPct: Math.max(baseDip, 5.0), profitPct: Math.max(baseProfit, 10.0), stepPct: 5.0 };
  }
  if (numPrice <= 1000) {
    return { dipPct: Math.max(baseDip, 4.0), profitPct: Math.max(baseProfit, 6.0), stepPct: 3.5 };
  }
  return { dipPct: baseDip, profitPct: baseProfit, stepPct: Math.max(3.0, baseDip) };
}

/**
 * Determine whether an alert should fire based on canonical zone transitions and
 * (in RIGOROUS mode only) full price-scaled intra-zone steps.
 * NEVER re-triggers simply because CMP remains flat inside the same Buy or Sell zone.
 */
function evaluateZoneTrigger({
  zoneKey,
  targetZone,
  cmp,
  portfolioMode,
  stepPct = 0,
  cooldownMs = 6 * 60 * 60 * 1000,
  alertsHistory = [],
  symbol,
  alertType,
  allowRigorousSteps = false,
  zoneMap = {},
  now = Date.now()
}) {
  const prevState = zoneMap[zoneKey] || null;
  const prevZone = prevState ? prevState.zone : null;
  const lastAlertCmp = Number(prevState?.lastAlertCmp || 0);

  // 1. State / zone transition (e.g. null/NEUTRAL -> BUY_ZONE or SELL_ZONE): always fire
  if (prevZone !== targetZone) {
    return { shouldTrigger: true, reason: 'ZONE_TRANSITION', prevZone };
  }

  // 2. Normal (LONG_TERM) mode or non-stepping zones (advisory exit, WA entry, watchlist):
  // strictly stay silent while in the same zone.
  if (portfolioMode !== 'RIGOROUS' || !allowRigorousSteps || !stepPct || stepPct <= 0 || lastAlertCmp <= 0) {
    return { shouldTrigger: false, reason: 'SAME_ZONE_SILENT', prevZone };
  }

  // 3. Regular (RIGOROUS) mode holding step check:
  // Must have moved a full price-scaled step past lastAlertCmp AND respected cooldown.
  const recentAlert = (alertsHistory || []).find(a =>
    a.symbol === symbol &&
    a.alertType === alertType &&
    (now - new Date(a.sentAt).getTime()) < cooldownMs
  );
  if (recentAlert) {
    return { shouldTrigger: false, reason: 'COOLDOWN_ACTIVE', prevZone };
  }

  const stepReached = targetZone === 'BUY_ZONE'
    ? (cmp <= lastAlertCmp * (1 - stepPct / 100))
    : (cmp >= lastAlertCmp * (1 + stepPct / 100));

  return stepReached
    ? { shouldTrigger: true, reason: 'RIGOROUS_STEP', prevZone }
    : { shouldTrigger: false, reason: 'SAME_ZONE_NO_STEP', prevZone };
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

    const isExitLike = (s) => {
      if (!s) return false;
      const a = String(s.action || '').toUpperCase();
      return Boolean(s.isExitCall || s.status === 'TRIGGERED' || a.includes('SELL') || a.includes('EXIT') || a.includes('REMOVED'));
    };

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

        const exPrio = Number(existing.sourcePriority || (existing.isSourceOfTruth ? 1 : 3));
        const newPrio = Number(sig.sourcePriority || (sig.isSourceOfTruth ? 1 : 3));
        const exIsExit = isExitLike(existing);
        const newIsExit = isExitLike(sig);

        // Priority: Active Exit > Non-expired Source of Truth (WhatsApp) > Higher Star Rating
        const newWins =
          (!existing.isExpired && sig.isExpired ? false :
          (existing.isExpired && !sig.isExpired ? true :
          (!exIsExit && newIsExit ? true :
          (exIsExit && !newIsExit ? false :
          (newPrio !== exPrio ? newPrio < exPrio : newRating > existingRating)))));

        if (newWins) {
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
    const zoneMap = (portfolio.lastZoneBySymbol && typeof portfolio.lastZoneBySymbol === 'object')
      ? portfolio.lastZoneBySymbol
      : {};
    const pendingZoneResets = {};
    const cooldownMs = (settings.cooldownHours || 6) * 60 * 60 * 1000;
    const now = Date.now();
    const portfolioMode = String(settings.portfolioMode || 'RIGOROUS').toUpperCase(); // 'RIGOROUS' | 'LONG_TERM'
    const defaultStockSaturation = Number(settings.defaultStockSaturation || 30000);
    const defaultLowerSaturation = Number(settings.defaultLowerSaturation ?? 20000);
    const accountTopSatEnabled = settings.enableTopSaturation !== false;
    const accountLowerSatEnabled = Boolean(settings.enableLowerSaturation);
    const saturationOverrides = settings.stockSaturationOverrides || {};
    const lowerSaturationOverrides = settings.stockLowerSaturationOverrides || {};
    const stockSaturationModes = settings.stockSaturationModes || {};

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

      // Saturation Mode Flags (per-stock mode override falls back to account setting)
      const perStockMode = stockSaturationModes[sym] || {};
      const isTopSatEnabled = typeof perStockMode.topEnabled === 'boolean' ? perStockMode.topEnabled : accountTopSatEnabled;
      const isLowerSatEnabled = typeof perStockMode.lowerEnabled === 'boolean' ? perStockMode.lowerEnabled : accountLowerSatEnabled;

      // Top Saturation Point: Default allocation target / star tier / per-stock custom override
      const customSaturation = Number(saturationOverrides[sym] || 0);
      const rawTopCap = customSaturation > 0 ? customSaturation : starBasedCap;
      const maxCap = isTopSatEnabled ? rawTopCap : 0;
      const effectiveSaturation = maxCap;
      const isSaturated = isTopSatEnabled && effectiveSaturation > 0 ? (pos.totalInvested >= effectiveSaturation) : false;
      const saturationRemaining = (isTopSatEnabled && effectiveSaturation > 0)
        ? Math.max(0, effectiveSaturation - pos.totalInvested)
        : null;
      const saturationPercent = (isTopSatEnabled && effectiveSaturation > 0)
        ? Math.min(100, Math.round((pos.totalInvested / effectiveSaturation) * 100))
        : 0;

      // Lower Bottom Saturation Limit (Core Holding Floor — e.g. ₹20,000)
      // When enabled and holding <= floor: suppress auto profit-booking sells; still allow explicit SELL/EXIT alerts & normal buy dips.
      const customLowerSat = Number(lowerSaturationOverrides[sym] || 0);
      const effectiveLowerSaturation = isLowerSatEnabled
        ? (customLowerSat > 0 ? customLowerSat : defaultLowerSaturation)
        : 0;
      const isCoreFloorProtected = isLowerSatEnabled && effectiveLowerSaturation > 0 && pos.totalInvested <= effectiveLowerSaturation;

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
      const capUtilizationPercent = (isTopSatEnabled && maxCap > 0) ? ((pos.totalInvested / maxCap) * 100) : 0;
      const remainingCap = (isTopSatEnabled && maxCap > 0) ? Math.max(0, maxCap - pos.totalInvested) : null;
      const isCapReached = isTopSatEnabled && maxCap > 0 ? (pos.totalInvested >= maxCap) : false;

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
        remainingCap: remainingCap !== null ? Math.round(remainingCap) : null,
        capUtilizationPercent: Math.round(capUtilizationPercent),
        isCapReached,
        // Saturation tracking (Top Cap & Lower Core Floor)
        enableTopSaturation: isTopSatEnabled,
        enableLowerSaturation: isLowerSatEnabled,
        isTopSaturationDisabled: !isTopSatEnabled,
        effectiveSaturation,
        effectiveLowerSaturation,
        isCoreFloorProtected,
        saturationRemaining: saturationRemaining !== null ? Math.round(saturationRemaining) : null,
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
      const holdingSource = scraped?.source || 'Portfolio Cost vs CMP';
      const holdingZoneKey = `HOLDING_${sym}`;

      if (isAdvisoryExit && cmp > 0) {
        positionSummary.strategyStatus = 'ADVISORY_EXIT';
        const { shouldTrigger } = evaluateZoneTrigger({
          zoneKey: holdingZoneKey,
          targetZone: 'SELL_ZONE',
          cmp,
          portfolioMode,
          cooldownMs,
          alertsHistory: portfolio.alertsHistory,
          symbol: sym,
          alertType: 'ADVISORY_EXIT',
          allowRigorousSteps: false,
          zoneMap,
          now
        });

        if (shouldTrigger) {
          const gainPercentStr = pnlPercent >= 0 ? `+${pnlPercent.toFixed(1)}%` : `${pnlPercent.toFixed(1)}%`;
          const exitAlert = {
            userId,
            symbol: sym,
            alertType: 'ADVISORY_EXIT',
            zoneKey: holdingZoneKey,
            targetZone: 'SELL_ZONE',
            priority: 'HIGH',
            isWhatsappEntryOrExit: true,
            source: holdingSource,
            starRating,
            cmp,
            entryPrice: Number(scraped?.entryPrice || scraped?.entryMin || weightedAvgBuy || 0),
            weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
            pnlPercent: positionSummary.pnlPercent,
            pnlAmount: positionSummary.pnlAmount,
            totalInvested: positionSummary.totalInvested,
            dematAccounts: pos.accounts,
            portfolioMode,
            title: `${sym} EXIT (${gainPercentStr})`,
            message: `*${sym}* Exit Call | Avg: ${formatINR(weightedAvgBuy)} | CMP: ${formatINR(cmp)} (${gainPercentStr}) | Src: ${holdingSource}`
          };
          triggeredAlerts.push(exitAlert);
        }
      }

      // If not an exit call, evaluate mode-specific Dip Buys and Profit Sells using price-scaled thresholds:
      if (!isAdvisoryExit && cmp > 0) {
        const refPrice = weightedAvgBuy > 0 ? weightedAvgBuy : cmp;
        const { dipPct, profitPct, stepPct } = getPriceScaledThresholds(refPrice, settings, portfolioMode);
        const rigorousStarFilter = settings.rigorousStarFilter || [3, 4, 5];
        const isStarEligible = portfolioMode !== 'RIGOROUS' || rigorousStarFilter.includes(starRating) || starRating === 0;

        if (isStarEligible && pnlPercent <= -dipPct && !isSaturated) {
          positionSummary.strategyStatus = 'BUY_DIP';
          const dipPercentAbs = Math.abs(pnlPercent).toFixed(1);
          const alertType = portfolioMode === 'RIGOROUS' ? 'RIGOROUS_BUY_DIP' : 'LONG_TERM_ACCUMULATE';
          const { shouldTrigger } = evaluateZoneTrigger({
            zoneKey: holdingZoneKey,
            targetZone: 'BUY_ZONE',
            cmp,
            portfolioMode,
            stepPct,
            cooldownMs,
            alertsHistory: portfolio.alertsHistory,
            symbol: sym,
            alertType,
            allowRigorousSteps: true,
            zoneMap,
            now
          });

          if (shouldTrigger) {
            const targetBuyPrice = Number((refPrice * (1 - dipPct / 100)).toFixed(1));
            const trancheBasis = effectiveSaturation > 0 ? effectiveSaturation : (defaultStockSaturation || 30000);
            const rawTranche = Math.max(Math.round(cmp), Math.round(trancheBasis * (portfolioMode === 'RIGOROUS' ? 0.2 : 0.25)));
            const suggestedTranche = saturationRemaining !== null ? Math.min(saturationRemaining, rawTranche) : rawTranche;
            const alert = {
              userId,
              symbol: sym,
              alertType,
              zoneKey: holdingZoneKey,
              targetZone: 'BUY_ZONE',
              source: holdingSource,
              starRating,
              cmp,
              entryPrice: targetBuyPrice,
              weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
              pnlPercent: positionSummary.pnlPercent,
              totalInvested: positionSummary.totalInvested,
              effectiveSaturation,
              saturationRemaining,
              saturationPercent,
              suggestedTranche,
              dematAccounts: pos.accounts,
              portfolioMode,
              title: `${sym} BUY DIP (-${dipPercentAbs}%)`,
              message: `*${sym}* Buy Dip ≤ ${formatINR(targetBuyPrice)} (-${dipPercentAbs}%) | CMP: ${formatINR(cmp)} | Src: ${holdingSource}`
            };
            triggeredAlerts.push(alert);
          }
        } else if (isStarEligible && pnlPercent <= -dipPct && isSaturated) {
          positionSummary.strategyStatus = 'SATURATED';
        } else if (pnlPercent >= profitPct && pos.totalQuantity > 0 && isCoreFloorProtected) {
          // Lower Bottom Saturation Floor active (e.g. ₹20k kept untouched): hold core shares; only explicit Sell/Exit alerts notify
          positionSummary.strategyStatus = 'CORE_FLOOR_HOLD';
          positionSummary.isProfitBookingSuppressedByFloor = true;
        } else if (pnlPercent >= profitPct && pos.totalQuantity > 0) {
          positionSummary.strategyStatus = 'SELL_PROFIT';
          const gainPercentStr = `+${pnlPercent.toFixed(1)}%`;
          const alertType = portfolioMode === 'RIGOROUS' ? 'RIGOROUS_PROFIT_BOOK' : 'LONG_TERM_TARGET';
          const { shouldTrigger } = evaluateZoneTrigger({
            zoneKey: holdingZoneKey,
            targetZone: 'SELL_ZONE',
            cmp,
            portfolioMode,
            stepPct,
            cooldownMs,
            alertsHistory: portfolio.alertsHistory,
            symbol: sym,
            alertType,
            allowRigorousSteps: true,
            zoneMap,
            now
          });

          if (shouldTrigger) {
            const targetSellPrice = Number((refPrice * (1 + profitPct / 100)).toFixed(1));
            const trimNote = isLowerSatEnabled && effectiveLowerSaturation > 0
              ? ` | Keep ${formatINR(effectiveLowerSaturation)} core`
              : '';
            const alert = {
              userId,
              symbol: sym,
              alertType,
              zoneKey: holdingZoneKey,
              targetZone: 'SELL_ZONE',
              source: holdingSource,
              starRating,
              cmp,
              target1: targetSellPrice,
              weightedAvgBuyPrice: positionSummary.weightedAvgBuyPrice,
              pnlPercent: positionSummary.pnlPercent,
              pnlAmount: positionSummary.pnlAmount,
              totalInvested: positionSummary.totalInvested,
              effectiveLowerSaturation,
              dematAccounts: pos.accounts,
              portfolioMode,
              title: `${sym} SELL TARGET (${gainPercentStr})`,
              message: `*${sym}* Profit Target ≥ ${formatINR(targetSellPrice)} (${gainPercentStr}) | CMP: ${formatINR(cmp)}${trimNote} | Src: ${holdingSource}`
            };
            triggeredAlerts.push(alert);
          }
        } else {
          // Neutral check with 1.5% hysteresis before resetting zone back to NEUTRAL
          const prevZone = zoneMap[holdingZoneKey]?.zone;
          if (prevZone && prevZone !== 'NEUTRAL') {
            const clearBuy = prevZone === 'BUY_ZONE' && pnlPercent > (-dipPct + ZONE_HYSTERESIS_PCT);
            const clearSell = prevZone === 'SELL_ZONE' && pnlPercent < (profitPct - ZONE_HYSTERESIS_PCT);
            if (clearBuy || clearSell) {
              pendingZoneResets[holdingZoneKey] = { zone: 'NEUTRAL', lastAlertCmp: 0 };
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

      const favSource = scraped?.source || 'Portfolio Watchlist';
      const favZoneKey = `WATCHLIST_${favSym}`;

      // Check Watchlist Entry Alert (strictly zone transition ONLY)
      const ownedPos = aggregatedPositions.find(p => p.symbol === favSym) || null;
      const isInBuyRange = status === 'IN_BUY_RANGE' || status === 'NEAR_BUY' || (entryPrice > 0 && cmp > 0 && cmp <= entryPrice);
      const isExplicitSellAlert = status === 'TRIGGERED' || action.includes('EXIT') || action.includes('SELL') || action.includes('REMOVED');
      const isTargetOnly = status === 'NEAR_TARGET' || status === 'TARGET_MET' || status === 'TGT1_HIT' || status === 'TGT2_HIT';
      const isTargetOrExit = isExplicitSellAlert || (isTargetOnly && !ownedPos?.isCoreFloorProtected);

      if (isTargetOrExit && cmp > 0) {
        const { shouldTrigger } = evaluateZoneTrigger({
          zoneKey: favZoneKey,
          targetZone: 'SELL_ZONE',
          cmp,
          portfolioMode,
          cooldownMs,
          alertsHistory: portfolio.alertsHistory,
          symbol: favSym,
          alertType: 'WATCHLIST_TARGET_ALERT',
          allowRigorousSteps: false,
          zoneMap,
          now
        });

        if (shouldTrigger) {
          triggeredAlerts.push({
            userId,
            symbol: favSym,
            alertType: 'WATCHLIST_TARGET_ALERT',
            zoneKey: favZoneKey,
            targetZone: 'SELL_ZONE',
            source: favSource,
            starRating,
            cmp,
            target1,
            isFavorite: true,
            title: `${favSym} WATCHLIST TARGET/EXIT`,
            message: `*${favSym}* Target/Exit ${target1 > 0 ? `≥ ${formatINR(target1)}` : ''} | CMP: ${formatINR(cmp)} | Src: ${favSource}`
          });
        }
      } else if (isInBuyRange && cmp > 0) {
        const { shouldTrigger } = evaluateZoneTrigger({
          zoneKey: favZoneKey,
          targetZone: 'BUY_ZONE',
          cmp,
          portfolioMode,
          cooldownMs,
          alertsHistory: portfolio.alertsHistory,
          symbol: favSym,
          alertType: 'WATCHLIST_BUY_ZONE',
          allowRigorousSteps: false,
          zoneMap,
          now
        });

        if (shouldTrigger) {
          triggeredAlerts.push({
            userId,
            symbol: favSym,
            alertType: 'WATCHLIST_BUY_ZONE',
            zoneKey: favZoneKey,
            targetZone: 'BUY_ZONE',
            source: favSource,
            starRating,
            cmp,
            entryPrice,
            target1,
            isFavorite: true,
            title: `${favSym} WATCHLIST BUY`,
            message: `*${favSym}* Watchlist Buy ≤ ${entryPrice > 0 ? formatINR(entryPrice) : '-'} | CMP: ${formatINR(cmp)} | Src: ${favSource}`
          });
        }
      } else if (cmp > 0) {
        const prevFavZone = zoneMap[favZoneKey]?.zone;
        if (prevFavZone && prevFavZone !== 'NEUTRAL') {
          const outOfBuy = prevFavZone === 'BUY_ZONE' && entryPrice > 0 && cmp > entryPrice * (1 + ZONE_HYSTERESIS_PCT / 100);
          const outOfSell = prevFavZone === 'SELL_ZONE' && !isTargetOrExit;
          if (outOfBuy || outOfSell) {
            pendingZoneResets[favZoneKey] = { zone: 'NEUTRAL', lastAlertCmp: 0 };
          }
        }
      }
    }


    // ──────────────────────────────────────────────────────────────────────────
    // 3c. Universal WhatsApp Entry & Advisory Exit Check across all active signals
    // Strictly state-transition only (NON_BUY -> BUY_ZONE, NON_SELL -> SELL_ZONE)
    // ──────────────────────────────────────────────────────────────────────────
    const allSignalsList = [...insightMap.values(), ...signalMap.values()];
    const seenExitSymbols = new Set(aggregatedPositions.map(p => p.symbol));
    const seenWaEntrySymbols = new Set(triggeredAlerts.filter(a => (a.alertType || '').includes('BUY') || a.alertType === 'WHATSAPP_ENTRY').map(a => a.symbol));

    for (const sig of allSignalsList) {
      const sym = (sig.symbol || '').toUpperCase().trim();
      if (!sym) continue;

      const act = (sig.action || '').toUpperCase();
      const st = sig.status || '';
      const sigSource = sig.source || 'SOIC 3yr Research';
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
        if (cmp <= 0) continue;
        const star = Number(sig.rating || sig.consensusRating || 0);
        const waExitKey = `WA_EXIT_${sym}`;

        const { shouldTrigger } = evaluateZoneTrigger({
          zoneKey: waExitKey,
          targetZone: 'SELL_ZONE',
          cmp,
          portfolioMode,
          cooldownMs,
          alertsHistory: portfolio.alertsHistory,
          symbol: sym,
          alertType: 'ADVISORY_EXIT',
          allowRigorousSteps: false,
          zoneMap,
          now
        });

        if (shouldTrigger) {
          triggeredAlerts.push({
            userId,
            symbol: sym,
            alertType: 'ADVISORY_EXIT',
            zoneKey: waExitKey,
            targetZone: 'SELL_ZONE',
            priority: 'HIGH',
            isWhatsappEntryOrExit: true,
            source: sigSource,
            starRating: star,
            cmp,
            entryPrice: Number(sig.entryPrice || sig.entryMin || 0),
            dematAccounts: [],
            portfolioMode,
            title: `${sym} ADVISORY EXIT`,
            message: `*${sym}* Advisory ${act || 'EXIT'} | CMP: ${formatINR(cmp)} | Src: ${sigSource}`
          });
        }
        continue;
      }

      // Universal WhatsApp Entry Check (active BUY / REINITIATE in Buy Range from WhatsApp source of truth)
      const isBuyEntry = (act === 'BUY' || act === 'REINITIATE') && !sig.isExpired && st !== 'EXPIRED';
      if (isWhatsappSignal && isBuyEntry && !seenWaEntrySymbols.has(sym)) {
        const cmp = Number(sig.currentCMP || 0);
        const buyCeiling = Number(sig.entryMax || sig.entryPrice || 0);
        const waEntryKey = `WA_ENTRY_${sym}`;
        const prevEntryZone = zoneMap[waEntryKey]?.zone;
        const inEntryZone = st === 'IN_BUY_RANGE' || st === 'NEAR_BUY' || (buyCeiling > 0 && cmp > 0 && cmp <= buyCeiling);

        if (inEntryZone && cmp > 0) {
          seenWaEntrySymbols.add(sym);
          const star = Number(sig.rating || sig.consensusRating || 0);
          const { shouldTrigger } = evaluateZoneTrigger({
            zoneKey: waEntryKey,
            targetZone: 'BUY_ZONE',
            cmp,
            portfolioMode,
            cooldownMs,
            alertsHistory: portfolio.alertsHistory,
            symbol: sym,
            alertType: 'WHATSAPP_ENTRY',
            allowRigorousSteps: false,
            zoneMap,
            now
          });

          if (shouldTrigger) {
            triggeredAlerts.push({
              userId,
              symbol: sym,
              alertType: 'WHATSAPP_ENTRY',
              zoneKey: waEntryKey,
              targetZone: 'BUY_ZONE',
              priority: 'HIGH',
              isWhatsappEntryOrExit: true,
              source: sigSource,
              starRating: star,
              cmp,
              entryPrice: buyCeiling,
              dematAccounts: [],
              portfolioMode,
              title: `${sym} WA ENTRY`,
              message: `*${sym}* Buy ≤ ${buyCeiling > 0 ? formatINR(buyCeiling) : '-'} | CMP: ${formatINR(cmp)} | Src: ${sigSource}`
            });
          }
        } else if (prevEntryZone && prevEntryZone !== 'NEUTRAL' && buyCeiling > 0 && cmp > buyCeiling * (1 + ZONE_HYSTERESIS_PCT / 100)) {
          pendingZoneResets[waEntryKey] = { zone: 'NEUTRAL', lastAlertCmp: 0 };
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

    // 4. Dispatch Telegram Notifications ONLY to user's personal DM (never channel topics)
    let telegramDelivery = { delivered: false, deliveredAlerts: [] };
    if (options.dispatchTelegram && settings.enableTelegram && scopedAlerts.length > 0) {
      telegramDelivery = await dispatchUserTelegramAlerts(portfolio, scopedAlerts);
    }

    // 5. Dispatch WhatsApp Notifications with Anti-Spam (if enabled and requested)
    if (options.dispatchWhatsapp !== false && settings.enableWhatsapp && scopedAlerts.length > 0) {
      await dispatchUserWhatsappAlerts(portfolio, scopedAlerts, options);
    }

    // 6. Atomically persist NEUTRAL resets + transitioned zone locks for notified alerts
    if (options.dispatchTelegram || options.persistZoneTransitions) {
      const zoneUpdates = { ...pendingZoneResets };
      const deliveredRecords = [];
      const notifiedSet = telegramDelivery.delivered
        ? new Set(telegramDelivery.deliveredAlerts.map(a => `${a.symbol}_${a.alertType}`))
        : new Set(scopedAlerts.map(a => `${a.symbol}_${a.alertType}`));

      for (const a of scopedAlerts) {
        if (a.zoneKey && a.targetZone && notifiedSet.has(`${a.symbol}_${a.alertType}`)) {
          zoneUpdates[a.zoneKey] = {
            zone: a.targetZone,
            lastAlertCmp: Number(a.cmp || 0),
            updatedAt: new Date().toISOString()
          };
          if (telegramDelivery.delivered) {
            deliveredRecords.push({
              symbol: a.symbol,
              alertType: a.alertType,
              cmp: a.cmp,
              weightedAvgBuyPrice: a.weightedAvgBuyPrice,
              pnlPercent: a.pnlPercent,
              deliveredVia: 'personal_dm'
            });
          }
        }
      }
      if (Object.keys(zoneUpdates).length > 0 || deliveredRecords.length > 0) {
        await updateUserZoneStates(userId, zoneUpdates, deliveredRecords);
      }
    }

    // Portfolio Totals
    const totalInvestedAll = aggregatedPositions.reduce((acc, p) => acc + p.totalInvested, 0);
    const totalCurrentValueAll = aggregatedPositions.reduce((acc, p) => acc + p.currentMarketValue, 0);
    const totalPnlAmountAll = totalCurrentValueAll - totalInvestedAll;
    const totalPnlPercentAll = totalInvestedAll > 0 ? ((totalPnlAmountAll / totalInvestedAll) * 100) : 0;

    return {
      userId,
      notificationScope,
      saturationConfig: {
        enableTopSaturation: accountTopSatEnabled,
        enableLowerSaturation: accountLowerSatEnabled,
        defaultStockSaturation,
        defaultLowerSaturation
      },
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
 * Dispatch Merged Personal Telegram DM Notifications (Max 1-2 concise digest messages).
 * CRITICAL REQUIREMENT:
 * User-specific alerts MUST ONLY go to the user's personal Telegram chatId.
 * NEVER post or @mention user-specific alerts inside shared @dealsequity Buy/Sell topics!
 */
async function dispatchUserTelegramAlerts(portfolio, alerts = []) {
  if (!alerts || alerts.length === 0) return { delivered: false, messagesSent: 0, deliveredAlerts: [] };

  const rawUsername = portfolio.telegram?.username || '';
  const cleanUsername = rawUsername.replace(/^@/, '').trim();
  const configuredChatId = portfolio.telegram?.chatId || null;
  const discoveredChatId = cleanUsername ? getTelegramChatIdForUsername(cleanUsername) : null;
  const targetChatId = configuredChatId || discoveredChatId;

  if (!targetChatId) {
    logger.info(`[Strict Channel Isolation] No personal Telegram chatId linked for user ${portfolio.userId}. Suppressing ${alerts.length} user alert(s) instead of posting to @dealsequity channel.`);
    return { delivered: false, reason: 'NO_PERSONAL_CHAT_ID', messagesSent: 0, deliveredAlerts: [] };
  }

  const buyAlerts = alerts.filter(a =>
    a.targetZone === 'BUY_ZONE' || (a.alertType || '').includes('BUY') || a.alertType === 'WHATSAPP_ENTRY'
  );
  const sellAlerts = alerts.filter(a => !buyAlerts.includes(a));

  const formatAlertLine = (a) => {
    const src = cleanMdText(a.source || 'Advisory');
    const cmpStr = formatINR(a.cmp);
    if (buyAlerts.includes(a)) {
      const targetStr = a.entryPrice > 0 ? `Buy ≤ ${formatINR(a.entryPrice)}` : 'Buy Zone';
      const extra = a.pnlPercent ? ` (${Number(a.pnlPercent).toFixed(1)}%)` : '';
      return `• *${a.symbol}* | ${targetStr}${extra} | CMP: ${cmpStr} | _${src}_`;
    }
    const targetVal = a.target1 || a.entryPrice || 0;
    const targetStr = targetVal > 0 ? `Target: ${formatINR(targetVal)}` : (a.alertType === 'ADVISORY_EXIT' ? 'Advisory Exit' : 'Sell Zone');
    const extra = a.pnlPercent ? ` (${a.pnlPercent >= 0 ? '+' : ''}${Number(a.pnlPercent).toFixed(1)}%)` : '';
    return `• *${a.symbol}* | ${targetStr}${extra} | CMP: ${cmpStr} | _${src}_`;
  };

  const modeBadge = (portfolio.strategySettings?.portfolioMode || 'RIGOROUS') === 'RIGOROUS' ? '⚡ Rigorous' : '🛡️ Long-Term';
  const userLabel = cleanMdText(portfolio.userId);
  const nowStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

  const sections = [];
  if (buyAlerts.length > 0) {
    sections.push(`🟢 *Buy (${buyAlerts.length})*\n${buyAlerts.map(formatAlertLine).join('\n')}`);
  }
  if (sellAlerts.length > 0) {
    sections.push(`🎯 *Sell / Exits (${sellAlerts.length})*\n${sellAlerts.map(formatAlertLine).join('\n')}`);
  }

  const header = `📊 *Portfolio Alerts (${userLabel} | ${modeBadge})*\n`;
  const footer = `\n🕒 ${nowStr} IST`;
  const fullMessage = header + sections.join('\n\n') + footer;

  // Split into max 2 concise DM messages only if fullMessage approaches Telegram 4096-char limit
  const chunks = [];
  if (fullMessage.length <= 3600 || sections.length < 2) {
    chunks.push(fullMessage.slice(0, 4000));
  } else {
    chunks.push((header + sections[0] + footer).slice(0, 4000));
    chunks.push((header + sections[1] + footer).slice(0, 4000));
  }

  let messagesSent = 0;
  for (const msg of chunks) {
    try {
      const dmRes = await sendRawTelegramMessage(targetChatId, msg);
      if (dmRes.success) {
        messagesSent++;
      }
    } catch (dmErr) {
      logger.warn(`Failed personal Telegram DM to chatId ${targetChatId} for user ${portfolio.userId}: ${dmErr.message}`);
    }
  }

  if (messagesSent > 0) {
    logger.info(`Delivered ${messagesSent} merged personal DM message(s) (${alerts.length} alerts) to ${portfolio.userId} (chatId: ${targetChatId})`);
  }

  return {
    delivered: messagesSent > 0,
    messagesSent,
    deliveredAlerts: messagesSent > 0 ? alerts : []
  };
}

/**
 * Evaluate all registered users' portfolios with single-flight mutex and 60s throttle
 */
async function evaluateAllUsersPortfolios(options = { dispatchTelegram: true }) {
  const now = Date.now();
  if (!options.forceCheck && evalAllInFlight) {
    return evalAllInFlight;
  }
  if (!options.forceCheck && options.dispatchTelegram && (now - lastEvalAllMs) < MIN_EVAL_ALL_INTERVAL_MS) {
    logger.debug('[Portfolio Alerts] Skipping duplicate multi-user evaluation within 60s throttle.');
    return [];
  }

  const runEval = async () => {
    lastEvalAllMs = Date.now();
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
  };

  if (options.forceCheck) {
    return runEval();
  }

  evalAllInFlight = runEval().finally(() => {
    evalAllInFlight = null;
  });
  return evalAllInFlight;
}

module.exports = {
  evaluateUserPortfolio,
  evaluateAllUsersPortfolios,
  dispatchUserTelegramAlerts,
  dispatchUserWhatsappAlerts,
  getPriceScaledThresholds,
  evaluateZoneTrigger
};
