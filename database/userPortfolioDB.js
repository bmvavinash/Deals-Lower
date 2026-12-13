const fs = require('fs');
const path = require('path');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('userPortfolioDB');

const BACKUP_DIR = path.join(__dirname, 'backups');
const BACKUP_FILE = path.join(BACKUP_DIR, 'user_portfolios.json');
const TELEGRAM_USERS_FILE = path.join(BACKUP_DIR, 'telegram_users.json');

// In-memory cache for fast, sub-5ms responses
const memoryPortfolios = new Map();
const telegramUserMap = new Map(); // username (lowercase) -> { chatId, username, firstName, linkedAt }

// Ensure backup directory exists
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

// Default strategy settings per user
const DEFAULT_STRATEGY_SETTINGS = {
  // Mode: 'RIGOROUS' (Intraday/Swing micro dip 2-3% / surge +5% alerts) | 'LONG_TERM' (Patient accumulation & exit calls)
  portfolioMode: 'RIGOROUS',
  // Saturation Controls (Account-level Top accumulation ceiling & Lower core-holding floor)
  enableTopSaturation: true,      // True: stop buy dips once top saturation cap is reached; False: unlimited accumulation alerts
  enableLowerSaturation: false,   // True: protect core floor (e.g. ₹20k) from profit-booking sells; False: sell targets fire on all holdings
  // Saturation Point: Default allocation target per stock (e.g. ₹30,000)
  defaultStockSaturation: 30000,
  // Lower Bottom Saturation Floor: Default core holding to keep (e.g. ₹20,000) — only explicit Sell/Exit alerts fire below this
  defaultLowerSaturation: 20000,
  // Per-stock custom saturation limit overrides: { 'SYMBOL': 50000 }
  stockSaturationOverrides: {},
  // Per-stock custom lower floor overrides: { 'SYMBOL': 20000 }
  stockLowerSaturationOverrides: {},
  // Per-stock saturation enable/disable flags: { 'SYMBOL': { topEnabled?: boolean, lowerEnabled?: boolean } }
  stockSaturationModes: {},
  // Star Cappings (Upper overall portfolio exposure ceiling per star tier)
  starCapping: {
    star5: 100000, // ₹1,00,000 for 5-star
    star4: 80000,  // ₹80,000 for 4-star
    star3: 50000,  // ₹50,000 for 3-star
    star2: 30000,  // ₹30,000 for 2-star
    star1: 10000,  // ₹10,000 for 1-star
    unrated: 25000 // ₹25,000 for unrated
  },
  // Rigorous Mode: price-tiered defaults (3% dip / 5% surge default for >= ₹1,000 stocks, scaled higher for low-priced stocks)
  rigorousDipPercent: 3.0,        // Default 3% dip threshold for accumulation
  rigorousProfitPercent: 5.0,     // Default 5% gain threshold for profit booking
  usePriceScaledThresholds: true, // Scale percentage thresholds dynamically by share price tier in Rigorous Mode
  rigorousStarFilter: [3, 4, 5],  // Applicable to 3★, 4★, 5★ stocks
  
  // Long-Term Mode: Strict state-transition alerts (NON_BUY -> BUY_ZONE, NON_SELL -> SELL_ZONE)
  longTermDipPercent: 10.0,
  longTermProfitPercent: 25.0,

  // General thresholds (backwards compatible)
  buyDipThresholdPercent: 3.0,
  sellProfitThresholdPercent: 5.0,
  sellOnAdvisoryExit: true,     // Inviolable: Alert sell on WhatsApp/Advisory SELL / EXIT regardless of mode
  notificationScope: 'ALL',     // 'ALL' | 'FAVORITES_AND_HOLDINGS' | 'FAVORITES_ONLY'
  enableTelegram: true,
  enableWhatsapp: true,
  whatsappPhone: '',            // User's WhatsApp phone number (e.g. 919951797149)
  cooldownHours: 6,
  maxDailyAlerts: 5             // Anti-Spam: Max 5 alerts per day per user
};

const DEFAULT_DEMAT_ACCOUNTS = [
  'Zerodha',
  'Groww',
  'Angel One',
  'Upstox',
  'Fortify Demat 1',
  'Fortify Demat 2',
  'HDFC Sky',
  'ICICI Direct'
];

/**
 * Load local backup into memory on startup
 */
