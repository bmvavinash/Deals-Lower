const { getModuleLogger } = require('../logger/logger');
const { getAllSignals, saveSignals } = require('../database/stocksMultiDB');
const { getLiveQuote, evaluateSignalWithCMP, resolveSignalTickerAndQuote, clearQuoteCache } = require('./marketQuoteService');
const { evaluateAndDispatchBatch } = require('./stockAlertNotificationService');
const { generateBestInsights } = require('./stockInsightsAggregator');

const logger = getModuleLogger('marketQuoteRefresher');

let refreshIntervalTimer = null;
let isRefreshing = false;
let lastRefreshedAt = null;
let refreshCount = 0;
let currentIntervalMs = 30000; // default 30s
let lastError = null;

/**
 * Perform a complete quote refresh across all signals in Multi-DB
 */
async function refreshQuotesNow(forceRefresh = true) {
  if (isRefreshing) {
    logger.info('Quote refresh already in progress, skipping overlapping run.');
    return {
      status: 'already_running',
      lastRefreshedAt,
      refreshCount
    };
  }

  isRefreshing = true;
  const startTime = Date.now();

  try {
    if (forceRefresh) {
      clearQuoteCache();
    }

    const allSignals = await getAllSignals();
    if (!allSignals || allSignals.length === 0) {
      isRefreshing = false;
      return {
        status: 'no_signals',
        updatedCount: 0,
        durationMs: Date.now() - startTime
      };
    }

    // Collect distinct symbols
    const distinctSymbols = Array.from(new Set(
      allSignals.map(s => s.symbol).filter(Boolean)
    ));

    logger.info(`Refreshing live quotes for ${distinctSymbols.length} distinct stocks (${allSignals.length} signals)...`);

    // Fetch quotes in concurrent chunks of 6 to be gentle on Yahoo API
    const quoteMap = new Map();
    const CHUNK_SIZE = 6;
    for (let i = 0; i < distinctSymbols.length; i += CHUNK_SIZE) {
      const chunk = distinctSymbols.slice(i, i + CHUNK_SIZE);
      await Promise.all(chunk.map(async (sym) => {
        try {
          const q = await getLiveQuote(sym, 'NS', forceRefresh);
          if (q) quoteMap.set(sym.toUpperCase(), q);
        } catch (e) {
          logger.debug(`Failed quote fetch for ${sym}:`, { error: e.message });
        }
      }));
    }

    // Re-evaluate signals with updated quotes (auto-resolving any unmapped/unquoted tickers via web)
    const updatedSignals = [];
    for (const sig of allSignals) {
      const q = quoteMap.get(sig.symbol?.toUpperCase());
      if (sig.requiresClarification || !q) {
        const resolved = await resolveSignalTickerAndQuote(sig);
        if (resolved && resolved.symbol && resolved.symbol !== sig.symbol) {
          resolved.previousSignalId = sig.id;
        }
        updatedSignals.push(resolved || sig);
      } else {
        const evaluated = evaluateSignalWithCMP(sig, q) || sig;
        updatedSignals.push(evaluated);
      }
    }

    // Persist updated signals with latest CMPs
    await saveSignals(updatedSignals);

    // Check conditions & dispatch grouped alerts if any stock crossed levels
    try {
      await evaluateAndDispatchBatch(updatedSignals, 'stocks');
    } catch (e) {
      logger.debug('Batch notification check note:', { error: e.message });
    }

    // Refresh best insights in background
    generateBestInsights().catch(e => {
      logger.debug('Insights regeneration note:', { error: e.message });
    });

    lastRefreshedAt = new Date().toISOString();
    refreshCount++;
    lastError = null;

    const durationMs = Date.now() - startTime;
    logger.info(`✅ Successfully refreshed CMP for ${quoteMap.size}/${distinctSymbols.length} stocks in ${durationMs}ms (Run #${refreshCount}).`);

    return {
      status: 'success',
      stocksRefreshed: quoteMap.size,
      totalSignalsUpdated: updatedSignals.length,
      durationMs,
      lastRefreshedAt,
      refreshCount
    };
  } catch (err) {
    lastError = err.message;
    logger.error('Error during quote refresh:', { error: err.message });
    return {
      status: 'error',
      error: err.message,
      lastRefreshedAt,
      refreshCount
    };
  } finally {
    isRefreshing = false;
  }
}

