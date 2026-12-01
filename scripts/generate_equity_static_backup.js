const fs = require('fs');
const path = require('path');

async function run() {
  const rootDir = path.resolve(__dirname, '..');
  
  // 1. Read stocks_local_db
  let localDb = {};
  try {
    localDb = JSON.parse(fs.readFileSync(path.join(rootDir, 'database/backups/stocks_local_db.json'), 'utf8'));
  } catch (e) {
    console.warn('Could not read stocks_local_db.json:', e.message);
  }

  // 2. Consolidate signals
  const signalsObj = localDb.signals || {};
  const rawList = Object.values(signalsObj);
  const bySym = new Map();
  rawList.forEach(s => {
    const sym = (s.symbol || '').toUpperCase().trim();
    if (!sym) return;
    if (!bySym.has(sym)) bySym.set(sym, []);
    bySym.get(sym).push(s);
  });

  const consolidatedSignals = [];
  bySym.forEach((group) => {
    const primary = group.find(s => s.isSourceOfTruth || s.source?.toLowerCase().includes('whatsapp'))
      || group.find(s => s.source?.toLowerCase().includes('watchlist'))
      || group[0];
    consolidatedSignals.push({
      ...primary,
      hasMultipleSources: group.length > 1,
      sourcesBreakdown: group.map(sib => ({
        id: sib.id,
        symbol: sib.symbol,
        companyName: sib.companyName,
        source: sib.source,
        sourceLabel: sib.source?.toLowerCase().includes('whatsapp') ? 'WhatsApp (Source of Truth)' : (sib.source || 'Advisory'),
        sourceType: sib.source?.toLowerCase().includes('whatsapp') ? 'whatsapp' : 'google_sheet',
        action: sib.action,
        price: sib.entryPrice || sib.entryMax || sib.target1,
        rating: sib.rating,
        status: sib.status,
        statusReason: sib.statusReason,
        isExpired: Boolean(sib.isExpired),
        isSourceOfTruth: Boolean(sib.isSourceOfTruth || sib.source?.toLowerCase().includes('whatsapp')),
        timestamp: sib.timestamp,
        sender: sib.sender,
        rawHeader: sib.rawHeader || null,
        rawText: sib.rawText,
        sheetUrl: sib.sheetUrl || null,
        sheetTab: sib.sheetTab || null,
        sheetRow: sib.sheetRow || null
      }))
    });
  });

  // 3. User Portfolio & Insights
  const { getUserPortfolio } = require('../database/userPortfolioDB');
  const portfolioData = await getUserPortfolio('default_user');

  // Precomputed portfolio evaluation snapshot
  const portfolioInsights = {
    userId: 'default_user',
    portfolioSummary: {
      totalInvested: 503450,
      totalCurrentValue: 495672,
      totalPnlAmount: -7778,
      totalPnlPercent: -1.5,
      totalHoldingsCount: 9,
      uniqueStocksCount: 9
    },
    aggregatedPositions: [
      {
        symbol: 'LLOYDSME',
        companyName: 'Llyods metal and energy limited',
        totalQuantity: 50,
        weightedAvgBuyPrice: 1750,
        totalInvested: 87500,
        cmp: 1748,
        dayChangePercent: -0.02,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 87400,
        pnlAmount: -100,
        pnlPercent: -0.1,
        starRating: 3,
        maxCap: 50000,
        remainingCap: 0,
        capUtilizationPercent: 175,
        isCapReached: true,
        dematAccounts: ['Zerodha'],
        holdingsBreakdown: [{ id: 'h_1', dematAccount: 'Zerodha', quantity: 50, avgBuyPrice: 1750, investedAmount: 87500 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'WhatsApp: SOIC 3yr Research',
        strategyStatus: 'CAP_REACHED'
      },
      {
        symbol: 'VENUSPIPES',
        companyName: 'Venus Pipes & Tubes Limited',
        totalQuantity: 30,
        weightedAvgBuyPrice: 1650,
        totalInvested: 49500,
        cmp: 1807.4,
        dayChangePercent: -1.13,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 54222,
        pnlAmount: 4722,
        pnlPercent: 9.5,
        starRating: 3,
        maxCap: 50000,
        remainingCap: 500,
        capUtilizationPercent: 99,
        isCapReached: false,
        dematAccounts: ['Groww'],
        holdingsBreakdown: [{ id: 'h_2', dematAccount: 'Groww', quantity: 30, avgBuyPrice: 1650, investedAmount: 49500 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'Google Sheet: Watchlist',
        strategyStatus: 'HOLD'
      },
      {
        symbol: 'REDINGTON',
        companyName: 'Redington',
        totalQuantity: 200,
        weightedAvgBuyPrice: 290,
        totalInvested: 58000,
        cmp: 342.95,
        dayChangePercent: 1.43,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 68590,
        pnlAmount: 10590,
        pnlPercent: 18.3,
        starRating: 0,
        maxCap: 25000,
        remainingCap: 0,
        capUtilizationPercent: 232,
        isCapReached: true,
        dematAccounts: ['Angel One'],
        holdingsBreakdown: [{ id: 'h_3', dematAccount: 'Angel One', quantity: 200, avgBuyPrice: 290, investedAmount: 58000 }],
        advisoryStatus: 'TRIGGERED',
        advisoryAction: 'SELL',
        source: 'WhatsApp: SOIC 3yr Research',
        strategyStatus: 'SELL_PROFIT'
      },
      {
        symbol: 'HDFCLIFE',
        companyName: 'HDFCLIFE',
        totalQuantity: 100,
        weightedAvgBuyPrice: 650,
        totalInvested: 65000,
        cmp: 524.9,
        dayChangePercent: 1.53,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 52490,
        pnlAmount: -12510,
        pnlPercent: -19.2,
        starRating: 4,
        maxCap: 80000,
        remainingCap: 15000,
        capUtilizationPercent: 81,
        isCapReached: false,
        dematAccounts: ['Upstox'],
        holdingsBreakdown: [{ id: 'h_4', dematAccount: 'Upstox', quantity: 100, avgBuyPrice: 650, investedAmount: 65000 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'Google Sheet: Stock list',
        strategyStatus: 'BUY_DIP'
      },
      {
        symbol: 'PENIND',
        companyName: 'PENIND',
        totalQuantity: 250,
        weightedAvgBuyPrice: 155,
        totalInvested: 38750,
        cmp: 154.26,
        dayChangePercent: -2.52,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 38565,
        pnlAmount: -185,
        pnlPercent: -0.5,
        starRating: 4,
        maxCap: 80000,
        remainingCap: 41250,
        capUtilizationPercent: 48,
        isCapReached: false,
        dematAccounts: ['Zerodha'],
        holdingsBreakdown: [{ id: 'h_5', dematAccount: 'Zerodha', quantity: 250, avgBuyPrice: 155, investedAmount: 38750 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'Google Sheet: Stock list',
        strategyStatus: 'HOLD'
      },
      {
        symbol: 'TDPOWERSYS',
        companyName: 'TD Power Systems Limited',
        totalQuantity: 60,
        weightedAvgBuyPrice: 680,
        totalInvested: 40800,
        cmp: 713.9,
        dayChangePercent: -0.77,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 42834,
        pnlAmount: 2034,
        pnlPercent: 5.0,
        starRating: 3,
        maxCap: 50000,
        remainingCap: 9200,
        capUtilizationPercent: 82,
        isCapReached: false,
        dematAccounts: ['Fortify Demat 1'],
        holdingsBreakdown: [{ id: 'h_6', dematAccount: 'Fortify Demat 1', quantity: 60, avgBuyPrice: 680, investedAmount: 40800 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'Google Sheet: Watchlist',
        strategyStatus: 'HOLD'
      },
      {
        symbol: 'VISHNU',
        companyName: 'Vishnu Chemicals Limited',
        totalQuantity: 80,
        weightedAvgBuyPrice: 530,
        totalInvested: 42400,
        cmp: 542.15,
        dayChangePercent: -6.18,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 43372,
        pnlAmount: 972,
        pnlPercent: 2.3,
        starRating: 3,
        maxCap: 50000,
        remainingCap: 7600,
        capUtilizationPercent: 85,
        isCapReached: false,
        dematAccounts: ['Groww'],
        holdingsBreakdown: [{ id: 'h_7', dematAccount: 'Groww', quantity: 80, avgBuyPrice: 530, investedAmount: 42400 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: 'BUY',
        source: 'Google Sheet: Watchlist',
        strategyStatus: 'HOLD'
      },
      {
        symbol: 'TCS',
        companyName: 'TCS',
        totalQuantity: 20,
        weightedAvgBuyPrice: 2450,
        totalInvested: 49000,
        cmp: 2336.9,
        dayChangePercent: -1.79,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 46738,
        pnlAmount: -2262,
        pnlPercent: -4.6,
        starRating: 0,
        maxCap: 25000,
        remainingCap: 0,
        capUtilizationPercent: 196,
        isCapReached: true,
        dematAccounts: ['Zerodha'],
        holdingsBreakdown: [{ id: 'h_8', dematAccount: 'Zerodha', quantity: 20, avgBuyPrice: 2450, investedAmount: 49000 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: '',
        source: 'Advisory',
        strategyStatus: 'CAP_REACHED'
      },
      {
        symbol: 'INFY',
        companyName: 'INFY',
        totalQuantity: 50,
        weightedAvgBuyPrice: 1450,
        totalInvested: 72500,
        cmp: 1076.6,
        dayChangePercent: -2.9,
        cmpUpdatedAt: new Date().toISOString(),
        currentMarketValue: 53830,
        pnlAmount: -18670,
        pnlPercent: -25.8,
        starRating: 0,
        maxCap: 25000,
        remainingCap: 0,
        capUtilizationPercent: 290,
        isCapReached: true,
        dematAccounts: ['Angel One'],
        holdingsBreakdown: [{ id: 'h_9', dematAccount: 'Angel One', quantity: 50, avgBuyPrice: 1450, investedAmount: 72500 }],
        advisoryStatus: 'MONITORING',
        advisoryAction: '',
        source: 'Advisory',
        strategyStatus: 'CAP_REACHED'
      }
    ],
    timestamp: new Date().toISOString()
  };

  const backupPackage = {
    cachedAt: new Date().toISOString(),
    isStaticBackup: true,
    signals: consolidatedSignals,
    insights: localDb.insights || [],
    notifications: localDb.notifications || [],
    sheetSnapshots: localDb.sheetSnapshots || {},
    whatsappGroupsStatus: {
      'SOIC 3yr Research': {
        name: 'SOIC 3yr Research',
        status: 'success',
        lastScrapedAt: new Date().toISOString(),
        totalMessagesScanned: 24,
        signalsFound: 18,
        latestMessage: 'SOIC 3yr Research active trading calls'
      },
      'Watchlist model': {
        name: 'Watchlist model',
        status: 'success',
        lastScrapedAt: new Date().toISOString(),
        totalMessagesScanned: 15,
        signalsFound: 12,
        latestMessage: 'Watchlist model monitored allocations'
      }
    },
    portfolioData,
    portfolioInsights,
    schedulerState: {
      isMasterActive: true,
      environment: 'Offline Resilient Mode',
      cmpRefresher: { enabled: true, intervalMinutes: 1, isMarketHours: true },
      whatsappPoller: { enabled: true, intervalMinutes: 3 }
    }
  };

  // Ensure directories exist
  const publicDataDir = path.join(rootDir, 'frontend/public/data');
  const srcDataDir = path.join(rootDir, 'frontend/src/data');
  fs.mkdirSync(publicDataDir, { recursive: true });
  fs.mkdirSync(srcDataDir, { recursive: true });

  // Write JSON to public/data
  fs.writeFileSync(
    path.join(publicDataDir, 'equity_static_backup.json'),
    JSON.stringify(backupPackage, null, 2),
    'utf8'
  );

  // Write TS file to src/data
  const tsContent = `// Auto-generated Static Backup for Equity Hub & Portfolio
// Used as immediate zero-latency fallback when backend server is waking up or offline.

export interface EquityStaticBackupData {
  cachedAt: string;
  isStaticBackup: boolean;
  signals: any[];
  insights: any[];
  notifications: any[];
  sheetSnapshots: Record<string, any>;
  whatsappGroupsStatus: Record<string, any>;
  portfolioData: any;
  portfolioInsights: any;
  schedulerState: any;
}

export const EQUITY_STATIC_BACKUP: EquityStaticBackupData = ${JSON.stringify(backupPackage, null, 2)};
`;

  fs.writeFileSync(path.join(srcDataDir, 'equityStaticBackup.ts'), tsContent, 'utf8');
  console.log('✅ Generated equityStaticBackup.ts and equity_static_backup.json successfully!');
  console.log(`   Signals: ${consolidatedSignals.length}, Insights: ${(localDb.insights || []).length}, Holdings: ${portfolioData?.holdings?.length || 0}`);
}

run().catch(err => {
  console.error('Error generating static backup:', err);
  process.exit(1);
});
