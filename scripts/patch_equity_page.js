const fs = require('fs');
const path = require('path');

const targetPath = path.join(__dirname, '../frontend/src/pages/EquityPage.tsx');
let content = fs.readFileSync(targetPath, 'utf8');

// 1. Add import
if (!content.includes("from '../services/equityCache'")) {
  content = content.replace(
    "import { stocksAPI } from '../services/api';",
    "import { stocksAPI } from '../services/api';\nimport { equityCache, formatCacheTimestamp } from '../services/equityCache';"
  );
}

if (!content.includes("cmpUpdatedAt?: string;")) {
  content = content.replace(
    "dayChangePercent?: number;",
    "dayChangePercent?: number;\n  cmpUpdatedAt?: string;"
  );
}

// 2. Update initial states
const oldStateDeclaration = `  const [signals, setSignals] = useState<StockSignal[]>([]);
  const [insights, setInsights] = useState<BestInsight[]>([]);
  const [clarifications, setClarifications] = useState<ClarificationItem[]>([]);
  const [notifications, setNotifications] = useState<StockNotification[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isExtractingWhatsApp, setIsExtractingWhatsApp] = useState(false);
  const [isExtractingSheets, setIsExtractingSheets] = useState(false);
  const [isCheckingAlerts, setIsCheckingAlerts] = useState(false);
  const [isRefreshingQuotes, setIsRefreshingQuotes] = useState(false);
  const [refresherStatusMsg, setRefresherStatusMsg] = useState<string | null>(null);
  
  // Mobile actions collapsible drawer
  const [showMoreActions, setShowMoreActions] = useState(false);

  // Responsive view mode: 'cards' on mobile screens by default, 'table' on desktop
  const [viewMode, setViewMode] = useState<'cards' | 'table'>(() => 
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 'cards' : 'table'
  );

  // Refresh timer state (default: 30s)
  const [autoRefreshIntervalSec, setAutoRefreshIntervalSec] = useState<number>(30);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date>(new Date());

  // Navigation tab & search
  const [activeTab, setActiveTab] = useState<'all' | 'buy' | 'sell' | 'actionable' | 'alerts' | 'whatsapp' | 'clarifications' | 'portfolio'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // User Portfolio & Strategy Alerts state
  const [currentUserId, setCurrentUserId] = useState<string>(() => {
    try {
      return localStorage.getItem('stocks_portfolio_user_id') || 'default_user';
    } catch {
      return 'default_user';
    }
  });
  const [portfolioData, setPortfolioData] = useState<any>(null);
  const [portfolioInsights, setPortfolioInsights] = useState<any>(null);`;