function loadLocalData() {
  try {
    if (fs.existsSync(BACKUP_FILE)) {
      const raw = fs.readFileSync(BACKUP_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (typeof data === 'object' && data !== null) {
        Object.entries(data).forEach(([userId, portfolio]) => {
          memoryPortfolios.set(userId, portfolio);
        });
        logger.info(`Loaded ${memoryPortfolios.size} user portfolios from local backup.`);
      }
    }
  } catch (err) {
    logger.warn('Failed to load user portfolios local backup:', { error: err.message });
  }

  try {
    if (fs.existsSync(TELEGRAM_USERS_FILE)) {
      const raw = fs.readFileSync(TELEGRAM_USERS_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (typeof data === 'object' && data !== null) {
        Object.entries(data).forEach(([username, info]) => {
          telegramUserMap.set(username.toLowerCase().replace(/^@/, ''), info);
        });
        logger.info(`Loaded ${telegramUserMap.size} telegram user mappings from local backup.`);
      }
    }
  } catch (err) {
    logger.warn('Failed to load telegram users backup:', { error: err.message });
  }
}

// Initial load
loadLocalData();

/**
 * Persist in-memory state to disk
 */
function persistToDisk() {
  try {
    const portfoliosObj = {};
    for (const [userId, portfolio] of memoryPortfolios.entries()) {
      portfoliosObj[userId] = portfolio;
    }
    fs.writeFileSync(BACKUP_FILE, JSON.stringify(portfoliosObj, null, 2), 'utf8');

    const telegramObj = {};
    for (const [username, info] of telegramUserMap.entries()) {
      telegramObj[username] = info;
    }
    fs.writeFileSync(TELEGRAM_USERS_FILE, JSON.stringify(telegramObj, null, 2), 'utf8');
  } catch (err) {
    logger.error('Failed to persist user portfolios to disk:', { error: err.message });
  }
}

let isRealtimeSyncInitialized = false;

/**
 * Ensure Firebase Admin is reliably initialized in all runtimes (local, cloud, scripts, workers)
 */
function ensureFirebaseInitialized() {
  try {
    const admin = require('firebase-admin');
    if (admin.apps && admin.apps.length > 0) {
      if (!isRealtimeSyncInitialized) initRealtimeSync(admin);
      return admin;
    }
    const constants = require('../config/constants');
    const config = require('../config/config');
    const dbname = constants.postingTypesConfig?.[constants.type]?.DB || 'lowerdealhub';
    const DB_Name = config.DATABASE_CONFIG?.[`${dbname}_NAME`] || 'lowerdealhub';
    let serviceAccount = null;

    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      try {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      } catch (e) {
        logger.warn('Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', { error: e.message });
      }
    }
    if (!serviceAccount) {
      try {
        const filePath = config.DATABASE_CONFIG?.[`${dbname}_TOKEN_FILE`];
        if (filePath && constants.pathToFile) {
          serviceAccount = require(`${constants.pathToFile}/${filePath}.json`);
        }
      } catch (e) {
        const altPaths = [
          path.join(process.cwd(), 'config', 'serviceAccount.json'),
          path.join(__dirname, '..', 'config', 'serviceAccount.json'),
          path.join('C:', 'Users', 'anila', 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json')
        ];
        for (const alt of altPaths) {
          if (fs.existsSync(alt)) {
            try {
              serviceAccount = require(alt);
              break;
            } catch (_) {}
          }
        }
      }
    }

    if (serviceAccount) {
      const dbURL = DB_Name === 'lowerdealhub'
        ? `https://${DB_Name}-default-rtdb.asia-southeast1.firebasedatabase.app`
        : `https://${DB_Name}-default-rtdb.firebaseio.com`;
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: dbURL
      });
      logger.info(`🔥 Firebase Admin auto-connected to ${dbURL}`);
      if (!isRealtimeSyncInitialized) initRealtimeSync(admin);
      return admin;
    }
  } catch (err) {
    logger.warn('Could not auto-initialize Firebase Admin in userPortfolioDB:', { error: err.message });
  }
  return null;
}

/**
 * Initialize bidirectional real-time listeners for instant multi-device sync
 */
function initRealtimeSync(admin) {
  if (isRealtimeSyncInitialized || !admin || !admin.apps?.length) return;
  try {
    const ref = admin.database().ref('stocks/user_portfolios');
    ref.on('child_changed', (snapshot) => {
      try {
        const updated = snapshot.val();
        const key = cleanKey(snapshot.key);
        if (updated && typeof updated === 'object') {
          const current = memoryPortfolios.get(key);
          const currentTs = new Date(current?.updatedAt || 0).getTime();
          const remoteTs = new Date(updated.updatedAt || 0).getTime();
          if (!current || remoteTs >= currentTs) {
            memoryPortfolios.set(key, updated);
            persistToDisk();
            logger.info(`🔄 Cloud Realtime Sync: Updated portfolio "${key}" from cloud DB (${updated.holdings?.length || 0} holdings)`);
          }
        }
      } catch (e) {
        logger.debug('Error in realtime child_changed handler:', { error: e.message });
      }
    });

    ref.on('child_added', (snapshot) => {
      try {
        const added = snapshot.val();
        const key = cleanKey(snapshot.key);
        if (added && typeof added === 'object') {
          const current = memoryPortfolios.get(key);
          const currentTs = new Date(current?.updatedAt || 0).getTime();
          const remoteTs = new Date(added.updatedAt || 0).getTime();
          if (!current || remoteTs >= currentTs) {
            memoryPortfolios.set(key, added);
            persistToDisk();
            logger.info(`🔄 Cloud Realtime Sync: New portfolio profile "${key}" loaded from cloud DB (${added.holdings?.length || 0} holdings)`);
          }
        }
      } catch (e) {
        logger.debug('Error in realtime child_added handler:', { error: e.message });
      }
    });

    isRealtimeSyncInitialized = true;
    logger.info('📡 Firebase Realtime Portfolio Sync active across all devices.');
  } catch (err) {
    logger.debug('Failed to initialize Firebase Realtime Sync listeners:', { error: err.message });
  }
}