/**
 * Perform a targeted, high-frequency quote refresh for prioritized stocks:
 * - All active user portfolio holdings (always prioritized)
 * - 5-star and 4-star signals
 * - Dynamically evaluates 3-star and 2-star signals based on capacity:
 *   - If (4★ + 5★ + holdings) is 15-20 (currently 17), includes 3★ stocks.
 *   - Leaves 2★ stocks for the slower 1-minute full sweep to avoid API rate limits.
 */
async function refreshPrioritizedQuotesNow(forceRefresh = false) {
  if (isRefreshing) {
    logger.debug('Quote refresh already in progress, skipping prioritized overlap.');
    return { status: 'already_running', lastRefreshedAt, refreshCount };
  }

  isRefreshing = true;
  const startTime = Date.now();

  try {
    const { getAllUserPortfolios } = require('../database/userPortfolioDB');
    const { evaluateAllUsersPortfolios } = require('./userPortfolioAlertService');

    const allSignals = await getAllSignals();
    let allPortfolios = [];
    try {
      allPortfolios = (await getAllUserPortfolios()) || [];
    } catch (_) {}

    if (!allSignals || allSignals.length === 0) {
      isRefreshing = false;
      return { status: 'no_signals', updatedCount: 0 };
    }

    // 1. Gather all active user portfolio holding symbols
    const userHoldingSymbols = new Set();
    if (Array.isArray(allPortfolios)) {
      allPortfolios.forEach(portfolio => {
        if (portfolio && Array.isArray(portfolio.holdings)) {
          portfolio.holdings.forEach(h => {
            if (h.symbol) userHoldingSymbols.add(h.symbol.toUpperCase());
          });
        }
      });
    }

    // 2. Classify signal symbols by star rating
    const symbolsByStar = { 5: new Set(), 4: new Set(), 3: new Set(), 2: new Set(), other: new Set() };
    allSignals.forEach(sig => {
      if (!sig.symbol) return;
      const sym = sig.symbol.toUpperCase();
      const rating = Math.round(Number(sig.rating || sig.starRating || 0));
      if (rating >= 5) symbolsByStar[5].add(sym);
      else if (rating === 4) symbolsByStar[4].add(sym);
      else if (rating === 3) symbolsByStar[3].add(sym);
      else if (rating === 2) symbolsByStar[2].add(sym);
      else symbolsByStar.other.add(sym);
    });

    // 3. Dynamic Priority Selection Algorithm
    // - Always include user portfolio holdings and 5★ + 4★
    const prioritizedSet = new Set([
      ...userHoldingSymbols,
      ...symbolsByStar[5],
      ...symbolsByStar[4]
    ]);

    const coreCount = prioritizedSet.size;
    let includedTiers = ['holdings', '5-star', '4-star'];

    // If coreCount is 15-20 (or less), include 3-star as well
    if (coreCount <= 20) {
      symbolsByStar[3].forEach(sym => prioritizedSet.add(sym));
      includedTiers.push('3-star');
    }

    // Bandwidth check for 2-star:
    // Adding 2-star adds 50+ stocks (total 80+), which would overload a 15-second loop.
    // So 2-star is left for the 1-minute full sweep.
    const prioritizedSymbols = Array.from(prioritizedSet);
    logger.info(`⚡ [15s Priority Loop] Refreshing quotes for ${prioritizedSymbols.length} prioritized stocks (Tiers: ${includedTiers.join(', ')})...`);

    // 4. Fetch quotes in concurrent chunks of 6
    const quoteMap = new Map();
    const CHUNK_SIZE = 6;
    for (let i = 0; i < prioritizedSymbols.length; i += CHUNK_SIZE) {
      const chunk = prioritizedSymbols.slice(i, i + CHUNK_SIZE);
      await Promise.all(chunk.map(async (sym) => {
        try {
          const q = await getLiveQuote(sym, 'NS', forceRefresh);
          if (q) quoteMap.set(sym.toUpperCase(), q);
        } catch (e) {
          logger.debug(`Failed prioritized quote fetch for ${sym}:`, { error: e.message });
        }
      }));
    }

    // 5. Update only signals matching the prioritized stocks
    let updatedCount = 0;
    const updatedSignals = allSignals.map(sig => {
      const sym = sig.symbol?.toUpperCase();
      const q = quoteMap.get(sym);
      if (q) {
        updatedCount++;
        return evaluateSignalWithCMP(sig, q) || sig;
      }
      return sig;
    });

    if (updatedCount > 0) {
      await saveSignals(updatedSignals);
    }

    // 6. Evaluate all user portfolio alerts with updated CMPs (gated to max once per 60s inside evaluateAllUsersPortfolios)
    let evaluatedPortfolios = 0;
    try {
      const evalRes = await evaluateAllUsersPortfolios({ dispatchTelegram: true });
      evaluatedPortfolios = Array.isArray(evalRes) ? evalRes.length : (evalRes?.evaluatedCount || 0);
    } catch (e) {
      logger.debug('[Priority Loop] Portfolio alert evaluation note:', { error: e.message });
    }

    lastRefreshedAt = new Date().toISOString();
    refreshCount++;
    const durationMs = Date.now() - startTime;

    logger.info(`✅ [15s Priority Loop] Refreshed ${quoteMap.size}/${prioritizedSymbols.length} prioritized stocks in ${durationMs}ms.`);

    return {
      status: 'success',
      prioritizedCount: prioritizedSymbols.length,
      stocksRefreshed: quoteMap.size,
      evaluatedPortfolios,
      durationMs,
      includedTiers,
      lastRefreshedAt,
      refreshCount
    };
  } catch (err) {
    lastError = err.message;
    logger.error('Error during prioritized quote refresh:', { error: err.message });
    return { status: 'error', error: err.message, lastRefreshedAt, refreshCount };
  } finally {
    isRefreshing = false;
  }
}