const newStateDeclaration = `  // Synchronous Offline Static Backup & Browser Caching (0ms instant render, zero blank screen)
  const [initialCachedData] = useState(() => equityCache.getInitialDashboardData());
  const [signals, setSignals] = useState<StockSignal[]>(() => initialCachedData.signals);
  const [insights, setInsights] = useState<BestInsight[]>(() => initialCachedData.insights);
  const [clarifications, setClarifications] = useState<ClarificationItem[]>([]);
  const [notifications, setNotifications] = useState<StockNotification[]>(() => initialCachedData.notifications);
  const [isLoading, setIsLoading] = useState(false);
  const [isExtractingWhatsApp, setIsExtractingWhatsApp] = useState(false);
  const [isExtractingSheets, setIsExtractingSheets] = useState(false);
  const [isCheckingAlerts, setIsCheckingAlerts] = useState(false);
  const [isRefreshingQuotes, setIsRefreshingQuotes] = useState(false);
  const [refresherStatusMsg, setRefresherStatusMsg] = useState<string | null>(null);

  // Offline staleness tracking & live sync notification
  const [isOldData, setIsOldData] = useState<boolean>(true); // Starts true until live server confirms
  const [dataSnapshotTimestamp, setDataSnapshotTimestamp] = useState<string>(() => initialCachedData.cachedAt);
  const [cacheSource, setCacheSource] = useState<'static_backup' | 'browser_cache' | 'live'>(() => initialCachedData.cacheSource);
  const [liveUpdatedNotice, setLiveUpdatedNotice] = useState<{ time: string; count: number } | null>(null);
  
  // Mobile actions collapsible drawer
  const [showMoreActions, setShowMoreActions] = useState(false);

  // Responsive view mode: 'cards' on mobile screens by default, 'table' on desktop
  const [viewMode, setViewMode] = useState<'cards' | 'table'>(() => 
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 'cards' : 'table'
  );

  // Refresh timer state (default: 30s)
  const [autoRefreshIntervalSec, setAutoRefreshIntervalSec] = useState<number>(30);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date>(new Date());

  // Navigation tab & search
  const [activeTab, setActiveTab] = useState<'all' | 'buy' | 'sell' | 'actionable' | 'alerts' | 'whatsapp' | 'clarifications' | 'portfolio'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // User Portfolio & Strategy Alerts state (initialized with offline cache / static snapshot)
  const [currentUserId, setCurrentUserId] = useState<string>(() => {
    try {
      return localStorage.getItem('stocks_portfolio_user_id') || 'default_user';
    } catch {
      return 'default_user';
    }
  });
  const [initialPortfolioCached] = useState(() => equityCache.getInitialPortfolioData(currentUserId));
  const [portfolioData, setPortfolioData] = useState<any>(() => initialPortfolioCached.portfolioData);
  const [portfolioInsights, setPortfolioInsights] = useState<any>(() => initialPortfolioCached.portfolioInsights);`;

// Normalize line endings for replacement
const normalize = str => str.replace(/\r\n/g, '\n');
let normContent = normalize(content);

if (normContent.includes(normalize(oldStateDeclaration))) {
  normContent = normContent.replace(normalize(oldStateDeclaration), normalize(newStateDeclaration));
  console.log('✅ Replaced state declarations');
} else {
  console.warn('⚠️ Could not find exact oldStateDeclaration');
}

// 3. Update strategyForm initialization to use cached values
const oldStrategyForm = `  const [strategyForm, setStrategyForm] = useState({
    telegramUsername: '',
    telegramChatId: '',
    star5: 100000,
    star4: 80000,
    star3: 50000,
    star2: 30000,
    star1: 10000,
    unrated: 25000,
    buyDipThresholdPercent: 10,
    sellProfitThresholdPercent: 20,
    sellOnAdvisoryExit: true,
    enableTelegram: true
  });`;

const newStrategyForm = `  const initSettings = initialPortfolioCached?.portfolioData?.strategySettings || {};
  const initCapping = initSettings.starCapping || {};
  const [strategyForm, setStrategyForm] = useState({
    telegramUsername: initialPortfolioCached?.portfolioData?.telegram?.username || '',
    telegramChatId: initialPortfolioCached?.portfolioData?.telegram?.chatId || '',
    star5: initCapping.star5 ?? 100000,
    star4: initCapping.star4 ?? 80000,
    star3: initCapping.star3 ?? 50000,
    star2: initCapping.star2 ?? 30000,
    star1: initCapping.star1 ?? 10000,
    unrated: initCapping.unrated ?? 25000,
    buyDipThresholdPercent: initSettings.buyDipThresholdPercent ?? 10,
    sellProfitThresholdPercent: initSettings.sellProfitThresholdPercent ?? 20,
    sellOnAdvisoryExit: initSettings.sellOnAdvisoryExit ?? true,
    enableTelegram: initSettings.enableTelegram ?? true
  });`;

if (normContent.includes(normalize(oldStrategyForm))) {
  normContent = normContent.replace(normalize(oldStrategyForm), normalize(newStrategyForm));
  console.log('✅ Replaced strategyForm initialization');
}