/**
 * Lazy get Firebase DB reference
 */
function getFirebaseRef(pathStr) {
  try {
    const admin = ensureFirebaseInitialized();
    if (admin && admin.apps && admin.apps.length > 0) {
      return admin.database().ref(pathStr);
    }
  } catch (_) {}
  return null;
}

/**
 * Clean user ID for safe database path keys
 */
function cleanKey(raw) {
  return String(raw || 'default_user').replace(/[.#$[\]]/g, '_').toLowerCase();
}

/**
 * Get or initialize user portfolio (with cloud fallback and forceRemoteSync option)
 */
async function getUserPortfolio(userId = 'default_user', options = {}) {
  const key = cleanKey(userId);
  const { forceRemoteSync = false } = options;
  let portfolio = memoryPortfolios.get(key);

  // If forceRemoteSync is requested or not in memory, query Firebase RTDB with fast timeout
  const ref = getFirebaseRef(`stocks/user_portfolios/${key}`);
  if (ref && (forceRemoteSync || !portfolio)) {
    try {
      const snap = await Promise.race([
        ref.once('value'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase timeout')), 2500))
      ]);
      if (snap && snap.exists()) {
        const remote = snap.val();
        if (remote && typeof remote === 'object') {
          const remoteTs = new Date(remote.updatedAt || 0).getTime();
          const localTs = new Date(portfolio?.updatedAt || 0).getTime();
          if (!portfolio || remoteTs >= localTs) {
            portfolio = remote;
            memoryPortfolios.set(key, portfolio);
            persistToDisk();
            logger.info(`☁️ Cloud DB sync: Loaded portfolio "${key}" (${portfolio.holdings?.length || 0} holdings, updatedAt: ${portfolio.updatedAt})`);
          }
        }
      }
    } catch (err) {
      logger.debug(`Firebase read for "${key}" timed out or offline, using local/in-memory data: ${err.message}`);
    }
  }

  if (!portfolio) {
    portfolio = {
      userId: key,
      email: key.includes('@') ? key : `${key}@lowerdeal.com`,
      telegram: {
        username: '',
        chatId: ''
      },
      dematAccounts: [...DEFAULT_DEMAT_ACCOUNTS],
      strategySettings: { ...DEFAULT_STRATEGY_SETTINGS },
      holdings: [],
      favorites: [],
      excludedStocks: [],
      lastZoneBySymbol: {},
      alertsHistory: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    memoryPortfolios.set(key, portfolio);
    persistToDisk();
  }

  // Ensure fields are properly structured with defaults
  if (!portfolio.strategySettings) {
    portfolio.strategySettings = { ...DEFAULT_STRATEGY_SETTINGS };
  } else {
    portfolio.strategySettings = {
      ...DEFAULT_STRATEGY_SETTINGS,
      ...portfolio.strategySettings,
      starCapping: {
        ...DEFAULT_STRATEGY_SETTINGS.starCapping,
        ...(portfolio.strategySettings.starCapping || {})
      },
      stockSaturationOverrides: {
        ...(portfolio.strategySettings.stockSaturationOverrides || {})
      }
    };
  }

  if (!Array.isArray(portfolio.dematAccounts) || portfolio.dematAccounts.length === 0) {
    portfolio.dematAccounts = [...DEFAULT_DEMAT_ACCOUNTS];
  }

  if (!Array.isArray(portfolio.holdings)) {
    portfolio.holdings = [];
  }

  if (!Array.isArray(portfolio.alertsHistory)) {
    portfolio.alertsHistory = [];
  } else {
    // Sanitize alertsHistory to eliminate any undefined values for Firebase
    portfolio.alertsHistory = portfolio.alertsHistory.map(a => ({
      id: a.id || `alt_${Date.now()}`,
      symbol: a.symbol || '',
      alertType: a.alertType || '',
      cmp: Number(a.cmp) || 0,
      weightedAvgBuyPrice: Number(a.weightedAvgBuyPrice) || 0,
      pnlPercent: Number(a.pnlPercent) || 0,
      deliveredVia: a.deliveredVia || 'channel_mention',
      sentAt: a.sentAt || new Date().toISOString()
    }));
  }

  if (!Array.isArray(portfolio.favorites)) {
    portfolio.favorites = [];
  }

  if (!Array.isArray(portfolio.excludedStocks)) {
    portfolio.excludedStocks = [];
  }

  if (!portfolio.lastZoneBySymbol || typeof portfolio.lastZoneBySymbol !== 'object') {
    portfolio.lastZoneBySymbol = {};
  }

  return portfolio;
}

/**
 * Save user portfolio (with guaranteed Firebase RTDB push)
 */
async function saveUserPortfolio(userId = 'default_user', updates = {}) {
  const key = cleanKey(userId);
  const existing = await getUserPortfolio(key, { forceRemoteSync: false });

  const updated = {
    ...existing,
    ...updates,
    userId: key,
    updatedAt: new Date().toISOString()
  };

  memoryPortfolios.set(key, updated);
  persistToDisk();

  // Await push to Firebase RTDB with safe timeout so cross-device sync is guaranteed
  let firebaseSynced = false;
  const ref = getFirebaseRef(`stocks/user_portfolios/${key}`);
  if (ref) {
    try {
      const cleanPayload = JSON.parse(JSON.stringify(updated));
      await Promise.race([
        ref.set(cleanPayload),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase push timed out (4s)')), 4000))
      ]);
      firebaseSynced = true;
      logger.info(`✅ Portfolio for "${key}" successfully saved & synced to Firebase Cloud DB (${updated.holdings?.length || 0} holdings)`);
    } catch (err) {
      logger.warn(`Failed to sync user portfolio "${key}" to Firebase:`, { error: err.message });
    }
  } else {
    logger.warn(`Firebase reference unavailable; portfolio "${key}" saved only to local disk.`);
  }

  return { ...updated, firebaseSynced };
}

/**
 * Update strategy settings for a user
 */
async function updateStrategySettings(userId = 'default_user', settings = {}) {
  const portfolio = await getUserPortfolio(userId);
  portfolio.strategySettings = {
    ...DEFAULT_STRATEGY_SETTINGS,
    ...portfolio.strategySettings,
    ...settings,
    starCapping: {
      ...(portfolio.strategySettings?.starCapping || DEFAULT_STRATEGY_SETTINGS.starCapping),
      ...(settings.starCapping || {})
    },
    stockSaturationOverrides: {
      ...(portfolio.strategySettings?.stockSaturationOverrides || {}),
      ...(settings.stockSaturationOverrides || {})
    },
    stockLowerSaturationOverrides: {
      ...(portfolio.strategySettings?.stockLowerSaturationOverrides || {}),
      ...(settings.stockLowerSaturationOverrides || {})
    },
    stockSaturationModes: {
      ...(portfolio.strategySettings?.stockSaturationModes || {}),
      ...(settings.stockSaturationModes || {})
    }
  };
  return saveUserPortfolio(userId, portfolio);
}

/**
 * Set custom top/lower saturation limits and mode flags for a specific stock
 */
async function setStockSaturation(userId = 'default_user', symbol, saturationAmount, options = {}) {
  const portfolio = await getUserPortfolio(userId);
  const cleanSym = String(symbol || '').toUpperCase().trim();
  if (!cleanSym) throw new Error('Stock symbol is required');

  if (!portfolio.strategySettings) {
    portfolio.strategySettings = { ...DEFAULT_STRATEGY_SETTINGS };
  }
  if (!portfolio.strategySettings.stockSaturationOverrides) {
    portfolio.strategySettings.stockSaturationOverrides = {};
  }
  if (!portfolio.strategySettings.stockLowerSaturationOverrides) {
    portfolio.strategySettings.stockLowerSaturationOverrides = {};
  }
  if (!portfolio.strategySettings.stockSaturationModes) {
    portfolio.strategySettings.stockSaturationModes = {};
  }

  if (saturationAmount !== undefined && saturationAmount !== null) {
    const amt = Math.max(0, Number(saturationAmount) || 0);
    if (amt > 0) {
      portfolio.strategySettings.stockSaturationOverrides[cleanSym] = amt;
    } else {
      delete portfolio.strategySettings.stockSaturationOverrides[cleanSym];
    }
  }

  if (options && typeof options === 'object') {
    if (options.lowerSaturationAmount !== undefined && options.lowerSaturationAmount !== null) {
      const lowerAmt = Math.max(0, Number(options.lowerSaturationAmount) || 0);
      if (lowerAmt > 0) {
        portfolio.strategySettings.stockLowerSaturationOverrides[cleanSym] = lowerAmt;
      } else {
        delete portfolio.strategySettings.stockLowerSaturationOverrides[cleanSym];
      }
    }

    const existingMode = portfolio.strategySettings.stockSaturationModes[cleanSym] || {};
    const nextMode = { ...existingMode };
    if (options.topEnabled === null) {
      delete nextMode.topEnabled;
    } else if (typeof options.topEnabled === 'boolean') {
      nextMode.topEnabled = options.topEnabled;
    }
    if (options.lowerEnabled === null) {
      delete nextMode.lowerEnabled;
    } else if (typeof options.lowerEnabled === 'boolean') {
      nextMode.lowerEnabled = options.lowerEnabled;
    }
    if (Object.keys(nextMode).length > 0) {
      portfolio.strategySettings.stockSaturationModes[cleanSym] = nextMode;
    } else {
      delete portfolio.strategySettings.stockSaturationModes[cleanSym];
    }
  }

  return saveUserPortfolio(userId, portfolio);
}

/**
 * Add or update single holding
 */
async function addOrUpdateHolding(userId = 'default_user', holding = {}) {
  const portfolio = await getUserPortfolio(userId);
  const holdings = portfolio.holdings || [];

  const symbol = String(holding.symbol || '').toUpperCase().trim();
  if (!symbol) {
    throw new Error('Stock symbol is required');
  }

  const quantity = Math.max(0, Number(holding.quantity) || 0);
  const avgBuyPrice = Math.max(0, Number(holding.avgBuyPrice) || 0);
  const investedAmount = quantity * avgBuyPrice;
  const dematAccount = String(holding.dematAccount || 'Zerodha').trim();

  const holdingId = holding.id || `h_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  const existingIndex = holdings.findIndex(h => h.id === holdingId || (h.symbol === symbol && h.dematAccount === dematAccount));

  const holdingRecord = {
    id: holdingId,
    symbol,
    dematAccount,
    quantity,
    avgBuyPrice,
    investedAmount,
    notes: holding.notes || '',
    updatedAt: new Date().toISOString()
  };

  if (existingIndex >= 0) {
    holdings[existingIndex] = {
      ...holdings[existingIndex],
      ...holdingRecord
    };
  } else {
    holdings.push({
      ...holdingRecord,
      createdAt: new Date().toISOString()
    });
  }

  portfolio.holdings = holdings;
  return saveUserPortfolio(userId, portfolio);
}

/**
 * Delete a holding
 */
async function deleteHolding(userId = 'default_user', holdingId) {
  const portfolio = await getUserPortfolio(userId);
  portfolio.holdings = (portfolio.holdings || []).filter(h => h.id !== holdingId);
  return saveUserPortfolio(userId, portfolio);
}

/**
 * Bulk import holdings (from CSV/Excel parsed array or multi-broker dump)
 */
async function bulkImportHoldings(userId = 'default_user', newHoldings = [], replaceExisting = false) {
  const portfolio = await getUserPortfolio(userId);
  const existingHoldings = replaceExisting ? [] : (portfolio.holdings || []);
  const dematAccounts = portfolio.dematAccounts || [...DEFAULT_DEMAT_ACCOUNTS];

  const importedList = [];
  for (const item of newHoldings) {
    let rawSymbol = String(item.symbol || item.Symbol || item.ticker || item.Instrument || item.Stock || '').trim();
    if (!rawSymbol) continue;

    // Clean broker symbols (strip NSE:, BSE:, -EQ, .NS, quotes)
    let symbol = rawSymbol
      .replace(/^"(.*)"$/, '$1')
      .replace(/^(NSE|BSE):/i, '')
      .replace(/-(EQ|BE|SM)$/i, '')
      .replace(/\.(NS|BO)$/i, '')
      .toUpperCase()
      .trim();

    if (!symbol) continue;

    const quantity = Math.max(0, Number(String(item.quantity || item.Qty || item.Quantity || item.Shares || 0).replace(/[^\d.]/g, '')));
    const avgBuyPrice = Math.max(0, Number(String(item.avgBuyPrice || item.buyPrice || item.AvgPrice || item.Price || item.BuyPrice || item['Avg. cost'] || item['Avg. price'] || 0).replace(/[^\d.]/g, '')));
    const dematAccount = String(item.dematAccount || item.Account || item.Demat || item.Broker || 'Zerodha').trim();
    const notes = item.notes || item.Notes || '';
    const isin = item.isin || item.ISIN || undefined;
    const sector = item.sector || item.Sector || undefined;

    if (quantity <= 0 || avgBuyPrice <= 0) continue;

    // Auto-register new Demat account if not already present
    if (dematAccount && !dematAccounts.includes(dematAccount)) {
      dematAccounts.push(dematAccount);
    }

    const holdingId = `h_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
    const record = {
      id: holdingId,
      symbol,
      dematAccount,
      quantity,
      avgBuyPrice,
      investedAmount: quantity * avgBuyPrice,
      notes,
      isin,
      sector,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Replace if same symbol & dematAccount already exists
    const idx = existingHoldings.findIndex(h => h.symbol === symbol && h.dematAccount === dematAccount);
    if (idx >= 0) {
      existingHoldings[idx] = { ...existingHoldings[idx], ...record, id: existingHoldings[idx].id };
      importedList.push(existingHoldings[idx]);
    } else {
      existingHoldings.push(record);
      importedList.push(record);
    }
  }

  portfolio.holdings = existingHoldings;
  portfolio.dematAccounts = dematAccounts;
  const saveResult = await saveUserPortfolio(userId, portfolio);
  return {
    importedCount: importedList.length,
    totalHoldings: existingHoldings.length,
    dematAccounts,
    holdings: existingHoldings,
    firebaseSynced: Boolean(saveResult?.firebaseSynced)
  };
}

/**
 * Save Telegram User Link from Bot interaction (/start)
 */
function saveTelegramUserLink(username, chatId, extra = {}) {
  if (!username) return null;
  const cleanUser = String(username).toLowerCase().replace(/^@/, '').trim();
  const info = {
    username: cleanUser,
    chatId: String(chatId),
    firstName: extra.first_name || '',
    lastName: extra.last_name || '',
    linkedAt: new Date().toISOString()
  };

  telegramUserMap.set(cleanUser, info);
  persistToDisk();

  // Async sync to Firebase RTDB
  const ref = getFirebaseRef(`stocks/telegram_users/${cleanUser}`);
  if (ref) {
    ref.set(info).catch(err => {
      logger.warn('Failed to sync telegram user to Firebase:', { error: err.message });
    });
  }

  logger.info(`Linked Telegram user @${cleanUser} -> chatId: ${chatId}`);
  return info;
}

/**
 * Get Telegram ChatId for a Username
 */
function getTelegramChatIdForUsername(username) {
  if (!username) return null;
  const cleanUser = String(username).toLowerCase().replace(/^@/, '').trim();
  const info = telegramUserMap.get(cleanUser);
  return info?.chatId || null;
}

/**
 * Link Telegram Account (chatId + username) directly to a user's portfolio profile via /start deep-link
 */
async function linkTelegramToUser(userId, chatId, extra = {}) {
  const cleanId = cleanKey(userId);
  if (!cleanId) return null;

  const portfolio = await getUserPortfolio(cleanId);
  const username = extra.username ? String(extra.username).replace(/^@/, '').trim() : '';

  if (!portfolio.telegram) portfolio.telegram = {};
  if (username) portfolio.telegram.username = `@${username}`;
  portfolio.telegram.chatId = String(chatId);

  if (!portfolio.strategySettings) {
    portfolio.strategySettings = { ...DEFAULT_STRATEGY_SETTINGS };
  }
  portfolio.strategySettings.telegramChatId = String(chatId);
  if (username) portfolio.strategySettings.telegramUsername = `@${username}`;
  portfolio.strategySettings.enableTelegram = true;

  await saveUserPortfolio(cleanId, portfolio);

  if (username) {
    saveTelegramUserLink(username, chatId, extra);
  }

  logger.info(`✅ Successfully linked Telegram to portfolio profile "${cleanId}": chatId=${chatId}, username=@${username || 'N/A'}`);
  return portfolio;
}

/**
 * Explicitly create or sync a user profile across devices
 */
async function createUserPortfolio(userId, initialData = {}) {
  const key = cleanKey(userId);
  if (!key) throw new Error('Valid user ID required');

  let portfolio = await getUserPortfolio(key);

  if (initialData && typeof initialData === 'object') {
    if (initialData.dematAccounts && Array.isArray(initialData.dematAccounts)) {
      portfolio.dematAccounts = initialData.dematAccounts;
    }
    if (initialData.telegram) {
      portfolio.telegram = { ...(portfolio.telegram || {}), ...initialData.telegram };
    }
    if (initialData.strategySettings) {
      portfolio.strategySettings = {
        ...(portfolio.strategySettings || DEFAULT_STRATEGY_SETTINGS),
        ...initialData.strategySettings
      };
    }
  }

  // Force persist and push to cloud Firebase RTDB
  return await saveUserPortfolio(key, portfolio);
}

/**
 * Get all users with portfolios (syncs with Firebase RTDB across all devices)
 */
async function getAllUserPortfolios(options = {}) {
  const { forceRemoteSync = true } = options;
  const ref = getFirebaseRef('stocks/user_portfolios');
  if (ref && forceRemoteSync) {
    try {
      const snap = await Promise.race([
        ref.once('value'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase timeout')), 3000))
      ]);
      if (snap && snap.exists()) {
        const val = snap.val() || {};
        if (typeof val === 'object') {
          for (const [k, p] of Object.entries(val)) {
            if (p && typeof p === 'object' && (p.userId || k)) {
              const clean = cleanKey(p.userId || k);
              const existing = memoryPortfolios.get(clean);
              const remoteTs = new Date(p.updatedAt || 0).getTime();
              const existingTs = new Date(existing?.updatedAt || 0).getTime();
              if (!existing || remoteTs >= existingTs) {
                memoryPortfolios.set(clean, { ...(existing || {}), ...p });
              }
            }
          }
          persistToDisk();
        }
      }
    } catch (err) {
      logger.debug('Firebase read for all portfolios timed out or skipped:', { error: err.message });
    }
  }

  // Ensure default_user is always present
  if (!memoryPortfolios.has('default_user')) {
    await getUserPortfolio('default_user', { forceRemoteSync: false });
  }

  const list = [];
  for (const [userId, portfolio] of memoryPortfolios.entries()) {
    list.push(portfolio);
  }
  return list;
}

/**
 * Record alert sent in user history to enforce cooldown
 */
async function recordUserAlert(userId, alertRecord) {
  const portfolio = await getUserPortfolio(userId);
  if (!portfolio.alertsHistory) portfolio.alertsHistory = [];
  portfolio.alertsHistory.unshift({
    id: `alt_${Date.now()}`,
    symbol: alertRecord.symbol || '',
    alertType: alertRecord.alertType || '',
    cmp: Number(alertRecord.cmp) || 0,
    weightedAvgBuyPrice: Number(alertRecord.weightedAvgBuyPrice) || 0,
    pnlPercent: Number(alertRecord.pnlPercent) || 0,
    deliveredVia: alertRecord.deliveredVia || 'personal_dm',
    sentAt: new Date().toISOString()
  });

  // Keep last 100 alerts
  if (portfolio.alertsHistory.length > 100) {
    portfolio.alertsHistory = portfolio.alertsHistory.slice(0, 100);
  }

  return saveUserPortfolio(userId, portfolio);
}

/**
 * Atomically persist zone transition states and newly sent alert records in one DB write.
 * Prevents repeated same-zone firing and eliminates 20x redundant Firebase writes per cycle.
 */
async function updateUserZoneStates(userId = 'default_user', zoneUpdates = {}, newAlertRecords = []) {
  const hasZoneUpdates = zoneUpdates && Object.keys(zoneUpdates).length > 0;
  const hasNewAlerts = Array.isArray(newAlertRecords) && newAlertRecords.length > 0;
  if (!hasZoneUpdates && !hasNewAlerts) return null;

  const portfolio = await getUserPortfolio(userId);
  if (!portfolio.lastZoneBySymbol || typeof portfolio.lastZoneBySymbol !== 'object') {
    portfolio.lastZoneBySymbol = {};
  }

  let changed = false;
  if (hasZoneUpdates) {
    for (const [key, nextState] of Object.entries(zoneUpdates)) {
      const prev = portfolio.lastZoneBySymbol[key];
      const nextZone = nextState?.zone || 'NEUTRAL';
      const nextCmp = Number(nextState?.lastAlertCmp || 0);
      if (!prev || prev.zone !== nextZone || (nextCmp > 0 && Number(prev.lastAlertCmp || 0) !== nextCmp)) {
        portfolio.lastZoneBySymbol[key] = {
          zone: nextZone,
          lastAlertCmp: nextCmp > 0 ? nextCmp : Number(prev?.lastAlertCmp || 0),
          updatedAt: nextState?.updatedAt || new Date().toISOString()
        };
        changed = true;
      }
    }
  }

  if (hasNewAlerts) {
    if (!Array.isArray(portfolio.alertsHistory)) portfolio.alertsHistory = [];
    const nowIso = new Date().toISOString();
    const formatted = newAlertRecords.map((alertRecord, idx) => ({
      id: `alt_${Date.now()}_${idx}`,
      symbol: alertRecord.symbol || '',
      alertType: alertRecord.alertType || '',
      cmp: Number(alertRecord.cmp) || 0,
      weightedAvgBuyPrice: Number(alertRecord.weightedAvgBuyPrice) || 0,
      pnlPercent: Number(alertRecord.pnlPercent) || 0,
      deliveredVia: alertRecord.deliveredVia || 'personal_dm',
      sentAt: nowIso
    }));
    portfolio.alertsHistory = [...formatted, ...portfolio.alertsHistory].slice(0, 100);
    changed = true;
  }

  if (!changed) return portfolio;
  return saveUserPortfolio(userId, portfolio);
}

/**
 * Get user favorite stock symbols
 */
async function getUserFavorites(userId = 'default_user') {
  const portfolio = await getUserPortfolio(userId);
  return Array.isArray(portfolio.favorites) ? portfolio.favorites : [];
}

/**
 * Toggle stock favorite status
 */
async function toggleUserFavorite(userId = 'default_user', symbol) {
  if (!symbol || typeof symbol !== 'string') {
    throw new Error('Stock symbol is required');
  }
  const cleanSymbol = symbol.toUpperCase().trim();
  const portfolio = await getUserPortfolio(userId);
  if (!Array.isArray(portfolio.favorites)) {
    portfolio.favorites = [];
  }

  const index = portfolio.favorites.indexOf(cleanSymbol);
  let added = false;
  if (index > -1) {
    portfolio.favorites.splice(index, 1);
    added = false;
  } else {
    portfolio.favorites.push(cleanSymbol);
    added = true;
    // Keep favorites and excluded (de-starred/muted) mutually exclusive
    if (Array.isArray(portfolio.excludedStocks)) {
      portfolio.excludedStocks = portfolio.excludedStocks.filter(s => s !== cleanSymbol);
    }
  }

  await saveUserPortfolio(userId, portfolio);
  return {
    symbol: cleanSymbol,
    isFavorite: added,
    favorites: portfolio.favorites,
    excludedStocks: Array.isArray(portfolio.excludedStocks) ? portfolio.excludedStocks : []
  };
}

/**
 * Set full user favorites list
 */
async function setUserFavorites(userId = 'default_user', favorites = []) {
  if (!Array.isArray(favorites)) {
    throw new Error('Favorites must be an array of symbols');
  }
  const cleanFavorites = favorites
    .map(s => String(s || '').toUpperCase().trim())
    .filter(Boolean);
  const uniqueFavorites = Array.from(new Set(cleanFavorites));

  const portfolio = await getUserPortfolio(userId);
  portfolio.favorites = uniqueFavorites;
  if (Array.isArray(portfolio.excludedStocks) && uniqueFavorites.length > 0) {
    const favSet = new Set(uniqueFavorites);
    portfolio.excludedStocks = portfolio.excludedStocks.filter(s => !favSet.has(s));
  }
  await saveUserPortfolio(userId, portfolio);
  return {
    favorites: portfolio.favorites,
    excludedStocks: Array.isArray(portfolio.excludedStocks) ? portfolio.excludedStocks : []
  };
}

/**
 * Get user de-starred / muted (excluded) stock symbols
 */
async function getUserExcludedStocks(userId = 'default_user') {
  const portfolio = await getUserPortfolio(userId);
  return Array.isArray(portfolio.excludedStocks) ? portfolio.excludedStocks : [];
}

/**
 * Toggle de-starred / muted (excluded) status for a stock symbol
 */
async function toggleUserExcludedStock(userId = 'default_user', symbol) {
  if (!symbol || typeof symbol !== 'string') {
    throw new Error('Stock symbol is required');
  }
  const cleanSymbol = symbol.toUpperCase().trim();
  const portfolio = await getUserPortfolio(userId);
  if (!Array.isArray(portfolio.excludedStocks)) {
    portfolio.excludedStocks = [];
  }
  if (!Array.isArray(portfolio.favorites)) {
    portfolio.favorites = [];
  }

  const index = portfolio.excludedStocks.indexOf(cleanSymbol);
  let excluded = false;
  if (index > -1) {
    portfolio.excludedStocks.splice(index, 1);
    excluded = false;
  } else {
    portfolio.excludedStocks.push(cleanSymbol);
    excluded = true;
    // De-starring / muting automatically removes from starred favorites
    portfolio.favorites = portfolio.favorites.filter(s => s !== cleanSymbol);
  }

  await saveUserPortfolio(userId, portfolio);
  return {
    symbol: cleanSymbol,
    isExcluded: excluded,
    excludedStocks: portfolio.excludedStocks,
    favorites: portfolio.favorites
  };
}

/**
 * Set full user excluded (de-starred / muted) stocks list
 */
async function setUserExcludedStocks(userId = 'default_user', excludedStocks = []) {
  if (!Array.isArray(excludedStocks)) {
    throw new Error('Excluded stocks must be an array of symbols');
  }
  const cleanExcluded = excludedStocks
    .map(s => String(s || '').toUpperCase().trim())
    .filter(Boolean);
  const uniqueExcluded = Array.from(new Set(cleanExcluded));

  const portfolio = await getUserPortfolio(userId);
  portfolio.excludedStocks = uniqueExcluded;
  if (Array.isArray(portfolio.favorites) && uniqueExcluded.length > 0) {
    const excSet = new Set(uniqueExcluded);
    portfolio.favorites = portfolio.favorites.filter(s => !excSet.has(s));
  }
  await saveUserPortfolio(userId, portfolio);
  return {
    excludedStocks: portfolio.excludedStocks,
    favorites: Array.isArray(portfolio.favorites) ? portfolio.favorites : []
  };
}

module.exports = {
  getUserPortfolio,
  createUserPortfolio,
  saveUserPortfolio,
  updateStrategySettings,
  addOrUpdateHolding,
  deleteHolding,
  bulkImportHoldings,
  saveTelegramUserLink,
  linkTelegramToUser,
  getTelegramChatIdForUsername,
  getAllUserPortfolios,
  recordUserAlert,
  updateUserZoneStates,
  getUserFavorites,
  toggleUserFavorite,
  setUserFavorites,
  getUserExcludedStocks,
  toggleUserExcludedStock,
  setUserExcludedStocks,
  setStockSaturation,
  ensureFirebaseInitialized,
  initRealtimeSync,
  DEFAULT_STRATEGY_SETTINGS,
  DEFAULT_DEMAT_ACCOUNTS
};