/**
 * Start background automatic CMP refresher timer
 */
function startAutoRefresher(intervalMs = 30000) {
  if (refreshIntervalTimer) {
    clearInterval(refreshIntervalTimer);
  }

  currentIntervalMs = Math.max(5000, Number(intervalMs) || 30000);
  logger.info(`Starting auto CMP refresher (Interval: ${currentIntervalMs / 1000}s)...`);

  // Initial trigger immediately
  refreshQuotesNow(false).catch(e => logger.warn('Initial refresh warning:', { error: e.message }));

  refreshIntervalTimer = setInterval(() => {
    refreshQuotesNow(false).catch(e => logger.warn('Interval refresh warning:', { error: e.message }));
  }, currentIntervalMs);

  return getRefresherStatus();
}

/**
 * Stop background automatic CMP refresher timer
 */
function stopAutoRefresher() {
  if (refreshIntervalTimer) {
    clearInterval(refreshIntervalTimer);
    refreshIntervalTimer = null;
    logger.info('Auto CMP refresher stopped.');
  }
  return getRefresherStatus();
}

/**
 * Get status of refresher
 */
function getRefresherStatus() {
  return {
    isRunning: Boolean(refreshIntervalTimer),
    isRefreshing,
    intervalSeconds: currentIntervalMs / 1000,
    lastRefreshedAt,
    refreshCount,
    lastError
  };
}

module.exports = {
  refreshQuotesNow,
  refreshPrioritizedQuotesNow,
  startAutoRefresher,
  stopAutoRefresher,
  getRefresherStatus
};