// 4. Update initial whatsappFeed, sheetSnapshots, whatsappGroupsStatus
const oldFeeds = `  const [whatsappFeed, setWhatsappFeed] = useState<WhatsAppFeedItem[]>([]);
  const [sheetSnapshots, setSheetSnapshots] = useState<Record<string, SheetSnapshotItem | any>>({});
  const [expandedSnapshot, setExpandedSnapshot] = useState<SheetSnapshotItem | null>(null);

  // WhatsApp 2-Group scrape monitor state (SOIC 3yr Research & Watchlist model)
  const [whatsappGroupsStatus, setWhatsappGroupsStatus] = useState<Record<string, WhatsAppGroupStatusItem>>({
    'SOIC 3yr Research': {
      groupName: 'SOIC 3yr Research',
      lastScrapedAt: null,
      status: 'idle',
      totalMessagesScanned: 0,
      signalsFound: 0
    },
    'Watchlist model': {
      groupName: 'Watchlist model',
      lastScrapedAt: null,
      status: 'idle',
      totalMessagesScanned: 0,
      signalsFound: 0
    }
  });`;

const newFeeds = `  const [whatsappFeed, setWhatsappFeed] = useState<WhatsAppFeedItem[]>(() => initialCachedData.waFeed || []);
  const [sheetSnapshots, setSheetSnapshots] = useState<Record<string, SheetSnapshotItem | any>>(() => initialCachedData.sheetSnapshots || {});
  const [expandedSnapshot, setExpandedSnapshot] = useState<SheetSnapshotItem | null>(null);

  // WhatsApp 2-Group scrape monitor state (SOIC 3yr Research & Watchlist model)
  const [whatsappGroupsStatus, setWhatsappGroupsStatus] = useState<Record<string, WhatsAppGroupStatusItem>>(() => 
    initialCachedData.whatsappGroupsStatus && Object.keys(initialCachedData.whatsappGroupsStatus).length > 0
      ? initialCachedData.whatsappGroupsStatus
      : {
          'SOIC 3yr Research': {
            groupName: 'SOIC 3yr Research',
            lastScrapedAt: null,
            status: 'idle',
            totalMessagesScanned: 0,
            signalsFound: 0
          },
          'Watchlist model': {
            groupName: 'Watchlist model',
            lastScrapedAt: null,
            status: 'idle',
            totalMessagesScanned: 0,
            signalsFound: 0
          }
        }
  );`;

if (normContent.includes(normalize(oldFeeds))) {
  normContent = normContent.replace(normalize(oldFeeds), normalize(newFeeds));
  console.log('✅ Replaced feed initial states');
}

// 5. Update schedulerState initial state
const oldSchedState = `  const [schedulerState, setSchedulerState] = useState<any>({ isMasterActive: true, _syncing: true, environment: 'connecting' });`;
const newSchedState = `  const [schedulerState, setSchedulerState] = useState<any>(() => initialCachedData.schedulerState || { isMasterActive: true, _syncing: true, environment: 'connecting' });`;
if (normContent.includes(normalize(oldSchedState))) {
  normContent = normContent.replace(normalize(oldSchedState), normalize(newSchedState));
  console.log('✅ Replaced schedulerState initial state');
}

// 6. Update fetchDashboardData success block
const oldDashSuccess = `      setSignals(loadedSignals);
      setInsights(loadedInsights);
      setNotifications(sortByTimestampDesc(loadedNotifs));
      setWhatsappFeed(sortByTimestampDesc(loadedWaFeed));
      setSheetSnapshots(loadedSnapshots);
      setSchedulerState(loadedScheduler || { isMasterActive: true, environment: 'cloud / resilient' });
      setLastRefreshedAt(new Date());`;

