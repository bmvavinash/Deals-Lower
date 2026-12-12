#!/usr/bin/env node
'use strict';

require('dotenv').config();
process.env.IS_CI = 'true';

// Fallback Telegram token for CI runs if only TELEGRAM_BOT_KEY secret is populated
if (!process.env.STOCKS_TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_KEY) {
  process.env.STOCKS_TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_KEY;
}

require('./setup-firebase');
const admin = require('firebase-admin');
const { ensureFirebaseInitialized } = require('../database/userPortfolioDB');
const { scrapeAllTrackedStocks } = require('../services/stockResearchScraperService');
const { executionTracker } = require('../services/executionTracker');
const { githubActionLogger } = require('../services/githubActionLogger');

function initCIFirebase() {
  ensureFirebaseInitialized();
  if (admin.apps.length === 0 && process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
      });
      console.log('[stock-intel-runner] Initialized Firebase Admin via FIREBASE_SERVICE_ACCOUNT_JSON.');
    } catch (e) {
      console.warn('[stock-intel-runner] Firebase Admin fallback init failed:', e.message);
    }
  }
}

async function main() {
  const actionName = 'stock-intel-scrape';
  const symbol = process.env.STOCK_SYMBOL ? process.env.STOCK_SYMBOL.trim().toUpperCase() : null;
  const limit = process.env.SCRAPE_LIMIT ? parseInt(process.env.SCRAPE_LIMIT, 10) : 45;

  console.log(`[${new Date().toISOString()}] 🌐 Starting stock-intel-runner (symbol=${symbol || 'ALL'}, limit=${limit})...`);

  const timeoutId = setTimeout(() => {
    console.error(`[${new Date().toISOString()}] TIMEOUT: stock-intel-runner exceeded 18 minutes`);
    process.exit(1);
  }, 18 * 60 * 1000);

  initCIFirebase();

  try {
    await githubActionLogger.startAction(actionName, { type: 'stock_intel', symbol, limit });
  } catch (_) {}
  try {
    if (executionTracker && typeof executionTracker.startDbUpdateExecution === 'function') {
      await executionTracker.startDbUpdateExecution(actionName, 'github-actions', { origin: 'GitHub Actions', symbol, limit });
    }
  } catch (_) {}

  try {
    const result = await scrapeAllTrackedStocks({ symbol, limit });
    console.log(`[${new Date().toISOString()}] ✅ Stock Intel Scrape Summary:`, JSON.stringify(result, null, 2));

    const raceTimeout = (p, ms = 5000) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
    try {
      await raceTimeout(githubActionLogger.completeAction(actionName, result || {}), 5000);
    } catch (_) {}
    try {
      if (executionTracker && typeof executionTracker.endDbUpdateExecution === 'function') {
        await raceTimeout(executionTracker.endDbUpdateExecution('completed', result), 5000);
      }
    } catch (_) {}

    clearTimeout(timeoutId);
    process.exit(0);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ❌ ERROR in stock-intel-runner:`, error);
    try {
      await githubActionLogger.failAction(actionName, error);
    } catch (_) {}
    try {
      if (executionTracker && typeof executionTracker.endDbUpdateExecution === 'function') {
        await executionTracker.endDbUpdateExecution('failed', { error: error.message });
      }
    } catch (_) {}
    clearTimeout(timeoutId);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  console.log('Received SIGTERM, exiting gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT, exiting gracefully...');
  process.exit(0);
});

main();
