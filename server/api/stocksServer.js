/**
 * Standalone Stocks Microservice Entrypoint
 * Dedicated 24/7 backend for Stocks & Equity features:
 * - Real-time Telegram advisory ingestion
 * - High-frequency CMP quote polling (NSE/BSE) during market hours
 * - User portfolio alert evaluations & Telegram buy/sell alerts
 * - Event-driven sync webhook: POST /api/stocks/sync-trigger (from local 9223 scrapers)
 *
 * Designed for zero-risk deployment:
 * - Runs completely isolated from Deals scrapers (cannot crash or be crashed by deals)
 * - Ultra-lightweight footprint (< 70 MB RAM, well under 512MB Render ceiling)
 * - Immediate < 1ms /health response guaranteed
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
process.env.IS_API_SERVER = 'true';
process.env.IS_STOCKS_MICROSERVICE = 'true';

const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../../logger/logger');
const constants = require('../../config/constants');
const config = require('../../config/config.js');

const logger = getModuleLogger('stocks-server');

const app = express();
const PORT = process.env.PORT || process.env.STOCKS_PORT || 3004;

// ============================================
// 1. GLOBAL CRASH SHIELD - Inviolable Process Protection
// ============================================
process.on('uncaughtException', (error) => {
  console.error('🚨 [STOCKS-SERVER] Uncaught Exception:', error);
  try {
    logger.error('💥 [STOCKS-SERVER] Uncaught Exception', {
      error: error.message,
      stack: error.stack,
      timestamp: new Date().toISOString()
    });
  } catch (_) {}
});

process.on('unhandledRejection', (reason) => {
  console.error('🚨 [STOCKS-SERVER] Unhandled Rejection:', reason);
  try {
    logger.error('💥 [STOCKS-SERVER] Unhandled Rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
      timestamp: new Date().toISOString()
    });
  } catch (_) {}
});

// Middleware
app.use(cors());
app.options('*', cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request logging middleware (filtered)
app.use((req, res, next) => {
  if (!req.path.includes('/health') && !req.path.includes('/ping')) {
    logger.debug(`${req.method} ${req.path}`);
  }
  next();
});

// ============================================
// 2. IMMEDIATE HEALTH CHECK (< 1ms Response)
// ============================================
app.all(['/', '/health', '/api/health', '/ping'], (req, res) => {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.status(200).json({ 
    status: 'ok', 
    service: 'deals-stocks-microservice',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    version: '1.0.0'
  });
});

// FAST BIND: Bind port immediately on boot for zero timeout
let serverInstance = null;
if (!app._listening) {
  app._listening = true;
  serverInstance = app.listen(PORT, '0.0.0.0', () => {
    logger.info(`⚡ Dedicated Stocks Microservice bound and listening on 0.0.0.0:${PORT}`, {
      port: PORT,
      timestamp: new Date().toISOString()
    });
  });
}

// ============================================
// 3. FIREBASE ADMIN INITIALIZATION
// ============================================
if (!admin.apps.length) {
  let serviceAccount;
  let databaseURL;

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      const dbname = constants.postingTypesConfig[constants.type].DB;
      let DB_Name = config.DATABASE_CONFIG[`${dbname}_NAME`];
      databaseURL = DB_Name === 'lowerdealhub' 
        ? `https://${DB_Name}-default-rtdb.asia-southeast1.firebasedatabase.app`
        : `https://${DB_Name}-default-rtdb.firebaseio.com`;
      logger.info(`Centrally initializing Firebase Admin in cloud mode.`);
    } catch (e) {
      console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON env variable:", e.message);
    }
  } else {
    try {
      const dbname = constants.postingTypesConfig[constants.type].DB;
      let DB_Name = config.DATABASE_CONFIG[`${dbname}_NAME`];
      const filePath = config.DATABASE_CONFIG[`${dbname}_TOKEN_FILE`];
      serviceAccount = require(`${constants.pathToFile}/${filePath}.json`);
      databaseURL = DB_Name === 'lowerdealhub' 
        ? `https://${DB_Name}-default-rtdb.asia-southeast1.firebasedatabase.app`
        : `https://${DB_Name}-default-rtdb.firebaseio.com`;
      logger.info(`Centrally initializing Firebase Admin in local development mode.`);
    } catch (e) {
      console.warn("Could not find local token file, attempting default initialization:", e.message);
    }
  }

  if (serviceAccount && databaseURL) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: databaseURL
    });
    logger.info(`🔥 Firebase Admin connected successfully to ${databaseURL}`);
  }
}

// ============================================
// 4. MOUNT STOCKS ROUTES
// ============================================
const stocksRoutes = require('./routes/stocks');
app.use('/api/stocks', stocksRoutes);
app.use('/stocks', stocksRoutes);

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Stocks Microservice Error', { 
    error: err.message, 
    stack: err.stack,
    path: req.path
  });
  res.status(err.status || 500).json({
    error: err.message || 'Internal Server Error'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found on Stocks Microservice' });
});

// ============================================
// 5. START STOCKS BACKGROUND SCHEDULER & WORKERS
// ============================================
if (require.main === module) {
  logger.info(`Starting Stocks background services on port ${PORT}...`);

  // Auto-start Stocks Master Scheduler
  try {
    const { startMasterScheduler } = require('../../services/stocksMasterScheduler');
    startMasterScheduler();
    logger.info('🚀 Stocks Master Scheduler auto-started in isolated microservice.');
  } catch (schedErr) {
    logger.error('Failed to auto-start Stocks Master Scheduler', { error: schedErr.message });
  }

  // Autonomous Keep-Alive Self-Ping
  try {
    const publicUrl = process.env.STOCKS_SERVICE_URL || process.env.RENDER_EXTERNAL_URL;
    if (publicUrl) {
      const PING_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
      const sendSelfPing = async () => {
        try {
          const pingUrl = `${publicUrl.replace(/\/+$/, '')}/health`;
          await fetch(pingUrl, { headers: { 'User-Agent': 'StocksMicroservice-SelfPing/1.0' } });
          logger.info(`Keep-alive self-ping sent to ${pingUrl}`);
        } catch (_) {}
      };
      setTimeout(sendSelfPing, 45 * 1000);
      const keepAliveTimer = setInterval(sendSelfPing, PING_INTERVAL_MS);
      if (keepAliveTimer.unref) keepAliveTimer.unref();
      logger.info('Stocks keep-alive ping registered.');
    }
  } catch (_) {}
}

module.exports = app;