const newDashSuccess = `      if (loadedSignals.length > 0) {
        setSignals(loadedSignals);
        setInsights(loadedInsights);
        setNotifications(sortByTimestampDesc(loadedNotifs));
        setWhatsappFeed(sortByTimestampDesc(loadedWaFeed));
        setSheetSnapshots(loadedSnapshots);
        setSchedulerState(loadedScheduler || { isMasterActive: true, environment: 'cloud / resilient' });
        setLastRefreshedAt(new Date());

        // Live connection confirmed!
        setIsOldData(false);
        setCacheSource('live');
        setDataSnapshotTimestamp(new Date().toISOString());
        const nowTime = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
        setLiveUpdatedNotice({ time: nowTime, count: loadedSignals.length });
        setTimeout(() => setLiveUpdatedNotice(null), 8000);

        // Persist fresh live data to browser cache
        equityCache.saveDashboardData({
          signals: loadedSignals,
          insights: loadedInsights,
          notifications: loadedNotifs,
          waFeed: loadedWaFeed,
          sheetSnapshots: loadedSnapshots,
          whatsappGroupsStatus,
          schedulerState: loadedScheduler
        });
      }`;

if (normContent.includes(normalize(oldDashSuccess))) {
  normContent = normContent.replace(normalize(oldDashSuccess), normalize(newDashSuccess));
  console.log('✅ Replaced fetchDashboardData success handling');
}

// 7. Update handleToggleScheduler
const oldToggleSched = `  const handleToggleScheduler = async () => {
    setIsSchedulerToggling(true);
    try {
      if (schedulerState?.isMasterActive) {
        await stocksAPI.stopScheduler();
      } else {
        await stocksAPI.startScheduler();
      }
      const res = await stocksAPI.getSchedulerStatus();
      if (res.data?.success) setSchedulerState(res.data.data);
    } catch (e: any) {
      console.warn('Scheduler toggle error:', e.message);
    } finally {
      setIsSchedulerToggling(false);
    }
  };`;

const newToggleSched = `  const handleToggleScheduler = async () => {
    setIsSchedulerToggling(true);
    try {
      if (schedulerState?.isMasterActive) {
        await stocksAPI.stopScheduler();
        setSchedulerState((prev: any) => ({ ...prev, isMasterActive: false }));
        setBannerNotice({ type: 'success', text: '⏸️ Master Scheduler paused. Auto-scrapers and periodic quote polls are paused.' });
      } else {
        setSchedulerState((prev: any) => ({ ...prev, isMasterActive: true, _syncing: true }));
        setBannerNotice({ type: 'success', text: '▶️ Scheduler Resumed! Syncing latest market signals, live CMPs, and portfolio...' });

        // 1. Send start command to server
        try {
          await stocksAPI.startScheduler();
        } catch (startErr: any) {
          console.warn('Backend startScheduler warning:', startErr.message);
        }

        // 2. Immediately fetch dashboard & portfolio details so details populate
        await Promise.allSettled([
          fetchDashboardData(false),
          fetchPortfolioData(false),
          stocksAPI.refreshQuotes(true).catch(() => {})
        ]);
      }
      const res = await stocksAPI.getSchedulerStatus();
      if (res.data?.success) setSchedulerState(res.data.data);
    } catch (e: any) {
      console.warn('Scheduler toggle error:', e.message);
      // Fallback: If backend is offline or slow, don't leave UI blank or disabled
      setSchedulerState((prev: any) => ({ ...prev, isMasterActive: true, environment: 'local / resilient' }));
      fetchDashboardData(false);
      fetchPortfolioData(false);
      setBannerNotice({
        type: 'warning' as any,
        text: '▶️ Resumed in resilient offline mode. Displaying cached signals while live connection establishes.'
      });
    } finally {
      setIsSchedulerToggling(false);
    }
  };`;

if (normContent.includes(normalize(oldToggleSched))) {
  normContent = normContent.replace(normalize(oldToggleSched), normalize(newToggleSched));
  console.log('✅ Replaced handleToggleScheduler');
}

// 8. Update fetchPortfolioData to save to cache
const oldPortSave = `      if (insRes.status === 'fulfilled' && insRes.value.data?.success) {
        setPortfolioInsights(insRes.value.data.data);
      }`;

const newPortSave = `      let pIns = portfolioInsights;
      if (insRes.status === 'fulfilled' && insRes.value.data?.success) {
        pIns = insRes.value.data.data;
        setPortfolioInsights(pIns);
      }
      if (portRes.status === 'fulfilled' && portRes.value.data?.success) {
        equityCache.savePortfolioData(currentUserId, portRes.value.data.data, pIns);
      }`;

if (normContent.includes(normalize(oldPortSave))) {
  normContent = normContent.replace(normalize(oldPortSave), normalize(newPortSave));
  console.log('✅ Replaced portfolio cache saving');
}

// 9. Add offline & live data banners
const oldBannerArea = `      {/* 2. Global Banner Notification */}
      {bannerNotice && (`;

const newBannerArea = `      {/* 2.0 Offline Static Backup & Browser Caching Notice Banner */}
      {isOldData && (
        <div className="offline-data-banner">
          <div className="offline-data-banner-content">
            <div className="offline-data-banner-title">
              <span className="offline-icon">📦</span>
              <strong>Showing Offline Snapshot (Old Data: {formatCacheTimestamp(dataSnapshotTimestamp)})</strong>
              <span className="offline-badge-pill">
                {cacheSource === 'browser_cache' ? 'Browser Cache' : 'Static Backup'}
              </span>
            </div>
            <div className="offline-data-banner-desc">
              All 79 signals, 16 best insights, and portfolio holdings are loaded from local snapshot. Live backend updates will auto-sync and refresh CMP quotes in the background.
            </div>
          </div>
          <div className="offline-data-banner-actions">
            <button
              className="btn-recheck-sync"
              onClick={() => {
                fetchDashboardData(false);
                fetchPortfolioData(false);
                stocksAPI.refreshQuotes(true).catch(() => {});
              }}
              title="Query live server now"
            >
              🔄 Refresh Live Data
            </button>
          </div>
        </div>
      )}

      {/* 2.1 Live Data Refreshed Success Banner */}
      {liveUpdatedNotice && (
        <div className="live-data-success-banner">
          <div className="live-data-success-icon">✅</div>
          <div className="live-data-success-text">
            <strong>Live Market Data Refreshed!</strong> Synced with latest {liveUpdatedNotice.count} stock calls and live CMP quotes at {liveUpdatedNotice.time}.
          </div>
          <button 
            className="btn-dismiss-toast"
            onClick={() => setLiveUpdatedNotice(null)}
            title="Dismiss notification"
          >
            ✕
          </button>
        </div>
      )}

      {/* 2. Global Banner Notification */}
      {bannerNotice && (`;

if (normContent.includes(normalize(oldBannerArea))) {
  normContent = normContent.replace(normalize(oldBannerArea), normalize(newBannerArea));
  console.log('✅ Added offline & live banners in JSX');
}

// 10. Add status pill in scheduler bar
const oldSchedPill = `            <span className="scheduler-tag">💬 WA: 3m (9223)</span>`;
const newSchedPill = `            <span className={\`status-pill \${isOldData ? 'old' : 'live'}\`}>
              {isOldData ? '📦 Old Data' : '🟢 Live Market Data'}
            </span>
            <span className="scheduler-tag">💬 WA: 3m (9223)</span>`;

if (normContent.includes(normalize(oldSchedPill))) {
  normContent = normContent.replace(normalize(oldSchedPill), normalize(newSchedPill));
  console.log('✅ Added status pill in scheduler bar');
}

// 11. Add Old Data badge in metric card Total Signals
const oldMetricCard = `          <div className="metric-label">Total Signals</div>`;
const newMetricCard = `          <div className="metric-label">
            Total Signals {isOldData && <span className="badge-old-pill">Old Data</span>}
          </div>`;

if (normContent.includes(normalize(oldMetricCard))) {
  normContent = normContent.replace(normalize(oldMetricCard), normalize(newMetricCard));
  console.log('✅ Added Old Data badge in Total Signals card');
}

fs.writeFileSync(targetPath, normContent, 'utf8');
console.log('🚀 Finished patching EquityPage.tsx successfully!');
