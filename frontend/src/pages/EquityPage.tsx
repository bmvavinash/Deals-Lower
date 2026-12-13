import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams, useParams, useNavigate } from 'react-router-dom';
import { stocksAPI } from '../services/api';
import { equityCache, formatCacheTimestamp } from '../services/equityCache';
import './EquityPage.css';

interface SourceBreakdownItem {
  id: string;
  symbol?: string;
  companyName?: string;
  source: string;
  sourceLabel: string;
  sourceType: 'whatsapp' | 'google_sheet' | 'telegram';
  action: string;
  price?: number | null;
  rating?: number | null;
  status: string;
  statusReason?: string | null;
  isExpired: boolean;
  isSourceOfTruth: boolean;
  timestamp?: string;
  sender?: string;
  rawHeader?: string | null;
  rawText?: string;
  sheetUrl?: string | null;
  sheetTab?: string | null;
  sheetRow?: number | null;
}

interface WhatsAppFeedItem {
  id: string;
  source: string;
  sourceType?: string;
  chatTitle?: string;
  topicName?: string | null;
  header?: string | null;
  sender?: string;
  text: string;
  timestamp: string;
  storedAt?: string;
  domIndex?: number;
  matchedSymbols?: string[];
  isTradeSignal?: boolean;
  action?: string | null;
  fromSignalArchive?: boolean;
}

interface SheetSnapshotItem {
  tab: string;
  gid: string;
  url: string;
  capturedAt: string;
  title?: string;
  dataUrl: string;
}

interface WhatsAppGroupStatusItem {
  groupName: string;
  lastScrapedAt: string | null;
  status: 'idle' | 'success' | 'error' | 'running' | string;
  totalMessagesScanned?: number;
  signalsFound?: number;
  lastError?: string | null;
  latestMessage?: string | null;
}

interface StockSignal {
  id: string;
  symbol: string;
  companyName: string;
  exchange: string;
  action: 'BUY' | 'SELL' | 'PARTIAL_EXIT' | 'COMPLETE_EXIT' | 'REINITIATE' | 'WATCH' | 'REMOVED_FROM_WATCHLIST' | string;
  callType: string;
  whatsappGroup?: 'SOIC' | 'Watchlist' | string;
  sourceGroup?: string;
  conviction?: string | null;
  marketScope?: 'INDIA' | 'GLOBAL' | string;
  timeHorizon?: string | null;
  entryPrice?: number;
  entryMax?: number;
  entryMin?: number;
  target1?: number;
  stopLoss?: number;
  currentCMP?: number;
  dayChangePercent?: number;
  cmpUpdatedAt?: string;
  status: string;
  statusReason?: string;
  rating?: number;
  source: string;
  timestamp: string;
  requiresClarification?: boolean;
  clarificationReason?: string;
  isExpired?: boolean;
  isReinitiated?: boolean;
  previousStatus?: string;
  lastStatusChangedAt?: string;
  statusChanged?: boolean;
  hasMultipleSources?: boolean;
  sourcesBreakdown?: SourceBreakdownItem[];
  sourceOfTruth?: string | null;
  isSourceOfTruth?: boolean;
  finalVerdict?: string | null;
  sender?: string;
  rawHeader?: string | null;
  rawText?: string;
  sheetUrl?: string | null;
  sheetTab?: string | null;
  sheetRow?: number | null;
}

interface BestInsight {
  type: 'ACTIONABLE_EXIT' | 'BUY_OPPORTUNITY' | 'CONSENSUS';
  symbol: string;
  companyName: string;
  action?: string;
  targetLevel?: number | null;
  buyUpto?: number | null;
  currentCMP?: number | null;
  dayChangePercent?: number | null;
  gainPercent?: number;
  discountPercent?: number;
  reason: string;
  source?: string;
  rating?: number | null;
  totalCalls?: number;
  distinctSources?: number;
  isExpiredBuy?: boolean;
  expiredReason?: string;
  hasMultipleSources?: boolean;
  sourcesBreakdown?: SourceBreakdownItem[];
  sourceOfTruth?: string | null;
  isSourceOfTruth?: boolean;
  finalVerdict?: string | null;
  signal?: StockSignal;
}

interface ClarificationItem {
  signalId: string;
  symbol: string;
  companyName: string;
  action: string;
  entryPrice?: number;
  reason?: string;
}

interface StockNotification {
  id: string;
  signalId?: string;
  symbol: string;
  companyName: string;
  type: string;
  title: string;
  message: string;
  currentCMP: number;
  action: string;
  level?: number;
  source?: string;
  timestamp: string;
  channelSent?: boolean;
}

interface TelegramConfigState {
  channelId: string;
  channelType: string;
  topics: {
    high_conviction: string;
    buy_trades: string;
    sell_trades: string;
    daily_insights: string;
  };
}

const EquityPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const { stockSymbol: routeStockParam } = useParams<{ stockSymbol?: string }>();
  const navigate = useNavigate();

  // Synchronous Offline Static Backup & Browser Caching (0ms instant render, zero blank screen)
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

  // Multi-website Stock Intelligence & Configurable Research Websites
  const [stockIntelMap, setStockIntelMap] = useState<Record<string, any>>({});
  const [researchWebsites, setResearchWebsites] = useState<any[]>([]);
  const [selectedIntelSymbol, setSelectedIntelSymbol] = useState<string | null>(() => {
    const initSym = (routeStockParam || searchParams.get('stock') || '').toUpperCase().trim();
    return initSym || null;
  });
  const [selectedIntelCompany, setSelectedIntelCompany] = useState<string | null>(null);
  const [swipeOffsetX, setSwipeOffsetX] = useState<number>(0);
  const modalBodyRef = useRef<HTMLDivElement | null>(null);
  const pendingUrlStockRef = useRef<string | null | undefined>(undefined);
  const swipeTouchRef = useRef<{ startX: number; startY: number; ignore: boolean; isHorizontal: boolean } | null>(null);
  const [isScrapingIntelSymbol, setIsScrapingIntelSymbol] = useState<boolean>(false);
  const [isScrapingAllIntel, setIsScrapingAllIntel] = useState<boolean>(false);
  const [showWebsitesModal, setShowWebsitesModal] = useState<boolean>(false);
  const [websiteForm, setWebsiteForm] = useState<{ name: string; urlTemplate: string; category: string; description: string }>({
    name: '',
    urlTemplate: '',
    category: 'Custom Research',
    description: ''
  });

  // Responsive view mode: 'cards' on mobile/tablets by default (<= 1024px), 'table' on desktop
  const [viewMode, setViewMode] = useState<'cards' | 'table'>(() => {
    try {
      if (typeof window !== 'undefined' && window.innerWidth <= 1024) return 'cards';
      const saved = localStorage.getItem('equity_signals_view_mode_desktop') || localStorage.getItem('equity_signals_view_mode');
      return saved === 'cards' || saved === 'table' ? saved : 'table';
    } catch {
      return 'cards';
    }
  });

  const handleSetViewMode = (mode: 'cards' | 'table') => {
    setViewMode(mode);
    try {
      if (typeof window !== 'undefined' && window.innerWidth > 1024) {
        localStorage.setItem('equity_signals_view_mode_desktop', mode);
      }
    } catch {}
  };

  // Refresh timer state (default: 15s high-frequency prioritized)
  const [autoRefreshIntervalSec, setAutoRefreshIntervalSec] = useState<number>(15);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date>(new Date());

  // Navigation tab & search (defaults to 'portfolio' unless explicit ?tab=... is passed)
  const [activeTab, setActiveTab] = useState<'all' | 'buy' | 'sell' | 'actionable' | 'alerts' | 'whatsapp' | 'clarifications' | 'portfolio'>(() => {
    try {
      const tabParam = new URLSearchParams(window.location.search).get('tab');
      const valid = ['all', 'buy', 'sell', 'actionable', 'alerts', 'whatsapp', 'clarifications', 'portfolio'];
      if (tabParam && valid.includes(tabParam)) {
        return tabParam as any;
      }
    } catch {}
    return 'portfolio';
  });
  const [searchQuery, setSearchQuery] = useState('');

  // User Portfolio & Strategy Alerts state (initialized with offline cache / static snapshot)
  const [currentUserId, setCurrentUserId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('stocks_portfolio_user_id');
      if (saved && saved.trim()) return saved.trim();
    } catch {
      return 'default_user';
    }
    return 'default_user';
  });
  const [userSummaryList, setUserSummaryList] = useState<Array<{ userId: string; holdingsCount: number }>>([]);
  const [isSyncingDb, setIsSyncingDb] = useState(false);
  const [availableUsers, setAvailableUsers] = useState<string[]>(() => {
    const initialList = ['default_user', 'gupta_zerodha'];
    try {
      const savedUser = localStorage.getItem('stocks_portfolio_user_id');
      if (savedUser && savedUser.trim()) initialList.push(savedUser.trim());
      const stored = localStorage.getItem('stocks_portfolio_user_list');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          initialList.push(...parsed);
        }
      }
    } catch (_) {}
    return Array.from(new Set(initialList.filter(Boolean)));
  });
  const [initialPortfolioCached] = useState(() => equityCache.getInitialPortfolioData(currentUserId));
  const [portfolioData, setPortfolioData] = useState<any>(() => initialPortfolioCached.portfolioData);
  const [portfolioInsights, setPortfolioInsights] = useState<any>(() => initialPortfolioCached.portfolioInsights);
  const [selectedDematAccount, setSelectedDematAccount] = useState<string>('ALL');
  // Portfolio view mode: always 'cards' on mobile by default (<= 768px), 'table' on desktop
  const [portfolioViewMode, setPortfolioViewMode] = useState<'cards' | 'table'>(() => {
    try {
      if (typeof window !== 'undefined' && window.innerWidth <= 768) return 'cards';
      const saved = localStorage.getItem('stocks_portfolio_view_mode_desktop') || localStorage.getItem('stocks_portfolio_view_mode');
      return saved === 'cards' || saved === 'table' ? saved : 'table';
    } catch {
      return 'cards';
    }
  });

  const handleSetPortfolioViewMode = (mode: 'cards' | 'table') => {
    setPortfolioViewMode(mode);
    try {
      if (typeof window !== 'undefined' && window.innerWidth > 768) {
        localStorage.setItem('stocks_portfolio_view_mode_desktop', mode);
      }
    } catch {}
  };
  const [isPortfolioLoading, setIsPortfolioLoading] = useState<boolean>(false);
  const [isEvaluatingAlerts, setIsEvaluatingAlerts] = useState<boolean>(false);

  // Holding Modal State
  const [showHoldingModal, setShowHoldingModal] = useState<boolean>(false);
  const [editingHoldingId, setEditingHoldingId] = useState<string | null>(null);
  const [holdingForm, setHoldingForm] = useState({
    symbol: '',
    dematAccount: 'Zerodha',
    quantity: '',
    avgBuyPrice: '',
    notes: ''
  });

  // Bulk Import Modal State
  const [showBulkImportModal, setShowBulkImportModal] = useState<boolean>(false);
  const [bulkImportText, setBulkImportText] = useState<string>('');
  const [bulkReplaceExisting, setBulkReplaceExisting] = useState<boolean>(false);

  // Excel & Broker File Upload / Extraction State
  const [isExtractingExcel, setIsExtractingExcel] = useState<boolean>(false);
  const [excelExtractionResult, setExcelExtractionResult] = useState<any | null>(null);
  const [showExcelPreviewModal, setShowExcelPreviewModal] = useState<boolean>(false);
  const [excelTargetDemat, setExcelTargetDemat] = useState<string>('Zerodha');
  const [excelReplaceExisting, setExcelReplaceExisting] = useState<boolean>(false);

  // Fast Multi-Broker Bulk Dump & Importer Workspace State (50-100+ Stocks)
  const [isBulkDumpOpen, setIsBulkDumpOpen] = useState<boolean>(false);
  const [selectedBrokerPreset, setSelectedBrokerPreset] = useState<'zerodha' | 'groww' | 'angel' | 'upstox' | 'excel' | 'auto'>('auto');
  const [bulkDumpAccount, setBulkDumpAccount] = useState<string>('Zerodha');
  const [bulkDumpInputText, setBulkDumpInputText] = useState<string>('');
  const [parsedDumpHoldings, setParsedDumpHoldings] = useState<Array<{ symbol: string; dematAccount: string; quantity: number; avgBuyPrice: number }>>([]);
  const [bulkDumpReplace, setBulkDumpReplace] = useState<boolean>(false);
  const [isImportingDump, setIsImportingDump] = useState<boolean>(false);

  // Strategy Modal State
  const [showStrategyModal, setShowStrategyModal] = useState<boolean>(false);
  const initSettings = initialPortfolioCached?.portfolioData?.strategySettings || {};
  const initCapping = initSettings.starCapping || {};
  const [strategyForm, setStrategyForm] = useState({
    telegramUsername: initialPortfolioCached?.portfolioData?.telegram?.username || '',
    telegramChatId: initialPortfolioCached?.portfolioData?.telegram?.chatId || '',
    whatsappPhone: initialPortfolioCached?.portfolioData?.strategySettings?.whatsappPhone || initialPortfolioCached?.portfolioData?.whatsapp?.phone || '',
    portfolioMode: (initSettings.portfolioMode || 'RIGOROUS') as 'RIGOROUS' | 'LONG_TERM',
    enableTopSaturation: initSettings.enableTopSaturation !== false,
    enableLowerSaturation: Boolean(initSettings.enableLowerSaturation),
    defaultStockSaturation: initSettings.defaultStockSaturation ?? 30000,
    defaultLowerSaturation: initSettings.defaultLowerSaturation ?? 20000,
    rigorousDipPercent: initSettings.rigorousDipPercent ?? 2.5,
    rigorousProfitPercent: initSettings.rigorousProfitPercent ?? 5.0,
    star5: initCapping.star5 ?? 100000,
    star4: initCapping.star4 ?? 80000,
    star3: initCapping.star3 ?? 50000,
    star2: initCapping.star2 ?? 30000,
    star1: initCapping.star1 ?? 10000,
    unrated: initCapping.unrated ?? 25000,
    buyDipThresholdPercent: initSettings.buyDipThresholdPercent ?? 2.5,
    sellProfitThresholdPercent: initSettings.sellProfitThresholdPercent ?? 5.0,
    sellOnAdvisoryExit: initSettings.sellOnAdvisoryExit ?? true,
    notificationScope: (initSettings.notificationScope || 'ALL') as 'ALL' | 'EXCLUDE_MUTED' | 'FAVORITES_AND_HOLDINGS' | 'FAVORITES_ONLY',
    enableTelegram: initSettings.enableTelegram ?? true,
    enableWhatsapp: initSettings.enableWhatsapp ?? true,
    cooldownHours: initSettings.cooldownHours ?? 6,
    maxDailyAlerts: initSettings.maxDailyAlerts ?? 5
  });
  const [editingStockSaturationModal, setEditingStockSaturationModal] = useState<{
    symbol: string;
    totalInvested: number;
    topCap: number;
    lowerCap: number;
    topEnabled: boolean;
    lowerEnabled: boolean;
  } | null>(null);

  // Portfolio Strategy Filter: 'ALL' | 'ACTIONABLE' | 'BUY_DIP' | 'PROFIT_MET'
  const [portfolioStrategyFilter, setPortfolioStrategyFilter] = useState<'ALL' | 'ACTIONABLE' | 'BUY_DIP' | 'PROFIT_MET'>('ALL');
  const [portfolioFavoritesOnly, setPortfolioFavoritesOnly] = useState<boolean>(false);

  const getStockCapMetrics = (symbol: string, totalInvestedInStock: number, pos: any) => {
    const symKey = (symbol || '').toUpperCase().trim();
    const settings = portfolioData?.strategySettings || {};
    const stockMode = settings.stockSaturationModes?.[symKey] || {};
    const topSatEnabled = typeof stockMode.topEnabled === 'boolean'
      ? stockMode.topEnabled
      : (strategyForm.enableTopSaturation !== false);
    const lowerSatEnabled = typeof stockMode.lowerEnabled === 'boolean'
      ? stockMode.lowerEnabled
      : Boolean(strategyForm.enableLowerSaturation);

    const customTopSat = Number(settings.stockSaturationOverrides?.[symKey] || 0);
    const fallbackTopCap = (pos?.effectiveSaturation && pos.effectiveSaturation > 0)
      ? pos.effectiveSaturation
      : ((pos?.maxCap && pos.maxCap > 0) ? pos.maxCap : (Number(strategyForm.defaultStockSaturation) || 25000));
    const effectiveCap = topSatEnabled ? (customTopSat > 0 ? customTopSat : fallbackTopCap) : 0;
    const isCapReached = topSatEnabled && effectiveCap > 0 ? (totalInvestedInStock >= effectiveCap) : false;
    const capFillPercent = (topSatEnabled && effectiveCap > 0)
      ? (pos?.saturationPercent !== undefined && !pos?.isTopSaturationDisabled ? pos.saturationPercent : Math.min(100, Math.round((totalInvestedInStock / effectiveCap) * 100)))
      : 0;
    const capRoom = (topSatEnabled && effectiveCap > 0)
      ? (pos?.saturationRemaining !== undefined && pos?.saturationRemaining !== null ? pos.saturationRemaining : Math.max(0, effectiveCap - totalInvestedInStock))
      : null;

    const customLowerSat = Number(settings.stockLowerSaturationOverrides?.[symKey] || 0);
    const effectiveLowerCap = lowerSatEnabled
      ? (customLowerSat > 0 ? customLowerSat : Number(strategyForm.defaultLowerSaturation ?? 20000))
      : 0;
    const isCoreFloorProtected = lowerSatEnabled && effectiveLowerCap > 0 && totalInvestedInStock <= effectiveLowerCap;

    return {
      topSatEnabled,
      lowerSatEnabled,
      effectiveCap,
      rawTopCap: customTopSat > 0 ? customTopSat : fallbackTopCap,
      effectiveLowerCap,
      rawLowerCap: customLowerSat > 0 ? customLowerSat : Number(strategyForm.defaultLowerSaturation ?? 20000),
      isCapReached,
      capFillPercent,
      capRoom,
      isCoreFloorProtected
    };
  };

  const isHoldingActionable = (h: any) => {
    const pos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === h.symbol) || null;
    const cmp = pos?.cmp || 0;
    const pnlPercent = h.avgBuyPrice > 0 && cmp > 0 ? (((cmp - h.avgBuyPrice) / h.avgBuyPrice) * 100) : 0;
    const totalInvestedInStock = pos?.totalInvested || h.investedAmount;
    const { isCapReached, isCoreFloorProtected } = getStockCapMetrics(h.symbol, totalInvestedInStock, pos);
    const isRigorous = strategyForm.portfolioMode === 'RIGOROUS';
    const buyDipThreshold = isRigorous ? Number(strategyForm.rigorousDipPercent || 2.5) : Number(strategyForm.buyDipThresholdPercent || 10);
    const sellProfitThreshold = isRigorous ? Number(strategyForm.rigorousProfitPercent || 5.0) : Number(strategyForm.sellProfitThresholdPercent || 20);
    
    const isDip = (pos?.strategyStatus === 'BUY_DIP' || pnlPercent <= -buyDipThreshold) && !isCapReached && cmp > 0;
    const isProfitMet = !isCoreFloorProtected && (pos?.strategyStatus === 'PROFIT_TARGET_MET' || pos?.strategyStatus === 'SELL_PROFIT' || pnlPercent >= sellProfitThreshold) && cmp > 0;
    const isAdvisoryExit = pos?.strategyStatus === 'ADVISORY_EXIT' || pos?.advisoryStatus === 'TRIGGERED' || /SELL|EXIT|REMOVED/.test(String(pos?.advisoryAction || '').toUpperCase());

    return { isDip, isProfitMet, isAdvisoryExit, isCoreFloorProtected, isActionable: isDip || isProfitMet || isAdvisoryExit };
  };

  const { buyDipsCount, profitTargetsCount, actionableTriggersCount } = useMemo(() => {
    let dips = 0;
    let profits = 0;
    (portfolioData?.holdings || []).forEach((h: any) => {
      const match = isHoldingActionable(h);
      if (match.isDip) dips++;
      if (match.isProfitMet || match.isAdvisoryExit) profits++;
    });
    return { buyDipsCount: dips, profitTargetsCount: profits, actionableTriggersCount: dips + profits };
  }, [portfolioData?.holdings, portfolioInsights, strategyForm]);

  const activeDematAccounts = useMemo(() => {
    const accounts = new Set<string>();
    (portfolioData?.holdings || []).forEach((h: any) => {
      if (h.dematAccount && h.dematAccount.trim()) {
        accounts.add(h.dematAccount.trim());
      }
    });
    return Array.from(accounts);
  }, [portfolioData?.holdings]);

  // WhatsApp descending chronological feed & Google Sheet captured visual snapshots
  const [whatsappFeed, setWhatsappFeed] = useState<WhatsAppFeedItem[]>(() => initialCachedData.waFeed || []);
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
  );
  const [showWhatsAppStatusModal, setShowWhatsAppStatusModal] = useState<boolean>(false);
  const [whatsappGroupFilter, setWhatsappGroupFilter] = useState<string>('all');
  const [whatsappTypeFilter, setWhatsappTypeFilter] = useState<'all' | 'signals' | 'buy' | 'exit' | 'watchlist' | 'chat'>('all');
  const [whatsappSenderFilter, setWhatsappSenderFilter] = useState<string>('all');
  const [whatsappSymbolFilter, setWhatsappSymbolFilter] = useState<string>('all');
  const [whatsappTimeFilter, setWhatsappTimeFilter] = useState<'all' | '24h' | '7d' | '30d'>('all');
  const [telegramIngestionInfo, setTelegramIngestionInfo] = useState<any>(null);
  const [showManualForwardBox, setShowManualForwardBox] = useState<boolean>(false);
  const [manualForwardText, setManualForwardText] = useState<string>('');
  const [manualForwardGroup, setManualForwardGroup] = useState<string>('SOIC 3yr Research (Telegram Fwd)');
  const [isSubmittingForward, setIsSubmittingForward] = useState<boolean>(false);
  const [deletingWaId, setDeletingWaId] = useState<string | null>(null);
  const [showDuplicatesReview, setShowDuplicatesReview] = useState<boolean>(false);
  const [dupReport, setDupReport] = useState<any>(null);
  const [isLoadingDups, setIsLoadingDups] = useState<boolean>(false);
  const [selectedDupIds, setSelectedDupIds] = useState<Record<string, boolean>>({});
  const [isDeletingBulkDups, setIsDeletingBulkDups] = useState<boolean>(false);
  const [showImportMenu, setShowImportMenu] = useState<boolean>(false);
  const excelFileInputRef = useRef<HTMLInputElement | null>(null);

  // Sub-filters & sorting state
  const [sortBy, setSortBy] = useState<string>('rating_desc');
  const [portfolioSortBy, setPortfolioSortBy] = useState<string>('favorites_first');
  const [openSortMenu, setOpenSortMenu] = useState<'signals' | 'portfolio' | null>(null);
  const [expandedSortCategories, setExpandedSortCategories] = useState<string[]>(['most_used']);
  const [ratingFilter, setRatingFilter] = useState<'all' | '4plus' | '3plus' | 'sub3'>('all');
  const [horizonFilter, setHorizonFilter] = useState<'all' | 'positional' | 'swing' | 'long_term'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'whatsapp' | 'wa_soic' | 'wa_watchlist' | 'google_sheets' | 'sheet_watchlist' | 'sheet_stocklist' | 'telegram' | 'multi_source'>('all');
  const [cmpStatusFilter, setCmpStatusFilter] = useState<'all' | 'buy_range' | 'target_met' | 'near_target' | 'near_buy' | 'near' | 'expired'>('all');
  const [safeZoneFilter, setSafeZoneFilter] = useState<'all' | '1h' | '3h' | '5h' | '24h' | '7d' | 'near_target' | 'safe_all'>('all');

  // Responsive Multi-Select Fundamental, DVM & Holding Filters (shared across Signals & Portfolio)
  const [showMultiFilterDrawer, setShowMultiFilterDrawer] = useState<boolean>(false);
  const [multiGrowthFilter, setMultiGrowthFilter] = useState<('high' | 'mid' | 'low')[]>([]);
  const [multiDurabilityFilter, setMultiDurabilityFilter] = useState<('high' | 'mid' | 'low')[]>([]);
  const [multiValuationFilter, setMultiValuationFilter] = useState<('high' | 'mid' | 'low')[]>([]);
  const [multiMomentumFilter, setMultiMomentumFilter] = useState<('high' | 'mid' | 'low')[]>([]);
  const [multiSpecialFilter, setMultiSpecialFilter] = useState<string[]>([]);
  const [multiStarFilter, setMultiStarFilter] = useState<number[]>([]);

  // User Favorites / Watchlist & Excluded (De-Starred / Muted) State
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [showWatchlistManager, setShowWatchlistManager] = useState<boolean>(false);
  const [watchlistSearchQuery, setWatchlistSearchQuery] = useState<string>('');
  const [customWatchlistSymbol, setCustomWatchlistSymbol] = useState<string>('');
  const [userFavorites, setUserFavorites] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(`stocks_user_favorites_${currentUserId}`);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.map((s: string) => s.toUpperCase());
      }
    } catch {}
    return [];
  });
  const [userExcludedStocks, setUserExcludedStocks] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(`stocks_user_excluded_${currentUserId}`);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.map((s: string) => s.toUpperCase());
      }
    } catch {}
    return [];
  });

  const handleToggleFavorite = async (symbol: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    const cleanSym = symbol.toUpperCase().trim();
    if (!cleanSym) return;

    let willAdd = false;
    setUserFavorites(prev => {
      const exists = prev.includes(cleanSym);
      willAdd = !exists;
      const updated = exists ? prev.filter(s => s !== cleanSym) : [...prev, cleanSym];
      try {
        localStorage.setItem(`stocks_user_favorites_${currentUserId}`, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    if (willAdd) {
      setUserExcludedStocks(prev => {
        const updated = prev.filter(s => s !== cleanSym);
        try {
          localStorage.setItem(`stocks_user_excluded_${currentUserId}`, JSON.stringify(updated));
        } catch {}
        return updated;
      });
    }

    try {
      const res = await stocksAPI.toggleFavorite(cleanSym, currentUserId);
      if (res.data?.data) {
        if (Array.isArray(res.data.data.favorites)) {
          setUserFavorites(res.data.data.favorites);
        }
        if (Array.isArray(res.data.data.excludedStocks)) {
          setUserExcludedStocks(res.data.data.excludedStocks);
        }
      }
    } catch (err) {
      console.warn('Backend favorite sync notice:', err);
    }
  };

  const handleToggleExcludedStock = async (symbol: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    const cleanSym = symbol.toUpperCase().trim();
    if (!cleanSym) return;

    let willExclude = false;
    setUserExcludedStocks(prev => {
      const exists = prev.includes(cleanSym);
      willExclude = !exists;
      const updated = exists ? prev.filter(s => s !== cleanSym) : [...prev, cleanSym];
      try {
        localStorage.setItem(`stocks_user_excluded_${currentUserId}`, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    if (willExclude) {
      setUserFavorites(prev => {
        const updated = prev.filter(s => s !== cleanSym);
        try {
          localStorage.setItem(`stocks_user_favorites_${currentUserId}`, JSON.stringify(updated));
        } catch {}
        return updated;
      });
    }

    try {
      const res = await stocksAPI.toggleExcludedStock(cleanSym, currentUserId);
      if (res.data?.data) {
        if (Array.isArray(res.data.data.excludedStocks)) {
          setUserExcludedStocks(res.data.data.excludedStocks);
        }
        if (Array.isArray(res.data.data.favorites)) {
          setUserFavorites(res.data.data.favorites);
        }
      }
    } catch (err) {
      console.warn('Backend excluded stock sync notice:', err);
    }
  };

  useEffect(() => {
    let isMounted = true;
    try {
      const saved = localStorage.getItem(`stocks_user_favorites_${currentUserId}`);
      setUserFavorites(saved ? JSON.parse(saved).map((s: string) => String(s).toUpperCase()) : []);
    } catch {
      setUserFavorites([]);
    }
    try {
      const savedExc = localStorage.getItem(`stocks_user_excluded_${currentUserId}`);
      setUserExcludedStocks(savedExc ? JSON.parse(savedExc).map((s: string) => String(s).toUpperCase()) : []);
    } catch {
      setUserExcludedStocks([]);
    }
    stocksAPI.getFavorites(currentUserId).then(res => {
      if (isMounted && res.data?.data && Array.isArray(res.data.data)) {
        const favs = res.data.data.map((s: string) => String(s).toUpperCase());
        setUserFavorites(favs);
        try {
          localStorage.setItem(`stocks_user_favorites_${currentUserId}`, JSON.stringify(favs));
        } catch {}
      }
    }).catch(err => {
      console.warn('Could not load favorites from backend:', err);
    });
    stocksAPI.getExcludedStocks(currentUserId).then(res => {
      if (isMounted && res.data?.data && Array.isArray(res.data.data)) {
        const exc = res.data.data.map((s: string) => String(s).toUpperCase());
        setUserExcludedStocks(exc);
        try {
          localStorage.setItem(`stocks_user_excluded_${currentUserId}`, JSON.stringify(exc));
        } catch {}
      }
    }).catch(err => {
      console.warn('Could not load excluded stocks from backend:', err);
    });
    return () => { isMounted = false; };
  }, [currentUserId]);

  // Mobile zero-scroll card compactness & info tooltip state
  const [expandedCardIds, setExpandedCardIds] = useState<Record<string, boolean>>({});
  const [activeTooltipId, setActiveTooltipId] = useState<string | null>(null);

  const toggleCardExpanded = (id: string) => {
    setExpandedCardIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleCardTooltip = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setActiveTooltipId(prev => (prev === id ? null : id));
  };

  const getSafeZoneCrossBadge = (sig: any) => {
    const isBuy = sig.action === 'BUY';
    const isExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(sig.action) || sig.isExitCall;
    const isSafe = (!sig.isExpired && (
      (isBuy && (sig.status === 'IN_BUY_RANGE' || (sig.entryMax && sig.currentCMP && sig.currentCMP <= sig.entryMax))) ||
      (isExit && (sig.status === 'TRIGGERED' || (sig.entryPrice && sig.currentCMP && sig.currentCMP >= sig.entryPrice)))
    ));
    if (!isSafe) return null;

    const crossTs = sig.lastCrossedAt || sig.lastStatusChangedAt || sig.cmpUpdatedAt || sig.updatedAt || sig.timestamp;
    
    // Human-friendly time formatting: minutes, hours, days, or weeks (avoids 177+ hours)
    let timeLabel = '';
    let diffMin = 0;
    if (crossTs) {
      diffMin = Math.max(0, Math.round((Date.now() - new Date(crossTs).getTime()) / (1000 * 60)));
      if (diffMin <= 1) {
        timeLabel = '< 1m ago';
      } else if (diffMin < 60) {
        timeLabel = `${diffMin}m ago`;
      } else if (diffMin < 24 * 60) {
        const hrs = (diffMin / 60).toFixed(1).replace('.0', '');
        timeLabel = `${hrs}h ago`;
      } else if (diffMin < 14 * 24 * 60) {
        const days = Math.round(diffMin / (24 * 60));
        timeLabel = `${days}d ago`;
      } else {
        const weeks = Math.round(diffMin / (7 * 24 * 60));
        timeLabel = `${weeks}w ago`;
      }
    }

    // Reference dip / exit price calculation (showing the exact dipped difference value for direct comparison)
    let dipPriceLabel = '';
    let dipDetail = '';

    const formatDiff = (num: number) => {
      const abs = Math.abs(num);
      return (abs % 1 === 0 ? abs.toString() : abs.toFixed(2)).replace(/\.00$/, '');
    };

    if (isBuy) {
      const buyCeiling = Number(sig.entryMax || sig.entryPrice);
      const cmp = Number(sig.currentCMP);
      if (buyCeiling && cmp) {
        const discountAmount = Number((buyCeiling - cmp).toFixed(2));
        const discountPercent = Number((((buyCeiling - cmp) / buyCeiling) * 100).toFixed(1));
        if (discountAmount > 0) {
          dipPriceLabel = `-₹${formatDiff(discountAmount)} (-${discountPercent}%)`;
          dipDetail = `Dipped by -₹${formatDiff(discountAmount)} (-${discountPercent}%) below ₹${buyCeiling} ceiling (Live CMP: ₹${cmp})`;
        } else {
          dipPriceLabel = `₹0.00 (at ceiling)`;
          dipDetail = `At recommended buy ceiling ₹${buyCeiling} (Live CMP: ₹${cmp})`;
        }
      }
    } else if (isExit) {
      const exitLevel = Number(sig.entryPrice || sig.entryMin || sig.target1);
      const cmp = Number(sig.currentCMP);
      if (exitLevel && cmp) {
        const gainAmount = Number((cmp - exitLevel).toFixed(2));
        const gainPercent = Number((((cmp - exitLevel) / exitLevel) * 100).toFixed(1));
        dipPriceLabel = `+₹${formatDiff(gainAmount)} (+${gainPercent}%)`;
        dipDetail = `Exceeded by +₹${formatDiff(gainAmount)} (+${gainPercent}%) above ₹${exitLevel} exit level (Live CMP: ₹${cmp})`;
      }
    }

    const shortTime = timeLabel ? ` • ${timeLabel}` : '';
    const label = isBuy
      ? (dipPriceLabel ? `⚡ Safe Buy Dip: ${dipPriceLabel}${shortTime}` : `⚡ Safe Buy Dip${shortTime ? ` (${timeLabel})` : ''}`)
      : (dipPriceLabel ? `🎯 Exit Reached: ${dipPriceLabel}${shortTime}` : `🎯 Exit Reached${shortTime ? ` (${timeLabel})` : ''}`);

    return {
      label,
      shortLabel: timeLabel,
      dipPriceLabel,
      dipDetail,
      isBuy,
      diffMin
    };
  };

  // Comparative Multi-Source Modal state (WhatsApp Source of Truth vs Google Sheet)
  const [selectedStockForSources, setSelectedStockForSources] = useState<StockSignal | BestInsight | null>(null);

  // Telegram Config Modal state
  const [showTelegramModal, setShowTelegramModal] = useState(false);
  const [telegramConfig, setTelegramConfig] = useState<TelegramConfigState>({
    channelId: '',
    channelType: 'group_with_topics',
    topics: {
      high_conviction: '',
      buy_trades: '',
      sell_trades: '',
      daily_insights: ''
    }
  });
  const [isSavingTelegram, setIsSavingTelegram] = useState(false);
  const [testingTopic, setTestingTopic] = useState<string | null>(null);
  const [telegramNotice, setTelegramNotice] = useState<string | null>(null);

  // Sandbox state
  const [showSandbox, setShowSandbox] = useState(false);
  const [sandboxText, setSandboxText] = useState('');
  const [isParsingSandbox, setIsParsingSandbox] = useState(false);
  const [sandboxFeedback, setSandboxFeedback] = useState<string | null>(null);

  // Manual doubt resolution modal/state
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolvedTickerInput, setResolvedTickerInput] = useState('');

  // Global banner notification message
  const [bannerNotice, setBannerNotice] = useState<{ type: 'success' | 'error' | 'info' | 'warning'; text: string } | null>(null);

  // Master Scheduler & Telegram Ingestion State (default active while syncing to avoid false PAUSED flash)
  const [schedulerState, setSchedulerState] = useState<any>(() => initialCachedData.schedulerState || { isMasterActive: true, _syncing: true, environment: 'connecting' });
  const [isSchedulerToggling, setIsSchedulerToggling] = useState(false);

  const formatRelativeSyncTime = (iso?: string | null): string => {
    if (!iso) return '-';
    const ts = new Date(iso).getTime();
    if (!ts || Number.isNaN(ts)) return '-';
    const diffMs = Math.max(0, Date.now() - ts);
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs === 1 ? '1hr' : `${hrs}hrs`} ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days === 1 ? '1 day' : `${days} days`} ago`;
    return new Date(ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  };

  const getScoreColorTone = (score: number | null | undefined, highCut = 60, midCut = 40) => {
    if (score === null || score === undefined || Number.isNaN(Number(score))) {
      return { tier: 'na' as const, color: '#64748b', bg: '#f1f5f9', border: '#cbd5e1' };
    }
    const val = Number(score);
    if (val >= highCut) {
      return { tier: 'high' as const, color: '#15803d', bg: '#dcfce7', border: '#86efac' };
    }
    if (val >= midCut) {
      return { tier: 'mid' as const, color: '#c2410c', bg: '#ffedd5', border: '#fdba74' };
    }
    return { tier: 'low' as const, color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' };
  };

  const parseMarketCapCr = (mcapStr?: string | null): number | null => {
    if (!mcapStr) return null;
    const cleaned = String(mcapStr).replace(/[^\d.]/g, '');
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num : null;
  };

  const getStockMetricsSummary = (symbol?: string) => {
    const cleanSym = String(symbol || '').toUpperCase().trim();
    const intel = stockIntelMap[cleanSym] || null;
    const f = intel?.fundamentals || {};
    const dvm = intel?.dvmScores || {};
    const qp = intel?.quarterlyProgress || {};
    const prog = intel?.progressSummary || {};
    const mf = intel?.mutualFundActivity || {};
    const pd = intel?.promotersDetail || {};
    const sh = intel?.shareholding || {};

    const durability = dvm?.durability !== null && dvm?.durability !== undefined ? Number(dvm.durability) : null;
    const valuation = dvm?.valuation !== null && dvm?.valuation !== undefined ? Number(dvm.valuation) : null;
    const momentum = dvm?.momentum !== null && dvm?.momentum !== undefined ? Number(dvm.momentum) : null;

    const trajectory = String(prog?.trajectory || '').toUpperCase();
    const salesYoy = prog?.salesYoYPercent ?? qp?.salesYoYPercent ?? null;
    const profitYoy = prog?.profitYoYPercent ?? qp?.profitYoYPercent ?? null;
    const roceVal = f?.roce !== null && f?.roce !== undefined ? Number(f.roce) : null;

    let growthScore: number | null = null;
    if (intel) {
      let score = trajectory === 'STRONG_GROWTH' ? 80 : trajectory === 'MODERATING' ? 28 : 54;
      if (salesYoy !== null && salesYoy !== undefined) {
        if (salesYoy >= 25) score += 10;
        else if (salesYoy >= 12) score += 5;
        else if (salesYoy < 0) score -= 10;
      }
      if (profitYoy !== null && profitYoy !== undefined) {
        if (profitYoy >= 30) score += 10;
        else if (profitYoy >= 15) score += 5;
        else if (profitYoy < -10) score -= 14;
      }
      if (roceVal !== null) {
        if (roceVal >= 20) score += 4;
        else if (roceVal < 8) score -= 6;
      }
      if (trajectory === 'STRONG_GROWTH') score = Math.max(68, score);
      growthScore = Math.max(0, Math.min(100, Math.round(score)));
    }

    const growthTier: 'high' | 'mid' | 'low' | 'na' =
      growthScore === null ? 'na' : growthScore >= 65 ? 'high' : growthScore >= 40 ? 'mid' : 'low';
    const growthShortLabel =
      growthTier === 'high' ? 'Str Grw' : growthTier === 'mid' ? 'Grw' : growthTier === 'low' ? 'Slow Grw' : 'Grw';
    const growthFullLabel =
      growthTier === 'high' ? 'Strong Growth' : growthTier === 'mid' ? 'Steady Growth' : growthTier === 'low' ? 'Moderating Growth' : 'Growth N/A';

    const lastSyncedIso = intel?.lastScrapedAt || intel?.updatedAt || null;

    return {
      intel,
      trajectory,
      growthScore,
      growthTier,
      growthShortLabel,
      growthFullLabel,
      salesYoy,
      profitYoy,
      durability,
      valuation,
      momentum,
      mfSchemesCount: Number(mf?.schemesCount || 0),
      mfBuyingCount: Number(mf?.buyingSchemesCount || 0),
      mfSellingCount: Number(mf?.sellingSchemesCount || 0),
      mfNetChange: Number(mf?.netSharesChange || 0),
      mfFlowVerdict: String(mf?.flowVerdict || ''),
      roce: roceVal,
      pe: f?.stockPE !== null && f?.stockPE !== undefined ? Number(f.stockPE) : null,
      promoterPct: (pd?.holdingPercent ?? sh?.promoters) !== null && (pd?.holdingPercent ?? sh?.promoters) !== undefined
        ? Number(pd?.holdingPercent ?? sh?.promoters)
        : null,
      marketCapCr: parseMarketCapCr(f?.marketCap),
      lastSyncedIso,
      lastSyncedText: formatRelativeSyncTime(lastSyncedIso),
    };
  };

  const toggleMultiFilterValue = (setter: React.Dispatch<React.SetStateAction<any[]>>, value: any) => {
    setter(prev => (prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value]));
  };

  const activeMultiFilterCount =
    multiGrowthFilter.length +
    multiDurabilityFilter.length +
    multiValuationFilter.length +
    multiMomentumFilter.length +
    multiSpecialFilter.length +
    multiStarFilter.length;

  const clearAllMultiFilters = () => {
    setMultiGrowthFilter([]);
    setMultiDurabilityFilter([]);
    setMultiValuationFilter([]);
    setMultiMomentumFilter([]);
    setMultiSpecialFilter([]);
    setMultiStarFilter([]);
  };

  const matchesMultiStockFilters = (
    symbol?: string,
    signalObj?: StockSignal | null,
    holdingPos?: any
  ): boolean => {
    const cleanSym = String(symbol || '').toUpperCase().trim();
    const m = getStockMetricsSummary(cleanSym);

    if (multiGrowthFilter.length > 0) {
      if (m.growthTier === 'na' || !multiGrowthFilter.includes(m.growthTier)) return false;
    }
    if (multiDurabilityFilter.length > 0) {
      const t = getScoreColorTone(m.durability).tier;
      if (t === 'na' || !multiDurabilityFilter.includes(t)) return false;
    }
    if (multiValuationFilter.length > 0) {
      const t = getScoreColorTone(m.valuation).tier;
      if (t === 'na' || !multiValuationFilter.includes(t)) return false;
    }
    if (multiMomentumFilter.length > 0) {
      const t = getScoreColorTone(m.momentum).tier;
      if (t === 'na' || !multiMomentumFilter.includes(t)) return false;
    }

    if (multiStarFilter.length > 0) {
      const star = Number(signalObj?.rating ?? holdingPos?.starRating ?? 0);
      if (!multiStarFilter.includes(star)) return false;
    }

    if (multiSpecialFilter.length > 0) {
      for (const spec of multiSpecialFilter) {
        if (spec === 'favorites' && !userFavorites.includes(cleanSym)) return false;
        if (spec === 'exclude_muted' && userExcludedStocks.includes(cleanSym)) return false;
        if (spec === 'portfolio_held') {
          const isHeld = (portfolioData?.holdings || []).some((h: any) => (h.symbol || '').toUpperCase() === cleanSym);
          if (!isHeld) return false;
        }
        if (spec === 'mf_buying') {
          const isBuying = m.mfFlowVerdict === 'NET_BUYING' || (m.mfBuyingCount > 0 && m.mfBuyingCount >= m.mfSellingCount);
          if (!isBuying) return false;
        }
        if (spec === 'long_hold') {
          const isStrongComp = (m.growthTier === 'high' || m.growthTier === 'mid') && (m.durability !== null && m.durability >= 55);
          if (!isStrongComp) return false;
        }
        if (spec === 'in_buy_range') {
          const sigMatch = signalObj || signals.find(s => (s.symbol || '').toUpperCase() === cleanSym);
          const inBuy = sigMatch && !sigMatch.isExpired && sigMatch.action === 'BUY' &&
            (sigMatch.status === 'IN_BUY_RANGE' || Boolean(sigMatch.entryMax && sigMatch.currentCMP && sigMatch.currentCMP <= sigMatch.entryMax));
          const dipHeld = holdingPos && holdingPos.strategyStatus === 'BUY_DIP';
          if (!inBuy && !dipHeld) return false;
        }
        if (spec === 'in_sell_range') {
          const sigMatch = signalObj || signals.find(s => (s.symbol || '').toUpperCase() === cleanSym);
          const inSell = sigMatch && (
            sigMatch.status === 'TRIGGERED' || sigMatch.status === 'TGT1_HIT' || sigMatch.status === 'TGT2_HIT' ||
            (['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(sigMatch.action) && (!sigMatch.entryPrice || (sigMatch.currentCMP && sigMatch.currentCMP >= sigMatch.entryPrice)))
          );
          const profitHeld = holdingPos && (holdingPos.strategyStatus === 'PROFIT_TARGET_MET' || holdingPos.strategyStatus === 'ADVISORY_EXIT');
          if (!inSell && !profitHeld) return false;
        }
      }
    }
    return true;
  };

  const renderCardIntelStrip = (symbol?: string, compactMode = false) => {
    const m = getStockMetricsSummary(symbol);
    const hasAnyMetric = m.growthScore !== null || m.durability !== null || m.valuation !== null || m.momentum !== null || m.lastSyncedIso;
    if (!hasAnyMetric) return null;

    const grwTone = getScoreColorTone(m.growthScore, 65, 40);
    const durTone = getScoreColorTone(m.durability);
    const valTone = getScoreColorTone(m.valuation);
    const momTone = getScoreColorTone(m.momentum);

    const pills: Array<{ key: string; label: string; valueText: string; tone: ReturnType<typeof getScoreColorTone>; title: string }> = [];
    if (m.growthScore !== null) {
      pills.push({
        key: 'grw',
        label: m.growthShortLabel,
        valueText: `${m.growthScore}`,
        tone: grwTone,
        title: `${m.growthFullLabel} (${m.growthScore}/100)${m.salesYoy !== null ? ` • Sales ${m.salesYoy >= 0 ? '+' : ''}${m.salesYoy}% YoY` : ''}${m.profitYoy !== null ? ` • PAT ${m.profitYoy >= 0 ? '+' : ''}${m.profitYoy}% YoY` : ''}`
      });
    }
    if (m.durability !== null) {
      pills.push({ key: 'dur', label: 'Dur', valueText: `${m.durability}`, tone: durTone, title: `Durability: ${m.durability}/100` });
    }
    if (m.valuation !== null) {
      pills.push({ key: 'val', label: 'Val', valueText: `${m.valuation}`, tone: valTone, title: `Valuation: ${m.valuation}/100` });
    }
    if (m.momentum !== null) {
      pills.push({ key: 'mom', label: 'Mom', valueText: `${m.momentum}`, tone: momTone, title: `Momentum: ${m.momentum}/100` });
    }

    return (
      <div className={`card-dvm-sync-strip ${compactMode ? 'is-table-strip' : ''}`}>
        <div className="card-dvm-pills-row">
          {pills.map(p => (
            <span
              key={p.key}
              className="card-dvm-pill"
              style={{ color: p.tone.color, background: p.tone.bg, borderColor: p.tone.border }}
              title={p.title}
            >
              <span className="dvm-pill-lbl">{p.label}</span>
              <strong className="dvm-pill-val">{p.valueText}</strong>
            </span>
          ))}
          {m.mfSchemesCount > 0 && (
            <span
              className="card-dvm-pill card-mf-mini-pill"
              style={{
                color: m.mfFlowVerdict === 'NET_BUYING' ? '#15803d' : m.mfFlowVerdict === 'NET_SELLING' ? '#b91c1c' : '#334155',
                background: m.mfFlowVerdict === 'NET_BUYING' ? '#ecfdf5' : m.mfFlowVerdict === 'NET_SELLING' ? '#fef2f2' : '#f8fafc',
                borderColor: m.mfFlowVerdict === 'NET_BUYING' ? '#a7f3d0' : m.mfFlowVerdict === 'NET_SELLING' ? '#fecaca' : '#cbd5e1',
              }}
              title={`Mutual Funds: ${m.mfSchemesCount} schemes (${m.mfBuyingCount} buying, ${m.mfSellingCount} selling)`}
            >
              <span className="dvm-pill-lbl">MF</span>
              <strong className="dvm-pill-val">{m.mfBuyingCount > 0 ? `+${m.mfBuyingCount}` : m.mfSchemesCount}</strong>
            </span>
          )}
        </div>
        {m.lastSyncedIso && (
          <span
            className="card-sync-age-badge"
            title={`Last synced: ${new Date(m.lastSyncedIso).toLocaleString('en-IN')}`}
          >
            🕒 {m.lastSyncedText}
          </span>
        )}
      </div>
    );
  };

  const compareCommonIntelSort = (sortKey: string, symA?: string, symB?: string): number | null => {
    const mA = getStockMetricsSummary(symA);
    const mB = getStockMetricsSummary(symB);
    if (sortKey === 'mf_investing_desc') {
      const scoreA = (mA.mfFlowVerdict === 'NET_BUYING' ? 10000 : mA.mfFlowVerdict === 'NET_SELLING' ? -10000 : 0) + (mA.mfBuyingCount - mA.mfSellingCount) * 100 + mA.mfSchemesCount;
      const scoreB = (mB.mfFlowVerdict === 'NET_BUYING' ? 10000 : mB.mfFlowVerdict === 'NET_SELLING' ? -10000 : 0) + (mB.mfBuyingCount - mB.mfSellingCount) * 100 + mB.mfSchemesCount;
      return scoreB - scoreA;
    }
    if (sortKey === 'mf_schemes_desc') return mB.mfSchemesCount - mA.mfSchemesCount;
    if (sortKey === 'growth_desc') return (mB.growthScore ?? -1) - (mA.growthScore ?? -1);
    if (sortKey === 'durability_desc') return (mB.durability ?? -1) - (mA.durability ?? -1);
    if (sortKey === 'valuation_desc') return (mB.valuation ?? -1) - (mA.valuation ?? -1);
    if (sortKey === 'momentum_desc') return (mB.momentum ?? -1) - (mA.momentum ?? -1);
    if (sortKey === 'roce_desc') return (mB.roce ?? -999) - (mA.roce ?? -999);
    if (sortKey === 'pe_asc') return (mA.pe ?? 999999) - (mB.pe ?? 999999);
    if (sortKey === 'promoter_desc') return (mB.promoterPct ?? -1) - (mA.promoterPct ?? -1);
    if (sortKey === 'mcap_desc') return (mB.marketCapCr ?? -1) - (mA.marketCapCr ?? -1);
    if (sortKey === 'synced_desc') {
      const tA = mA.lastSyncedIso ? new Date(mA.lastSyncedIso).getTime() : 0;
      const tB = mB.lastSyncedIso ? new Date(mB.lastSyncedIso).getTime() : 0;
      return tB - tA;
    }
    return null;
  };

  const renderMultiFilterPanel = () => {
    if (!showMultiFilterDrawer) return null;
    const tierChipGroups: Array<{
      title: string;
      values: ('high' | 'mid' | 'low')[];
      setter: React.Dispatch<React.SetStateAction<('high' | 'mid' | 'low')[]>>;
      opts: Array<{ val: 'high' | 'mid' | 'low'; label: string; color: string; bg: string; border: string }>;
    }> = [
      {
        title: 'Growth (Str Grw)',
        values: multiGrowthFilter,
        setter: setMultiGrowthFilter,
        opts: [
          { val: 'high', label: 'Strong Growth', color: '#15803d', bg: '#dcfce7', border: '#86efac' },
          { val: 'mid', label: 'Steady', color: '#c2410c', bg: '#ffedd5', border: '#fdba74' },
          { val: 'low', label: 'Moderating', color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' },
        ]
      },
      {
        title: 'Durability (Dur)',
        values: multiDurabilityFilter,
        setter: setMultiDurabilityFilter,
        opts: [
          { val: 'high', label: 'High (60+)', color: '#15803d', bg: '#dcfce7', border: '#86efac' },
          { val: 'mid', label: 'Med (40-59)', color: '#c2410c', bg: '#ffedd5', border: '#fdba74' },
          { val: 'low', label: 'Low (<40)', color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' },
        ]
      },
      {
        title: 'Valuation (Val)',
        values: multiValuationFilter,
        setter: setMultiValuationFilter,
        opts: [
          { val: 'high', label: 'Attractive (60+)', color: '#15803d', bg: '#dcfce7', border: '#86efac' },
          { val: 'mid', label: 'Fair (40-59)', color: '#c2410c', bg: '#ffedd5', border: '#fdba74' },
          { val: 'low', label: 'Expensive (<40)', color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' },
        ]
      },
      {
        title: 'Momentum (Mom)',
        values: multiMomentumFilter,
        setter: setMultiMomentumFilter,
        opts: [
          { val: 'high', label: 'Bullish (60+)', color: '#15803d', bg: '#dcfce7', border: '#86efac' },
          { val: 'mid', label: 'Neutral (40-59)', color: '#c2410c', bg: '#ffedd5', border: '#fdba74' },
          { val: 'low', label: 'Weak (<40)', color: '#b91c1c', bg: '#fee2e2', border: '#fca5a5' },
        ]
      }
    ];

    const specialOptions = [
      { val: 'favorites', label: `⭐ Favorites (${userFavorites.length})` },
      { val: 'portfolio_held', label: '💼 In My Portfolio' },
      { val: 'long_hold', label: '🏛️ Long-Term Hold (Grw+Dur)' },
      { val: 'mf_buying', label: '🏦 MF Net Buying' },
      { val: 'in_buy_range', label: '🟢 In Buy Range / Dip' },
      { val: 'in_sell_range', label: '🔴 Sell / Target Met' },
      { val: 'exclude_muted', label: '🔕 Exclude Muted' },
    ];

    return (
      <div className="multi-filter-panel">
        <div className="multi-filter-panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '12px', color: '#0f172a' }}>🎛️ Multi-Select Long-Term &amp; DVM Filters</strong>
            <span style={{ fontSize: '11px', color: '#64748b' }}>Combine multiple criteria to narrow high-conviction holdings</span>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            {activeMultiFilterCount > 0 && (
              <button type="button" className="btn-outline" style={{ fontSize: '11px', padding: '2px 8px' }} onClick={clearAllMultiFilters}>
                Clear ({activeMultiFilterCount})
              </button>
            )}
            <button type="button" className="btn-outline" style={{ fontSize: '11px', padding: '2px 8px' }} onClick={() => setShowMultiFilterDrawer(false)}>
              Done ▴
            </button>
          </div>
        </div>

        <div className="multi-filter-groups-grid">
          {tierChipGroups.map(group => (
            <div key={group.title} className="multi-filter-group-box">
              <div className="multi-filter-group-title">{group.title}</div>
              <div className="multi-filter-pills">
                {group.opts.map(opt => {
                  const active = group.values.includes(opt.val);
                  return (
                    <button
                      key={opt.val}
                      type="button"
                      className={`multi-pill-btn ${active ? 'active' : ''}`}
                      style={active ? { background: opt.bg, color: opt.color, borderColor: opt.border, fontWeight: 700 } : undefined}
                      onClick={() => toggleMultiFilterValue(group.setter, opt.val)}
                    >
                      {active ? '✓ ' : ''}{opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="multi-filter-group-box">
            <div className="multi-filter-group-title">Star Ratings (Multi-Select)</div>
            <div className="multi-filter-pills">
              {[5, 4, 3, 2, 1].map(star => {
                const active = multiStarFilter.includes(star);
                return (
                  <button
                    key={star}
                    type="button"
                    className={`multi-pill-btn ${active ? 'active' : ''}`}
                    style={active ? { background: '#fef3c7', color: '#b45309', borderColor: '#f59e0b', fontWeight: 700 } : undefined}
                    onClick={() => toggleMultiFilterValue(setMultiStarFilter, star)}
                  >
                    {active ? '✓ ' : ''}{star}★
                  </button>
                );
              })}
            </div>
          </div>

          <div className="multi-filter-group-box multi-filter-wide">
            <div className="multi-filter-group-title">Quick Watchlist, MF &amp; Zone Presets</div>
            <div className="multi-filter-pills">
              {specialOptions.map(opt => {
                const active = multiSpecialFilter.includes(opt.val);
                return (
                  <button
                    key={opt.val}
                    type="button"
                    className={`multi-pill-btn ${active ? 'active' : ''}`}
                    style={active ? { background: '#e0e7ff', color: '#3730a3', borderColor: '#818cf8', fontWeight: 700 } : undefined}
                    onClick={() => toggleMultiFilterValue(setMultiSpecialFilter, opt.val)}
                  >
                    {active ? '✓ ' : ''}{opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  };

  useEffect(() => {
    if (!openSortMenu) return;
    const handleOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest('.categorized-sort-wrapper')) return;
      setOpenSortMenu(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenSortMenu(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [openSortMenu]);

  const getSortCategories = (context: 'signals' | 'portfolio') => {
    const isPortfolio = context === 'portfolio';
    return [
      {
        id: 'most_used',
        title: '⭐ Most Used (Quick Access)',
        badge: 'Top',
        options: isPortfolio
          ? [
              { value: 'favorites_first', label: '⭐ Favorites & Stars First' },
              { value: 'heavy_buy_range', label: '🟢 Heavy Buy Dip (Lowest P&L %)' },
              { value: 'selling_range', label: '🎯 Selling Ranges (Highest Profit %)' },
              { value: 'rating_desc', label: '⭐ Star Range (5★ → 1★)' },
              { value: 'mf_investing_desc', label: '🏦 Mutual Fund Buying (Net Flow)' }
            ]
          : [
              { value: 'rating_desc', label: '⭐ Star Range (5★ → 1★ + In Range)' },
              { value: 'heavy_buy_range', label: '🟢 Heavy Buy Range (Deepest Dip %)' },
              { value: 'selling_range', label: '🎯 Selling Ranges (Target / Exit Proximity)' },
              { value: 'mf_investing_desc', label: '🏦 Mutual Fund Buying (Net Flow)' },
              { value: 'growth_desc', label: '🚀 Strong Growth Score (High → Low)' }
            ]
      },
      {
        id: 'zones_price',
        title: '🎯 Buy, Sell & Price Action',
        options: isPortfolio
          ? [
              { value: 'heavy_buy_range', label: '🟢 Heavy Buy Dip (Lowest P&L %)' },
              { value: 'selling_range', label: '🎯 Selling Ranges (Highest Profit %)' }
            ]
          : [
              { value: 'heavy_buy_range', label: '🟢 Heavy Buy Range (Deepest Dip %)' },
              { value: 'selling_range', label: '🎯 Selling Ranges (Target / Exit Proximity)' },
              { value: 'day_change_desc', label: '📈 Top Gainers Today' },
              { value: 'day_change_asc', label: '📉 Top Losers Today' },
              { value: 'level_desc', label: '💰 Call Price Level' }
            ]
      },
      {
        id: 'conviction_source',
        title: '⭐ Conviction & Source',
        options: isPortfolio
          ? [
              { value: 'favorites_first', label: '⭐ Favorites & Stars First' },
              { value: 'rating_desc', label: '⭐ Star Range (5★ → 1★)' },
              { value: 'rating_asc', label: '⭐ Star Range (1★ → 5★)' }
            ]
          : [
              { value: 'rating_desc', label: '⭐ Star Range (5★ → 1★ + In Range)' },
              { value: 'rating_asc', label: '⭐ Star Range (1★ → 5★)' },
              { value: 'source_priority', label: '🛡️ Source of Truth (WhatsApp ➔ GS)' }
            ]
      },
      {
        id: 'growth_dvm',
        title: '🚀 Growth & DVM Scores',
        options: [
          { value: 'growth_desc', label: isPortfolio ? '🚀 Strong Growth Score' : '🚀 Strong Growth Score (High → Low)' },
          { value: 'durability_desc', label: isPortfolio ? '🛡️ Durability Score' : '🛡️ Durability Score (High → Low)' },
          { value: 'valuation_desc', label: isPortfolio ? '💎 Valuation Score' : '💎 Valuation Score (Attractive First)' },
          { value: 'momentum_desc', label: isPortfolio ? '⚡ Momentum Score' : '⚡ Momentum Score (High → Low)' }
        ]
      },
      {
        id: 'mf_ownership',
        title: '🏦 Mutual Funds & Ownership',
        options: [
          { value: 'mf_investing_desc', label: '🏦 Mutual Fund Buying (Net Flow)' },
          { value: 'mf_schemes_desc', label: isPortfolio ? '🏦 Mutual Fund Presence (Schemes)' : '🏦 Mutual Fund Presence (Most Schemes)' },
          { value: 'promoter_desc', label: isPortfolio ? '🏛️ Promoter Holding %' : '🏛️ Promoter Holding % (High → Low)' }
        ]
      },
      {
        id: 'fundamentals_utility',
        title: '📊 Fundamentals & Sync (Other)',
        options: [
          { value: 'roce_desc', label: '📈 ROCE % (High → Low)' },
          { value: 'pe_asc', label: '💰 P/E Ratio (Low → High)' },
          { value: 'mcap_desc', label: '🏢 Market Cap (Largest First)' },
          ...(isPortfolio ? [{ value: 'invested_desc', label: '💼 Invested Capital (High → Low)' }] : []),
          { value: 'synced_desc', label: '🕒 Last Synced (Newest First)' },
          { value: 'symbol_asc', label: '🔤 Symbol (A → Z)' }
        ]
      }
    ];
  };

  const renderCategorizedSortDropdown = (
    context: 'signals' | 'portfolio',
    value: string,
    onChange: (val: string) => void
  ) => {
    const categories = getSortCategories(context);
    const isOpen = openSortMenu === context;
    const allOptions = categories.flatMap(c => c.options);
    const selectedOption = allOptions.find(opt => opt.value === value) || allOptions[0];

    const toggleMenu = () => {
      if (isOpen) {
        setOpenSortMenu(null);
        return;
      }
      const owningCats = categories
        .filter(c => c.id !== 'most_used' && c.options.some(o => o.value === value))
        .map(c => c.id);
      const inMostUsed = categories[0]?.options.some(o => o.value === value);
      setExpandedSortCategories(inMostUsed ? ['most_used'] : ['most_used', ...owningCats]);
      setOpenSortMenu(context);
    };

    const toggleCategory = (catId: string) => {
      setExpandedSortCategories(prev =>
        prev.includes(catId) ? prev.filter(id => id !== catId) : [...prev, catId]
      );
    };

    return (
      <div className={`categorized-sort-wrapper ${context === 'portfolio' ? 'is-portfolio' : 'is-signals'}`}>
        <button
          type="button"
          className={`filter-select categorized-sort-trigger ${context === 'portfolio' ? 'portfolio-sort-select' : ''} ${isOpen ? 'is-open' : ''}`}
          onClick={toggleMenu}
          aria-expanded={isOpen}
          title={context === 'portfolio' ? 'Sort Portfolio Holdings' : 'Sort Signals by Buy/Sell Range, Stars, Mutual Fund Buying, Growth, DVM & Fundamentals'}
        >
          <span className="categorized-sort-trigger-label">{selectedOption?.label || 'Sort'}</span>
          <span className="categorized-sort-caret">{isOpen ? '▴' : '▾'}</span>
        </button>

        {isOpen && (
          <div className="categorized-sort-menu" role="listbox" aria-label="Grouped Sort Options">
            <div className="categorized-sort-menu-header">
              <span>Sort Order (Most Used → Fundamentals)</span>
            </div>
            <div className="categorized-sort-scroll">
              {categories.map((cat, idx) => {
                const isExpanded = expandedSortCategories.includes(cat.id);
                const hasActive = cat.options.some(o => o.value === value);
                return (
                  <div
                    key={cat.id}
                    className={`sort-cat-section ${cat.id === 'most_used' ? 'is-most-used' : ''} ${hasActive ? 'has-active' : ''}`}
                  >
                    <button
                      type="button"
                      className={`sort-cat-header ${isExpanded ? 'is-expanded' : ''}`}
                      onClick={() => toggleCategory(cat.id)}
                      aria-expanded={isExpanded}
                    >
                      <span className="sort-cat-title">
                        <span>{cat.title}</span>
                        {hasActive && cat.id !== 'most_used' && <span className="sort-cat-active-dot" title="Contains active sort" />}
                      </span>
                      <span className="sort-cat-meta">
                        <span className="sort-cat-count">{cat.badge || cat.options.length}</span>
                        <span className="sort-cat-chevron">{isExpanded ? '▾' : '▸'}</span>
                      </span>
                    </button>

                    {isExpanded && (
                      <div className="sort-cat-items">
                        {cat.options.map(opt => {
                          const isSelected = opt.value === value;
                          return (
                            <button
                              key={`${cat.id}-${opt.value}`}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={`sort-option-btn ${isSelected ? 'active' : ''}`}
                              onClick={() => {
                                onChange(opt.value);
                                setOpenSortMenu(null);
                              }}
                            >
                              <span className="sort-option-text">{opt.label}</span>
                              {isSelected && <span className="sort-option-check">✓</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {idx === 0 && <div className="sort-cat-divider">More Categories</div>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  const getFilteredSortedPortfolioHoldings = () => {
    return (portfolioData?.holdings || []).filter((h: any) => {
      if (selectedDematAccount !== 'ALL' && h.dematAccount !== selectedDematAccount) return false;
      if (portfolioFavoritesOnly && !userFavorites.includes((h.symbol || '').toUpperCase())) return false;
      const match = isHoldingActionable(h);
      if (portfolioStrategyFilter === 'ACTIONABLE' && !match.isActionable) return false;
      if (portfolioStrategyFilter === 'BUY_DIP' && !match.isDip) return false;
      if (portfolioStrategyFilter === 'PROFIT_MET' && !match.isProfitMet && !match.isAdvisoryExit) return false;

      const pos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === h.symbol) || null;
      if (!matchesMultiStockFilters(h.symbol, null, pos)) return false;

      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase().trim();
      return (h.symbol || '').toLowerCase().includes(q) ||
             (pos?.companyName || h.companyName || '').toLowerCase().includes(q) ||
             (h.sector || '').toLowerCase().includes(q) ||
             (h.isin || '').toLowerCase().includes(q) ||
             (h.notes || '').toLowerCase().includes(q);
    }).sort((a: any, b: any) => {
      const posA = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === a.symbol) || null;
      const posB = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === b.symbol) || null;
      const cmpA = posA?.cmp || 0;
      const cmpB = posB?.cmp || 0;
      const pnlA = a.avgBuyPrice > 0 && cmpA > 0 ? ((cmpA - a.avgBuyPrice) / a.avgBuyPrice) * 100 : 0;
      const pnlB = b.avgBuyPrice > 0 && cmpB > 0 ? ((cmpB - b.avgBuyPrice) / b.avgBuyPrice) * 100 : 0;

      if (portfolioSortBy === 'favorites_first') {
        const favA = userFavorites.includes((a.symbol || '').toUpperCase()) ? 1 : 0;
        const favB = userFavorites.includes((b.symbol || '').toUpperCase()) ? 1 : 0;
        if (favB !== favA) return favB - favA;
        return Number(posB?.starRating || 0) - Number(posA?.starRating || 0);
      }
      if (portfolioSortBy === 'heavy_buy_range') return pnlA - pnlB; // deepest dip vs buy avg first
      if (portfolioSortBy === 'selling_range') return pnlB - pnlA; // highest profit / target proximity first
      if (portfolioSortBy === 'rating_desc') return Number(posB?.starRating || 0) - Number(posA?.starRating || 0);
      if (portfolioSortBy === 'rating_asc') return Number(posA?.starRating || 0) - Number(posB?.starRating || 0);
      if (portfolioSortBy === 'invested_desc') return Number(b.investedAmount || 0) - Number(a.investedAmount || 0);
      if (portfolioSortBy === 'symbol_asc') return (a.symbol || '').localeCompare(b.symbol || '');

      const commonDiff = compareCommonIntelSort(portfolioSortBy, a.symbol, b.symbol);
      if (commonDiff !== null) return commonDiff;
      return 0;
    });
  };

  const sortByTimestampDesc = <T extends { timestamp?: string; storedAt?: string }>(items: T[]): T[] => {
    return [...(items || [])].sort((a, b) => {
      const tA = new Date(a.timestamp || a.storedAt || 0).getTime() || 0;
      const tB = new Date(b.timestamp || b.storedAt || 0).getTime() || 0;
      return tB - tA;
    });
  };

  // 1. Fetch dashboard signals & insights
  const fetchDashboardData = async (silent = false) => {
    if (!silent) setIsLoading(true);
    try {
      const [signalsRes, insightsRes, doubtsRes, notifsRes, schedRes, waFeedRes, snapRes, waGroupsRes, tgStatusRes, intelRes, websitesRes] = await Promise.allSettled([
        stocksAPI.getEquitySignals(),
        stocksAPI.getEquityInsights(),
        stocksAPI.getClarifications(),
        stocksAPI.getNotifications(100),
        stocksAPI.getSchedulerStatus(),
        stocksAPI.getWhatsAppFeed(300),
        stocksAPI.getSheetSnapshots(),
        stocksAPI.getWhatsAppGroupsStatus(),
        stocksAPI.getTelegramStatus(),
        stocksAPI.getAllStockIntel(),
        stocksAPI.getResearchWebsites()
      ]);

      let loadedSignals: StockSignal[] = [];
      let loadedInsights: BestInsight[] = [];
      let loadedNotifs: StockNotification[] = [];
      let loadedWaFeed: WhatsAppFeedItem[] = [];
      let loadedSnapshots: Record<string, any> = {};
      let loadedScheduler: any = null;
      let loadedIntelMap: Record<string, any> = {};
      let loadedWebsites: any[] = [];

      if (signalsRes.status === 'fulfilled' && signalsRes.value.data?.success) {
        loadedSignals = signalsRes.value.data.data || [];
      }
      if (intelRes.status === 'fulfilled' && intelRes.value.data?.success) {
        loadedIntelMap = intelRes.value.data.data || {};
      }
      if (websitesRes.status === 'fulfilled' && websitesRes.value.data?.success) {
        loadedWebsites = websitesRes.value.data.data || [];
      }
      if (insightsRes.status === 'fulfilled' && insightsRes.value.data?.success) {
        loadedInsights = insightsRes.value.data.data || [];
      }
      if (doubtsRes.status === 'fulfilled' && doubtsRes.value.data?.success) {
        setClarifications(doubtsRes.value.data.data || []);
      }
      if (notifsRes.status === 'fulfilled' && notifsRes.value.data?.success) {
        loadedNotifs = sortByTimestampDesc(notifsRes.value.data.data || []);
      }
      if (waFeedRes.status === 'fulfilled' && waFeedRes.value.data?.success) {
        loadedWaFeed = sortByTimestampDesc(waFeedRes.value.data.data || []);
      }
      if (snapRes.status === 'fulfilled' && snapRes.value.data?.success) {
        loadedSnapshots = snapRes.value.data.data || {};
      }
      if (waGroupsRes.status === 'fulfilled' && waGroupsRes.value.data?.success && waGroupsRes.value.data.data) {
        setWhatsappGroupsStatus(waGroupsRes.value.data.data);
      }
      if (tgStatusRes.status === 'fulfilled' && tgStatusRes.value.data?.success && tgStatusRes.value.data.data) {
        setTelegramIngestionInfo(tgStatusRes.value.data.data);
      }
      if (schedRes.status === 'fulfilled' && schedRes.value.data?.success) {
        loadedScheduler = schedRes.value.data.data || null;
        // Always ensure backend scheduler is active
        if (loadedScheduler && !loadedScheduler.isMasterActive) {
          try {
            const startRes = await stocksAPI.startScheduler();
            if (startRes.data?.state) loadedScheduler = startRes.data.state;
          } catch (_) {}
        }
      }

      // Resilient Firebase RTDB Fallback:
      // If signals are empty or API server failed (e.g. Render cloud asleep / 503),
      // fetch directly from Firebase RTDB REST endpoint (instant, zero cold starts)
      if (loadedSignals.length === 0) {
        try {
          const fbRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/signals.json');
          if (fbRes.ok) {
            const rawData = await fbRes.json();
            if (rawData) {
              const list = Object.values(rawData) as StockSignal[];
              if (list.length > 0) {
                const bySym = new Map<string, StockSignal[]>();
                list.forEach(s => {
                  const sym = (s.symbol || '').toUpperCase().trim();
                  if (!bySym.has(sym)) bySym.set(sym, []);
                  bySym.get(sym)!.push(s);
                });
                const consolidated: StockSignal[] = [];
                bySym.forEach((group) => {
                  const primary = group.find(s => s.isSourceOfTruth || s.source?.toLowerCase().includes('whatsapp'))
                    || group.find(s => s.source?.toLowerCase().includes('watchlist'))
                    || group[0];
                  consolidated.push({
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
                loadedSignals = consolidated;
                console.log(`[EquityPage] Recovered ${consolidated.length} signals via Firebase RTDB direct fallback.`);
              }
            }
          }
        } catch (fbErr: any) {
          console.warn('[EquityPage] Firebase direct fallback error:', fbErr.message);
        }
      }

      if (loadedWaFeed.length === 0) {
        try {
          const fbWaRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/raw_messages.json');
          if (fbWaRes.ok) {
            const rawMsgs = await fbWaRes.json();
            if (rawMsgs && typeof rawMsgs === 'object') {
              const waOnly = (Object.values(rawMsgs) as WhatsAppFeedItem[]).filter(m =>
                (m.source && (m.source.toLowerCase().includes('whatsapp') || m.source.toLowerCase().includes('telegram'))) ||
                m.sourceType === 'whatsapp' || m.sourceType === 'telegram_forward'
              );
              const dedupMap = new Map<string, WhatsAppFeedItem>();
              waOnly.forEach(m => {
                if (!m?.text) return;
                const grp = String(m.chatTitle || m.source || 'WhatsApp').replace(/^WhatsApp:\s*/i, '').trim();
                const sender = String(m.sender || '').toLowerCase().trim();
                const min = m.timestamp ? String(m.timestamp).slice(0, 16) : '';
                const normTxt = m.text.toLowerCase().replace(/\s+/g, ' ').trim();
                const key = `${grp.toLowerCase()}|${sender}|${min}|${normTxt}`;
                if (!dedupMap.has(key)) dedupMap.set(key, { ...m, chatTitle: grp });
              });
              loadedWaFeed = sortByTimestampDesc(Array.from(dedupMap.values()));
            }
          }
        } catch (_) {}
      }

      // Ensure stored WhatsApp signal rawText entries are also available if 9223 hasn't updated raw_messages
      // Firebase RTDB fallback for Stock Intel & Research Websites when API is offline (e.g. Vercel)
      if (Object.keys(loadedIntelMap).length === 0) {
        try {
          const fbIntelRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/stock_intel.json');
          if (fbIntelRes.ok) {
            const val = await fbIntelRes.json();
            if (val && typeof val === 'object') loadedIntelMap = val;
          }
        } catch (_) {}
      }
      if (loadedWebsites.length === 0) {
        try {
          const fbWebRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/research_websites.json');
          if (fbWebRes.ok) {
            const val = await fbWebRes.json();
            if (val && typeof val === 'object') loadedWebsites = Object.values(val);
          }
        } catch (_) {}
      }
      if (Object.keys(loadedIntelMap).length > 0) setStockIntelMap(loadedIntelMap);
      if (loadedWebsites.length > 0) setResearchWebsites(loadedWebsites);

      if (loadedSignals.length > 0) {
        const seenTexts = new Set(loadedWaFeed.map(m => (m.text || '').toLowerCase().replace(/\s+/g, ' ').trim()));
        const extraFromSigs: WhatsAppFeedItem[] = [];
        loadedSignals.forEach((sig: any) => {
          const items = Array.isArray(sig.sourcesBreakdown) && sig.sourcesBreakdown.length > 0 ? sig.sourcesBreakdown : [sig];
          items.forEach((item: any) => {
            if (!(item.isSourceOfTruth || (item.source || '').toLowerCase().includes('whatsapp')) || !item.rawText) return;
            const norm = String(item.rawText).toLowerCase().replace(/\s+/g, ' ').trim();
            if (!norm || seenTexts.has(norm)) return;
            seenTexts.add(norm);
            const grp = String(item.source || '').toLowerCase().includes('watchlist')
              ? 'Watchlist model'
              : (String(item.source || '').toLowerCase().includes('soic') ? 'SOIC 3yr Research' : 'WhatsApp Archive');
            extraFromSigs.push({
              id: `SIG_ARCH_${item.id || sig.symbol}`,
              source: `WhatsApp: ${grp}`,
              sourceType: 'whatsapp',
              chatTitle: grp,
              header: item.rawHeader || null,
              sender: item.sender || grp,
              text: item.rawText,
              timestamp: item.timestamp || new Date().toISOString(),
              matchedSymbols: sig.symbol ? [sig.symbol] : [],
              isTradeSignal: true,
              action: item.action || sig.action || null,
              fromSignalArchive: true
            });
          });
        });
        if (extraFromSigs.length > 0) {
          loadedWaFeed = sortByTimestampDesc([...loadedWaFeed, ...extraFromSigs]);
        }
      }

      if (Object.keys(loadedSnapshots).length === 0) {
        try {
          const fbSnapRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/sheet_snapshots.json');
          if (fbSnapRes.ok) {
            const snapVal = await fbSnapRes.json();
            if (snapVal && typeof snapVal === 'object') loadedSnapshots = snapVal;
          }
        } catch (_) {}
      }

      // If scheduler state is null from server, try reading Firebase RTDB scheduler state or default to active
      if (!loadedScheduler) {
        try {
          const fbSchedRes = await fetch('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/stocks/scheduler.json');
          if (fbSchedRes.ok) {
            const fbSched = await fbSchedRes.json();
            if (fbSched) {
              loadedScheduler = { ...fbSched, isMasterActive: true };
            }
          }
        } catch (_) {}
      }

      if (loadedSignals.length > 0) {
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
        setTimeout(() => setLiveUpdatedNotice(null), 4000);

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
      }
    } catch (err: any) {
      console.error('Error fetching equity dashboard data:', err?.message, err?.response?.status, err?.config?.url);
    } finally {
      if (!silent) setIsLoading(false);
    }
  };

  // Multi-website Stock Intel & Research Websites Handlers + URL Param Routing
  const syncStockUrlParam = (targetSym: string | null, navMode: 'push' | 'replace' = 'push') => {
    const cleanTarget = targetSym ? String(targetSym).toUpperCase().trim() : null;
    pendingUrlStockRef.current = cleanTarget;
    const nextParams = new URLSearchParams(searchParams);
    if (cleanTarget) {
      if (!nextParams.get('tab')) nextParams.set('tab', activeTab);
      nextParams.set('stock', cleanTarget);
    } else {
      nextParams.delete('stock');
    }
    if (routeStockParam) {
      navigate({ pathname: '/stocks/equity', search: nextParams.toString() }, { replace: navMode === 'replace' });
    } else {
      setSearchParams(nextParams, { replace: navMode === 'replace' });
    }
  };

  const openStockIntel = async (symbol: string, companyName?: string, navMode: 'push' | 'replace' | 'skipUrl' = 'push') => {
    const cleanSym = String(symbol || '').toUpperCase().trim();
    if (!cleanSym) return;
    setSelectedIntelSymbol(cleanSym);
    setSelectedIntelCompany(companyName || cleanSym);
    setSwipeOffsetX(0);
    if (modalBodyRef.current) {
      modalBodyRef.current.scrollTop = 0;
    }
    if (navMode !== 'skipUrl') {
      syncStockUrlParam(cleanSym, navMode);
    }
    const existing = stockIntelMap[cleanSym];
    const needsRefresh = !existing || (!existing.fundamentals?.stockPE && !existing.fundamentals?.marketCap) || !existing.mutualFundActivity;
    if (needsRefresh) {
      setIsScrapingIntelSymbol(true);
      try {
        const res = await stocksAPI.getStockIntel(cleanSym, Boolean(existing), companyName);
        if (res.data?.success && res.data.data) {
          setStockIntelMap(prev => ({ ...prev, [cleanSym]: res.data.data }));
        }
      } catch (err) {
        console.warn('Could not load/scrape stock intel for', cleanSym, err);
      } finally {
        setIsScrapingIntelSymbol(false);
      }
    }
  };

  const closeStockIntel = () => {
    setSelectedIntelSymbol(null);
    setSwipeOffsetX(0);
    syncStockUrlParam(null, 'replace');
  };

  // Sync URL -> Modal & Tab state on mount and browser Back/Forward navigation
  useEffect(() => {
    const urlTab = searchParams.get('tab');
    const validTabs = ['all', 'buy', 'sell', 'actionable', 'alerts', 'whatsapp', 'clarifications', 'portfolio'];
    if (urlTab && validTabs.includes(urlTab) && urlTab !== activeTab) {
      setActiveTab(urlTab as any);
    }

    const rawUrlStock = (routeStockParam || searchParams.get('stock') || '').toUpperCase().trim() || null;
    if (pendingUrlStockRef.current !== undefined) {
      if (rawUrlStock === pendingUrlStockRef.current) {
        pendingUrlStockRef.current = undefined;
      }
      return;
    }

    if (rawUrlStock && rawUrlStock !== selectedIntelSymbol) {
      openStockIntel(rawUrlStock, undefined, 'skipUrl');
    } else if (!rawUrlStock && selectedIntelSymbol) {
      setSelectedIntelSymbol(null);
    }
  }, [routeStockParam, searchParams]);

  // Keep ?tab= param synced when user switches tabs cleanly
  useEffect(() => {
    const currentUrlTab = searchParams.get('tab');
    if (currentUrlTab !== activeTab) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('tab', activeTab);
      if (routeStockParam) {
        navigate({ pathname: '/stocks/equity', search: nextParams.toString() }, { replace: true });
      } else {
        setSearchParams(nextParams, { replace: true });
      }
    }
  }, [activeTab]);

  // Auto-load intel when directly opening a URL containing ?stock=SYMBOL or /stocks/equity/SYMBOL
  useEffect(() => {
    const initSym = (routeStockParam || searchParams.get('stock') || '').toUpperCase().trim();
    if (initSym) {
      openStockIntel(initSym, undefined, 'skipUrl');
    }
  }, []);

  const handleRefreshSingleStockIntel = async () => {
    if (!selectedIntelSymbol) return;
    setIsScrapingIntelSymbol(true);
    try {
      const res = await stocksAPI.scrapeStockIntel(selectedIntelSymbol, selectedIntelCompany || undefined);
      if (res.data?.success && res.data.data) {
        setStockIntelMap(prev => ({ ...prev, [selectedIntelSymbol]: res.data.data }));
        setBannerNotice({ type: 'success', text: `✅ Refreshed ${selectedIntelSymbol} across ${res.data.data.scrapedSiteCount || 0}/${res.data.data.totalSitesChecked || 0} websites.` });
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: err?.response?.data?.error || 'Failed to scrape stock websites.' });
    } finally {
      setIsScrapingIntelSymbol(false);
    }
  };

  const handleSaveResearchWebsite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!websiteForm.name.trim() || !websiteForm.urlTemplate.trim()) return;
    try {
      const res = await stocksAPI.saveResearchWebsite(websiteForm);
      if (res.data?.success) {
        if (Array.isArray(res.data.websites)) setResearchWebsites(res.data.websites);
        setWebsiteForm({ name: '', urlTemplate: '', category: 'Custom Research', description: '' });
        setBannerNotice({ type: 'success', text: res.data.message || 'Research website added!' });
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: err?.response?.data?.error || 'Failed to save research website.' });
    }
  };

  const handleToggleResearchWebsite = async (id: string) => {
    try {
      const res = await stocksAPI.toggleResearchWebsite(id);
      if (res.data?.success && Array.isArray(res.data.websites)) {
        setResearchWebsites(res.data.websites);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: err?.response?.data?.error || 'Failed to toggle website.' });
    }
  };

  const handleDeleteResearchWebsite = async (id: string) => {
    try {
      const res = await stocksAPI.deleteResearchWebsite(id);
      if (res.data?.success && Array.isArray(res.data.websites)) {
        setResearchWebsites(res.data.websites);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: err?.response?.data?.error || 'Failed to remove website.' });
    }
  };

  const handleScrapeAllStocksIntel = async () => {
    setIsScrapingAllIntel(true);
    try {
      const res = await stocksAPI.scrapeAllStockIntel(25);
      if (res.data?.success) {
        setBannerNotice({ type: 'success', text: `🌐 ${res.data.message}` });
        await fetchDashboardData(true);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: err?.response?.data?.error || 'Batch research scrape failed.' });
    } finally {
      setIsScrapingAllIntel(false);
    }
  };

  const handleTriggerSyncNow = async () => {
    setIsSchedulerToggling(true);
    setBannerNotice({ type: 'success', text: '⚡ Syncing now! Requesting immediate CMP refresh and portfolio alert evaluation...' });
    try {
      // 1. Send immediate sync trigger to backend
      try {
        await stocksAPI.syncTrigger();
      } catch (triggerErr: any) {
        console.warn('Backend syncTrigger warning:', triggerErr?.message);
      }

      // 2. Refresh live quotes and re-fetch dashboard & portfolio
      await Promise.allSettled([
        fetchDashboardData(false),
        fetchPortfolioData(false),
        stocksAPI.refreshQuotes(true).catch(() => {})
      ]);

      const res = await stocksAPI.getSchedulerStatus();
      if (res.data?.success) {
        setSchedulerState({ ...res.data.data, isMasterActive: true });
      } else {
        setSchedulerState((prev: any) => ({ ...prev, isMasterActive: true }));
      }
      setBannerNotice({ type: 'success', text: '✅ Synchronization complete! Market signals, live CMPs, and user alerts are up to date.' });
    } catch (e: any) {
      console.warn('Scheduler sync error:', e?.message);
      fetchDashboardData(false);
      fetchPortfolioData(false);
      setBannerNotice({
        type: 'warning' as any,
        text: '⚡ Synced in resilient offline mode. Displaying updated signals and portfolio snapshot.'
      });
    } finally {
      setIsSchedulerToggling(false);
    }
  };

  // 2. Fetch Telegram Config
  const loadTelegramConfig = async () => {
    try {
      const res = await stocksAPI.getTelegramConfig();
      if (res.data?.success && res.data.data?.stocks) {
        const stocks = res.data.data.stocks;
        setTelegramConfig({
          channelId: stocks.channelId || '',
          channelType: stocks.channelType || 'group_with_topics',
          topics: {
            high_conviction: stocks.topics?.high_conviction ? String(stocks.topics.high_conviction) : '',
            buy_trades: stocks.topics?.buy_trades ? String(stocks.topics.buy_trades) : '',
            sell_trades: stocks.topics?.sell_trades ? String(stocks.topics.sell_trades) : '',
            daily_insights: stocks.topics?.daily_insights ? String(stocks.topics.daily_insights) : ''
          }
        });
      }
    } catch (e: any) {
      console.warn('Could not load Telegram config:', e.message);
    }
  };

  useEffect(() => {
    fetchDashboardData();
    loadTelegramConfig();
    fetchPortfolioData(true);
  }, []);

  // ─── USER PORTFOLIO & STRATEGY ALERTS HANDLERS ───
  const fetchPortfolioData = async (silent = false, forceSync = false) => {
    if (!silent) setIsPortfolioLoading(true);
    try {
      const [portRes, insRes] = await Promise.allSettled([
        stocksAPI.getPortfolio(currentUserId, { sync: forceSync }),
        stocksAPI.getPortfolioInsights(currentUserId)
      ]);
      if (portRes.status === 'fulfilled' && portRes.value.data?.success) {
        const p = portRes.value.data.data;
        setPortfolioData(p);
        const settings = p.strategySettings || {};
        const capping = settings.starCapping || {};
        setStrategyForm({
          telegramUsername: p.telegram?.username || '',
          telegramChatId: p.telegram?.chatId || '',
          whatsappPhone: settings.whatsappPhone || p.whatsapp?.phone || '',
          portfolioMode: (settings.portfolioMode || 'RIGOROUS') as 'RIGOROUS' | 'LONG_TERM',
          enableTopSaturation: settings.enableTopSaturation !== false,
          enableLowerSaturation: Boolean(settings.enableLowerSaturation),
          defaultStockSaturation: settings.defaultStockSaturation ?? 30000,
          defaultLowerSaturation: settings.defaultLowerSaturation ?? 20000,
          rigorousDipPercent: settings.rigorousDipPercent ?? 2.5,
          rigorousProfitPercent: settings.rigorousProfitPercent ?? 5.0,
          star5: capping.star5 ?? 100000,
          star4: capping.star4 ?? 80000,
          star3: capping.star3 ?? 50000,
          star2: capping.star2 ?? 30000,
          star1: capping.star1 ?? 10000,
          unrated: capping.unrated ?? 25000,
          buyDipThresholdPercent: settings.buyDipThresholdPercent ?? 2.5,
          sellProfitThresholdPercent: settings.sellProfitThresholdPercent ?? 5.0,
          sellOnAdvisoryExit: settings.sellOnAdvisoryExit ?? true,
          notificationScope: (settings.notificationScope || 'ALL') as 'ALL' | 'EXCLUDE_MUTED' | 'FAVORITES_AND_HOLDINGS' | 'FAVORITES_ONLY',
          enableTelegram: settings.enableTelegram ?? true,
          enableWhatsapp: settings.enableWhatsapp ?? true,
          cooldownHours: settings.cooldownHours ?? 6,
          maxDailyAlerts: settings.maxDailyAlerts ?? 5
        });
      }
      let pIns = portfolioInsights;
      if (insRes.status === 'fulfilled' && insRes.value.data?.success) {
        pIns = insRes.value.data.data;
        setPortfolioInsights(pIns);
      }
      if (portRes.status === 'fulfilled' && portRes.value.data?.success) {
        equityCache.savePortfolioData(currentUserId, portRes.value.data.data, pIns);
      }
    } catch (err: any) {
      console.warn('Error loading portfolio:', err.message);
    } finally {
      setIsPortfolioLoading(false);
    }
  };

  const refreshUserList = async (showToast: boolean = false, forceSync: boolean = false) => {
    try {
      const res = await stocksAPI.getPortfolioUsers({ sync: forceSync });
      if (res.data?.success && Array.isArray(res.data.data)) {
        const userItems = res.data.data;
        const userIds = userItems.map((u: any) => u.userId).filter(Boolean);
        setUserSummaryList(userItems);

        let savedUser: string | null = null;
        try { savedUser = localStorage.getItem('stocks_portfolio_user_id'); } catch (_) {}
        setAvailableUsers(prev => {
          const combined = Array.from(new Set(['default_user', 'gupta_zerodha', ...(savedUser ? [savedUser] : []), ...prev, ...userIds]));
          try { localStorage.setItem('stocks_portfolio_user_list', JSON.stringify(combined)); } catch (_) {}
          return combined;
        });

        // Auto-detect active user on fresh device / Laptop B:
        if (!savedUser && currentUserId === 'default_user') {
          const activeUser = userItems.find((u: any) => u.userId !== 'default_user' && Number(u.holdingsCount) > 0);
          if (activeUser) {
            setCurrentUserId(activeUser.userId);
            try { localStorage.setItem('stocks_portfolio_user_id', activeUser.userId); } catch (_) {}
            setBannerNotice({
              type: 'success',
              text: `☁️ Cloud Database Synced: Automatically loaded active portfolio "${activeUser.userId}" (${activeUser.holdingsCount} stocks).`
            });
            return;
          }
        } else if (savedUser && savedUser.trim() && savedUser !== 'default_user' && currentUserId === 'default_user') {
          setCurrentUserId(savedUser.trim());
        }

        if (showToast) {
          setBannerNotice({
            type: 'success',
            text: `🔄 Synced ${userIds.length} user profile(s) across devices from cloud database.`
          });
        }
      }
    } catch (err: any) {
      if (showToast) {
        setBannerNotice({
          type: 'info',
          text: `⚠️ Cloud user sync check: ${err.message || 'Offline fallback active'}`
        });
      }
    }
  };

  const handleManualCloudDBSync = async () => {
    setIsSyncingDb(true);
    try {
      await refreshUserList(false, true);
      await fetchPortfolioData(false, true);
      setBannerNotice({
        type: 'success',
        text: `🔄 Cloud Database Synced! Loaded latest holdings & settings for "${currentUserId}" across all devices.`
      });
    } catch (err: any) {
      setBannerNotice({
        type: 'info',
        text: `Sync info: ${err.message || 'Cloud check completed'}`
      });
    } finally {
      setIsSyncingDb(false);
    }
  };

  const navigateToPortfolio = () => {
    setActiveTab('portfolio');
    try {
      const rememberedUser = localStorage.getItem('stocks_portfolio_user_id');
      if (rememberedUser && rememberedUser.trim() && rememberedUser !== currentUserId) {
        setCurrentUserId(rememberedUser.trim());
      }
    } catch (_) {}
    fetchPortfolioData(true);
    refreshUserList();

    // Smoothly scroll down directly to Search Selection & Profile bar
    setTimeout(() => {
      const searchOrPortfolioEl = document.querySelector('.search-bar-wrapper') || 
                                  document.querySelector('.portfolio-header-bar') ||
                                  document.querySelector('.portfolio-container');
      if (searchOrPortfolioEl) {
        searchOrPortfolioEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 100);
  };

  useEffect(() => {
    fetchPortfolioData(true);
  }, [currentUserId]);

  useEffect(() => {
    refreshUserList();
    const handleFocus = () => {
      refreshUserList();
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, []);

  const handleSwitchUser = (newUserId: string) => {
    const trimmed = (newUserId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    if (!trimmed || trimmed === currentUserId) return;
    try {
      localStorage.setItem('stocks_portfolio_user_id', trimmed);
    } catch (_) {}
    setAvailableUsers(prev => {
      const next = prev.includes(trimmed) ? prev : [...prev, trimmed];
      try { localStorage.setItem('stocks_portfolio_user_list', JSON.stringify(next)); } catch (_) {}
      return next;
    });
    setCurrentUserId(trimmed);
    setBannerNotice({
      type: 'success',
      text: `👤 Switched to user profile "${trimmed}". Loading portfolio holdings and alerts...`
    });
  };

  const handleAddNewUser = async (rawName: string) => {
    const trimmed = (rawName || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    if (!trimmed) return;

    // 1. Optimistic local update
    setAvailableUsers(prev => {
      const next = prev.includes(trimmed) ? prev : [...prev, trimmed];
      try { localStorage.setItem('stocks_portfolio_user_list', JSON.stringify(next)); } catch (_) {}
      return next;
    });
    try { localStorage.setItem('stocks_portfolio_user_id', trimmed); } catch (_) {}
    setCurrentUserId(trimmed);

    setBannerNotice({
      type: 'info',
      text: `⏳ Creating and syncing profile "${trimmed}" across all devices...`
    });

    try {
      // 2. Persist to cloud Firebase RTDB so other devices receive this user profile
      await stocksAPI.createPortfolioUser(trimmed);
      setBannerNotice({
        type: 'success',
        text: `👤 User profile "${trimmed}" created and synced to cloud!`
      });
      await refreshUserList();
    } catch (err: any) {
      console.warn('Backend user creation error:', err.message);
      setBannerNotice({
        type: 'info',
        text: `👤 Switched to profile "${trimmed}". (Cloud sync will complete on next save)`
      });
    }
  };

  const handleOpenAddHolding = () => {
    setEditingHoldingId(null);
    setHoldingForm({
      symbol: '',
      dematAccount: portfolioData?.dematAccounts?.[0] || 'Zerodha',
      quantity: '',
      avgBuyPrice: '',
      notes: ''
    });
    setShowHoldingModal(true);
  };

  const handleOpenEditHolding = (h: any) => {
    setEditingHoldingId(h.id);
    setHoldingForm({
      symbol: h.symbol,
      dematAccount: h.dematAccount,
      quantity: String(h.quantity),
      avgBuyPrice: String(h.avgBuyPrice),
      notes: h.notes || ''
    });
    setShowHoldingModal(true);
  };

  const handleSaveHolding = async () => {
    if (!holdingForm.symbol.trim()) {
      alert('Stock symbol is required');
      return;
    }
    const qty = Number(holdingForm.quantity);
    const price = Number(holdingForm.avgBuyPrice);
    if (!qty || qty <= 0) {
      alert('Please enter a valid quantity');
      return;
    }
    if (!price || price <= 0) {
      alert('Please enter a valid average buy price');
      return;
    }

    try {
      await stocksAPI.saveHolding({
        userId: currentUserId,
        holding: {
          id: editingHoldingId || undefined,
          symbol: holdingForm.symbol.toUpperCase().trim(),
          dematAccount: holdingForm.dematAccount,
          quantity: qty,
          avgBuyPrice: price,
          notes: holdingForm.notes
        }
      });
      setShowHoldingModal(false);
      setBannerNotice({ type: 'success', text: `Saved holding for ${holdingForm.symbol.toUpperCase()} successfully!` });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Failed to save holding: ${err.message}`);
    }
  };

  const handleDeleteHolding = async (holdingId: string) => {
    if (!window.confirm('Are you sure you want to remove this stock holding?')) return;
    try {
      await stocksAPI.deleteHolding(holdingId, currentUserId);
      setBannerNotice({ type: 'success', text: 'Holding removed from portfolio.' });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Failed to delete holding: ${err.message}`);
    }
  };

  const handleConfirmBulkImport = async () => {
    if (!bulkImportText.trim()) {
      alert('Please paste stock holding data.');
      return;
    }

    const lines = bulkImportText.trim().split(/[\r\n]+/);
    const parsed: any[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.toLowerCase().startsWith('symbol')) continue;
      // Split by tab, comma, or multiple spaces
      const parts = line.split(/[,\t]+/).map(p => p.trim());
      if (parts.length >= 3) {
        const symbol = parts[0].toUpperCase();
        let dematAccount = 'Zerodha';
        let qty = 0;
        let avgPrice = 0;

        if (parts.length === 3) {
          // Format: Symbol, Quantity, AvgBuyPrice
          qty = Number(parts[1]);
          avgPrice = Number(parts[2]);
        } else {
          // Format: Symbol, DematAccount, Quantity, AvgBuyPrice
          dematAccount = parts[1] || 'Zerodha';
          qty = Number(parts[2]);
          avgPrice = Number(parts[3]);
        }

        if (symbol && qty > 0 && avgPrice > 0) {
          parsed.push({ symbol, dematAccount, quantity: qty, avgBuyPrice: avgPrice });
        }
      }
    }

    if (parsed.length === 0) {
      alert('No valid stock records found. Please ensure format is: Symbol, DematAccount, Quantity, AvgBuyPrice');
      return;
    }

    try {
      const res = await stocksAPI.bulkImportHoldings({
        userId: currentUserId,
        holdings: parsed,
        replaceExisting: bulkReplaceExisting
      });
      setShowBulkImportModal(false);
      setBulkImportText('');
      setBannerNotice({ type: 'success', text: `Imported ${res.data?.importedCount || parsed.length} holdings into "${currentUserId}" profile (Cloud DB Synced)!` });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Bulk import error: ${err.message}`);
    }
  };

  // ─── FAST MULTI-BROKER BULK DUMP & PARSER (50-100+ STOCKS) ───
  const parseBrokerDump = (rawText: string, preset: string, targetAccount: string) => {
    if (!rawText.trim()) return [];
    const lines = rawText.trim().split(/[\r\n]+/);
    const parsed: Array<{ symbol: string; dematAccount: string; quantity: number; avgBuyPrice: number }> = [];

    const isHeaderLine = (line: string) => {
      const lower = line.toLowerCase();
      return (
        lower.includes('instrument') ||
        lower.includes('scrip name') ||
        lower.includes('stock name') ||
        lower.includes('avg. cost') ||
        lower.includes('avg price') ||
        lower.includes('buy average') ||
        (lower.includes('symbol') && (lower.includes('qty') || lower.includes('quantity') || lower.includes('price'))) ||
        (lower.includes('qty') && lower.includes('ltp')) ||
        (lower.includes('shares') && lower.includes('returns'))
      );
    };

    const cleanNum = (val: string): number => {
      if (!val) return 0;
      const cleaned = val.replace(/[^0-9.]/g, '');
      return Number(cleaned) || 0;
    };

    const cleanTicker = (val: string): string => {
      if (!val) return '';
      let t = val
        .replace(/^"(.*)"$/, '$1')
        .replace(/^(NSE|BSE):/i, '')
        .replace(/-(EQ|BE|SM)$/i, '')
        .replace(/\.(NS|BO)$/i, '')
        .replace(/ Ltd\.?$/i, '')
        .replace(/ Limited$/i, '')
        .trim();
      return t.toUpperCase();
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || isHeaderLine(line)) continue;

      let tokens: string[] = [];
      if (line.includes('\t')) {
        tokens = line.split('\t').map(t => t.trim()).filter(Boolean);
      } else if (line.includes(',')) {
        tokens = line.split(',').map(t => t.trim()).filter(Boolean);
      } else {
        tokens = line.split(/\s{2,}|\s+/).map(t => t.trim()).filter(Boolean);
      }

      if (tokens.length < 2) continue;

      let symbol = '';
      let qty = 0;
      let avgBuy = 0;
      let demat = targetAccount || 'Zerodha';

      if (preset === 'zerodha') {
        // Zerodha Kite / Console: Instrument, Qty., Avg. cost, LTP...
        symbol = cleanTicker(tokens[0]);
        qty = cleanNum(tokens[1]);
        avgBuy = cleanNum(tokens[2]);
        demat = targetAccount || 'Zerodha';
      } else if (preset === 'groww') {
        // Groww: Stock, Shares, Avg. price, Current...
        symbol = cleanTicker(tokens[0]);
        qty = cleanNum(tokens[1]);
        avgBuy = cleanNum(tokens[2]);
        demat = targetAccount || 'Groww';
      } else if (preset === 'angel') {
        // Angel One: Symbol, Quantity, Avg Price, LTP...
        symbol = cleanTicker(tokens[0]);
        qty = cleanNum(tokens[1]);
        avgBuy = cleanNum(tokens[2]);
        demat = targetAccount || 'Angel One';
      } else if (preset === 'upstox') {
        // Upstox: Scrip Name, Quantity, Buy Average, LTP...
        symbol = cleanTicker(tokens[0]);
        qty = cleanNum(tokens[1]);
        avgBuy = cleanNum(tokens[2]);
        demat = targetAccount || 'Upstox';
      } else {
        // Auto / Excel / CSV
        if (tokens.length >= 4 && isNaN(Number(tokens[1].replace(/,/g, '')))) {
          symbol = cleanTicker(tokens[0]);
          demat = tokens[1] || targetAccount;
          qty = cleanNum(tokens[2]);
          avgBuy = cleanNum(tokens[3]);
        } else if (tokens.length >= 3) {
          symbol = cleanTicker(tokens[0]);
          qty = cleanNum(tokens[1]);
          avgBuy = cleanNum(tokens[2]);
        } else if (tokens.length === 2) {
          symbol = cleanTicker(tokens[0]);
          qty = cleanNum(tokens[1]);
        }
      }

      if (symbol && qty > 0 && avgBuy > 0) {
        parsed.push({
          symbol,
          dematAccount: demat,
          quantity: qty,
          avgBuyPrice: avgBuy
        });
      }
    }

    return parsed;
  };

  const handleSelectBrokerPreset = (preset: 'zerodha' | 'groww' | 'angel' | 'upstox' | 'excel' | 'auto') => {
    setSelectedBrokerPreset(preset);
    let targetAcc = bulkDumpAccount;
    if (preset === 'zerodha') targetAcc = 'Zerodha';
    else if (preset === 'groww') targetAcc = 'Groww';
    else if (preset === 'angel') targetAcc = 'Angel One';
    else if (preset === 'upstox') targetAcc = 'Upstox';
    setBulkDumpAccount(targetAcc);

    if (bulkDumpInputText) {
      const parsed = parseBrokerDump(bulkDumpInputText, preset, targetAcc);
      setParsedDumpHoldings(parsed);
    }
  };

  const handleBulkDumpTextChange = (text: string) => {
    setBulkDumpInputText(text);
    const parsed = parseBrokerDump(text, selectedBrokerPreset, bulkDumpAccount);
    setParsedDumpHoldings(parsed);
  };

  const handleExcelFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsExtractingExcel(true);
    setBannerNotice({
      type: 'info',
      text: `⏳ Extracting all fields from "${file.name}"...`
    });

    try {
      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const base64Data = evt.target?.result as string;
          const res = await stocksAPI.parseBrokerExcel({
            fileBase64: base64Data,
            fileName: file.name,
            dematAccount: excelTargetDemat || 'Zerodha'
          });

          if (res.data?.success && Array.isArray(res.data.holdings)) {
            setExcelExtractionResult(res.data);
            setShowExcelPreviewModal(true);
            setBannerNotice({
              type: 'success',
              text: `✅ Extracted ${res.data.totalHoldings} holdings from ${res.data.brokerDetected} Excel! (Total Invested: ₹${res.data.totalInvested?.toLocaleString('en-IN')})`
            });
          } else {
            throw new Error(res.data?.error || 'Failed to parse holdings from Excel file');
          }
        } catch (err: any) {
          console.error('Error parsing Excel:', err);
          alert(`Excel Extraction Error: ${err.message || 'Could not parse Excel contents'}`);
          setBannerNotice({
            type: 'error',
            text: `❌ Extraction failed: ${err.message}`
          });
        } finally {
          setIsExtractingExcel(false);
          e.target.value = '';
        }
      };
      reader.readAsDataURL(file);
    } catch (err: any) {
      setIsExtractingExcel(false);
      alert(`Could not read file: ${err.message}`);
    }
  };

  const handleConfirmExcelImport = async () => {
    if (!excelExtractionResult || !Array.isArray(excelExtractionResult.holdings) || excelExtractionResult.holdings.length === 0) {
      alert('No extracted holdings available to import.');
      return;
    }

    setIsImportingDump(true);
    try {
      const finalHoldings = excelExtractionResult.holdings.map((h: any) => ({
        ...h,
        dematAccount: excelTargetDemat || h.dematAccount || 'Zerodha',
        avgBuyPrice: h.buyPrice || h.avgBuyPrice || 0
      }));

      const res = await stocksAPI.bulkImportHoldings({
        userId: currentUserId,
        holdings: finalHoldings,
        replaceExisting: excelReplaceExisting
      });

      const count = res.data?.importedCount || finalHoldings.length;
      const isCloudSynced = res.data?.firebaseSynced !== false;
      setShowExcelPreviewModal(false);
      setExcelExtractionResult(null);
      setBannerNotice({
        type: 'success',
        text: `🎉 Successfully imported ${count} stocks from ${excelExtractionResult.brokerDetected} Excel into "${currentUserId}" profile (${isCloudSynced ? '☁️ Cloud DB Synced' : 'Local Only'})!`
      });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Import failed: ${err.message}`);
    } finally {
      setIsImportingDump(false);
    }
  };

  const handleRemoveExcelPreviewRow = (idx: number) => {
    if (!excelExtractionResult) return;
    const nextHoldings = excelExtractionResult.holdings.filter((_: any, i: number) => i !== idx);
    const totalInvested = nextHoldings.reduce((sum: number, h: any) => sum + (h.invested || 0), 0);
    const totalCurrentValue = nextHoldings.reduce((sum: number, h: any) => sum + (h.currentValue || 0), 0);
    const totalPnl = totalCurrentValue - totalInvested;
    const totalPnlPercent = totalInvested > 0 ? Math.round((totalPnl / totalInvested) * 10000) / 100 : 0;

    setExcelExtractionResult({
      ...excelExtractionResult,
      totalHoldings: nextHoldings.length,
      totalInvested: Math.round(totalInvested * 100) / 100,
      totalCurrentValue: Math.round(totalCurrentValue * 100) / 100,
      totalPnl: Math.round(totalPnl * 100) / 100,
      totalPnlPercent,
      holdings: nextHoldings
    });
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.name.endsWith('.xlsx') || file.name.endsWith('.xls')) {
      handleExcelFileSelect(e);
      return;
    }
    const reader = new FileReader();
    reader.onload = (evt) => {
      const content = evt.target?.result as string;
      if (content) {
        setBulkDumpInputText(content);
        const parsed = parseBrokerDump(content, selectedBrokerPreset, bulkDumpAccount);
        setParsedDumpHoldings(parsed);
      }
    };
    reader.readAsText(file);
  };

  const handleRemovePreviewHolding = (idx: number) => {
    const updated = parsedDumpHoldings.filter((_, i) => i !== idx);
    setParsedDumpHoldings(updated);
  };

  const handleExecuteBulkDumpImport = async () => {
    if (parsedDumpHoldings.length === 0) {
      alert('No valid stock records detected to import. Please paste or upload your portfolio rows.');
      return;
    }
    setIsImportingDump(true);
    try {
      const res = await stocksAPI.bulkImportHoldings({
        userId: currentUserId,
        holdings: parsedDumpHoldings,
        replaceExisting: bulkDumpReplace
      });
      const totalImported = res.data?.importedCount || parsedDumpHoldings.length;
      setBannerNotice({
        type: 'success',
        text: `🎉 Successfully imported ${totalImported} stocks into ${bulkDumpAccount}! Portfolio updated with live CMP & alert monitoring.`
      });
      setBulkDumpInputText('');
      setParsedDumpHoldings([]);
      setIsBulkDumpOpen(false);
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Bulk dump import failed: ${err.message}`);
    } finally {
      setIsImportingDump(false);
    }
  };

  const handleTogglePortfolioMode = async () => {
    const nextMode = strategyForm.portfolioMode === 'RIGOROUS' ? 'LONG_TERM' : 'RIGOROUS';
    setStrategyForm(prev => ({ ...prev, portfolioMode: nextMode }));
    try {
      await stocksAPI.savePortfolioSettings({
        userId: currentUserId,
        strategySettings: {
          portfolioMode: nextMode
        }
      });
      setBannerNotice({
        type: 'success',
        text: nextMode === 'RIGOROUS' 
          ? '⚡ Switched to Rigorous Mode! Notifying on 2-3% dips and +5% surges until ₹30,000 saturation point.' 
          : '🛡️ Switched to Long-Term Mode! Focused on entry zone accumulation and unconditional advisory exit calls.'
      });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      console.warn('Failed to switch portfolio mode:', err);
    }
  };

  const handleEditStockSaturation = (symbol: string, currentTopSat: number, totalInvested = 0, pos: any = null) => {
    const metrics = getStockCapMetrics(symbol, totalInvested, pos);
    setEditingStockSaturationModal({
      symbol: (symbol || '').toUpperCase().trim(),
      totalInvested: Math.round(totalInvested || 0),
      topCap: currentTopSat > 0 ? currentTopSat : metrics.rawTopCap,
      lowerCap: metrics.rawLowerCap,
      topEnabled: metrics.topSatEnabled,
      lowerEnabled: metrics.lowerSatEnabled
    });
  };

  const handleSaveStockSaturationModal = async () => {
    if (!editingStockSaturationModal) return;
    const { symbol, topCap, lowerCap, topEnabled, lowerEnabled } = editingStockSaturationModal;
    const cleanTop = Math.max(0, Number(topCap) || 0);
    const cleanLower = Math.max(0, Number(lowerCap) || 0);
    try {
      await stocksAPI.setStockSaturation({
        userId: currentUserId,
        symbol,
        saturationAmount: cleanTop,
        lowerSaturationAmount: cleanLower,
        topEnabled,
        lowerEnabled
      });
      setEditingStockSaturationModal(null);
      setBannerNotice({
        type: 'success',
        text: `Updated ${symbol} caps: Top ${topEnabled ? `₹${cleanTop.toLocaleString('en-IN')}` : 'Unlimited (Off)'} | Lower Floor ${lowerEnabled ? `₹${cleanLower.toLocaleString('en-IN')}` : 'Off'}`
      });

      setPortfolioData((prev: any) => {
        if (!prev) return prev;
        const prevSettings = prev.strategySettings || {};
        const nextOverrides = { ...(prevSettings.stockSaturationOverrides || {}) };
        const nextLowerOverrides = { ...(prevSettings.stockLowerSaturationOverrides || {}) };
        const nextModes = { ...(prevSettings.stockSaturationModes || {}) };
        if (cleanTop > 0) nextOverrides[symbol] = cleanTop; else delete nextOverrides[symbol];
        if (cleanLower > 0) nextLowerOverrides[symbol] = cleanLower; else delete nextLowerOverrides[symbol];
        nextModes[symbol] = { topEnabled, lowerEnabled };
        return {
          ...prev,
          strategySettings: {
            ...prevSettings,
            stockSaturationOverrides: nextOverrides,
            stockLowerSaturationOverrides: nextLowerOverrides,
            stockSaturationModes: nextModes
          }
        };
      });

      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert('Failed to update saturation limits: ' + err.message);
    }
  };

  const handleSaveStrategySettings = async () => {
    try {
      await stocksAPI.savePortfolioSettings({
        userId: currentUserId,
        telegram: {
          username: strategyForm.telegramUsername.trim(),
          chatId: strategyForm.telegramChatId.trim()
        },
        whatsapp: {
          phone: strategyForm.whatsappPhone.trim(),
          enabled: strategyForm.enableWhatsapp
        },
        strategySettings: {
          portfolioMode: strategyForm.portfolioMode,
          enableTopSaturation: strategyForm.enableTopSaturation,
          enableLowerSaturation: strategyForm.enableLowerSaturation,
          defaultStockSaturation: Number(strategyForm.defaultStockSaturation) || 30000,
          defaultLowerSaturation: Number(strategyForm.defaultLowerSaturation) || 20000,
          rigorousDipPercent: Number(strategyForm.rigorousDipPercent) || 2.5,
          rigorousProfitPercent: Number(strategyForm.rigorousProfitPercent) || 5.0,
          starCapping: {
            star5: Number(strategyForm.star5) || 100000,
            star4: Number(strategyForm.star4) || 80000,
            star3: Number(strategyForm.star3) || 50000,
            star2: Number(strategyForm.star2) || 30000,
            star1: Number(strategyForm.star1) || 10000,
            unrated: Number(strategyForm.unrated) || 25000
          },
          buyDipThresholdPercent: Number(strategyForm.rigorousDipPercent) || 2.5,
          sellProfitThresholdPercent: Number(strategyForm.rigorousProfitPercent) || 5.0,
          sellOnAdvisoryExit: strategyForm.sellOnAdvisoryExit,
          notificationScope: strategyForm.notificationScope || 'ALL',
          enableTelegram: strategyForm.enableTelegram,
          enableWhatsapp: strategyForm.enableWhatsapp,
          whatsappPhone: strategyForm.whatsappPhone.trim(),
          cooldownHours: Number(strategyForm.cooldownHours) || 6,
          maxDailyAlerts: Number(strategyForm.maxDailyAlerts) || 5
        }
      });
      setShowStrategyModal(false);
      const scopeLabel =
        strategyForm.notificationScope === 'FAVORITES_ONLY'
          ? '⭐ Favorites Only'
          : strategyForm.notificationScope === 'FAVORITES_AND_HOLDINGS'
            ? '💼 Holdings + ⭐ Favorites'
            : strategyForm.notificationScope === 'EXCLUDE_MUTED'
              ? `🔕 All Except Muted (${userExcludedStocks.length})`
              : '📢 All Alerts';
      setBannerNotice({ 
        type: 'success', 
        text: `Strategy & Alerts saved for ${currentUserId}! Scope: ${scopeLabel} | Telegram: ${strategyForm.telegramChatId ? 'Connected' : 'Pending'} | WhatsApp: ${strategyForm.whatsappPhone ? 'Configured' : 'Off'}` 
      });
      await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
    } catch (err: any) {
      alert(`Failed to save settings: ${err.message}`);
    }
  };

  const handleTestTelegramAlert = async () => {
    if (!strategyForm.telegramChatId) {
      alert('Please click "Open Telegram Bot (@all1appbot)" and tap Start first to auto-link your Chat ID!');
      return;
    }
    try {
      setBannerNotice({ type: 'info', text: 'Sending test notification to your Telegram...' });
      const res = await stocksAPI.testTelegramAlert({
        userId: currentUserId,
        chatId: strategyForm.telegramChatId,
        username: strategyForm.telegramUsername
      });
      if (res.data?.success) {
        setBannerNotice({ type: 'success', text: `✅ Live test message sent to Telegram Chat ID ${strategyForm.telegramChatId}!` });
      } else {
        alert(res.data?.error || 'Failed to send test Telegram message.');
      }
    } catch (err: any) {
      alert(`Telegram test failed: ${err.response?.data?.error || err.message}`);
    }
  };

  const handleTestWhatsappAlert = async () => {
    if (!strategyForm.whatsappPhone) {
      alert('Please enter your WhatsApp phone number first.');
      return;
    }
    try {
      setBannerNotice({ type: 'info', text: `Sending test WhatsApp notification via Chrome to ${strategyForm.whatsappPhone}...` });
      const res = await stocksAPI.testWhatsappAlert({
        userId: currentUserId,
        phone: strategyForm.whatsappPhone
      });
      if (res.data?.success) {
        setBannerNotice({ type: 'success', text: `✅ Live test message delivered to WhatsApp ${strategyForm.whatsappPhone}!` });
      } else {
        alert(res.data?.error || 'Failed to send test WhatsApp message.');
      }
    } catch (err: any) {
      alert(`WhatsApp test failed: ${err.response?.data?.error || err.message}`);
    }
  };

  const handleTriggerPersonalAlerts = async () => {
    setIsEvaluatingAlerts(true);
    try {
      const res = await stocksAPI.evaluatePortfolioAlerts({ userId: currentUserId, forceCheck: true });
      if (res.data?.success) {
        const count = res.data.data?.triggeredAlerts?.length || 0;
        const suppressed = res.data.data?.suppressedByScopeCount || 0;
        const scope = res.data.data?.notificationScope || strategyForm.notificationScope || 'ALL';
        const scopeTxt =
          scope === 'FAVORITES_ONLY'
            ? ' (⭐ Favorites Only)'
            : scope === 'FAVORITES_AND_HOLDINGS'
              ? ' (Holdings + ⭐ Favorites)'
              : scope === 'EXCLUDE_MUTED'
                ? ' (🔕 All Except Muted)'
                : '';
        const suppressedNote = suppressed > 0 ? ` • ${suppressed} non-priority alerts filtered out` : '';
        setBannerNotice({
          type: 'success',
          text: `⚡ Evaluated ${currentUserId}${scopeTxt}! ${count} alert(s) dispatched${suppressedNote}.`
        });
        await fetchPortfolioData(true, true);
      await refreshUserList(false, true);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: `Failed to trigger alerts: ${err.message}` });
    } finally {
      setIsEvaluatingAlerts(false);
    }
  };

  const handleAddNewDematAccount = () => {
    const name = prompt('Enter new Demat Account name (e.g. Fortify Demat 1, AngelOne, Upstox):');
    if (!name || !name.trim()) return;
    const cleanName = name.trim();
    const existing = portfolioData?.dematAccounts || [];
    if (existing.includes(cleanName)) {
      alert('This Demat account name already exists.');
      return;
    }
    const updated = [...existing, cleanName];
    stocksAPI.savePortfolioSettings({
      userId: currentUserId,
      dematAccounts: updated
    }).then(() => {
      fetchPortfolioData(true);
      setBannerNotice({ type: 'success', text: `Added Demat Account "${cleanName}"` });
    });
  };

  // 3. Periodic Auto-Refresh for Quotes & Signals (Auto-updates dashboard & user portfolio)
  useEffect(() => {
    if (autoRefreshIntervalSec <= 0) return;
    const interval = setInterval(() => {
      fetchDashboardData(true);
      fetchPortfolioData(true);
    }, autoRefreshIntervalSec * 1000);
    return () => clearInterval(interval);
  }, [autoRefreshIntervalSec, currentUserId]);

  // 4. Force Live Quote Refresh
  const handleForceRefreshQuotes = async () => {
    setIsRefreshingQuotes(true);
    setBannerNotice(null);
    try {
      const res = await stocksAPI.refreshQuotes(true);
      if (res.data?.success) {
        const d = res.data.data;
        const msg = `⚡ Refreshed CMP for ${d.stocksRefreshed} stocks in ${(d.durationMs / 1000).toFixed(1)}s!`;
        setRefresherStatusMsg(msg);
        setBannerNotice({ type: 'success', text: msg });
        await Promise.allSettled([
          fetchDashboardData(true),
          fetchPortfolioData(true)
        ]);
      }
    } catch (err: any) {
      setBannerNotice({
        type: 'error',
        text: `Error refreshing quotes: ${err.response?.data?.message || err.message}`
      });
    } finally {
      setIsRefreshingQuotes(false);
    }
  };

  // 5. WhatsApp extraction trigger (Multi-group via Lists: SOIC 3yr Research & Watchlist model)
  const handleExtractWhatsApp = async (groups?: string[]) => {
    setIsExtractingWhatsApp(true);
    setBannerNotice(null);
    try {
      const res = await stocksAPI.extractWhatsApp(9223, groups);
      if (res.data?.success) {
        const groupsList = (res.data.groupsScraped || []).join(' & ');
        setBannerNotice({
          type: 'success',
          text: `✅ Extracted ${res.data.totalSignalsFound || 0} signals across WhatsApp groups [${groupsList}] (Scanned ${res.data.totalMessagesScanned || 0} messages)!`
        });
        if (res.data.groupsStatus) {
          setWhatsappGroupsStatus(res.data.groupsStatus);
        }
        await fetchDashboardData();
      } else {
        setBannerNotice({
          type: 'error',
          text: `⚠️ WhatsApp extraction notice: ${res.data?.message || res.data?.error || 'No active chat or lists available on port 9223'}`
        });
      }
    } catch (err: any) {
      setBannerNotice({
        type: 'error',
        text: `❌ Extraction failed: ${err.response?.data?.message || err.message}`
      });
    } finally {
      setIsExtractingWhatsApp(false);
    }
  };

  // 6. Google Sheet live extraction trigger
  const handleExtractSheets = async () => {
    setIsExtractingSheets(true);
    setBannerNotice(null);
    try {
      const res = await stocksAPI.extractSheets(9223);
      if (res.data?.success) {
        const tabsStr = Object.entries(res.data.tabsProcessed || {})
          .map(([tab, count]) => `${tab}: ${count}`)
          .join(', ');
        setBannerNotice({
          type: 'success',
          text: `✅ Extracted ${res.data.totalSignalsFound} signals across tabs (${tabsStr}) from "${res.data.sheetTitle}"! Generated ${res.data.insightsGenerated} insights.`
        });
        await fetchDashboardData();
      } else {
        setBannerNotice({
          type: 'error',
          text: `⚠️ Google Sheet extraction: ${res.data?.message || 'Extraction incomplete'}`
        });
      }
    } catch (err: any) {
      setBannerNotice({
        type: 'error',
        text: `❌ Google Sheet extraction failed: ${err.response?.data?.message || err.message}`
      });
    } finally {
      setIsExtractingSheets(false);
    }
  };

  // 7. Immediate CMP Alert Check trigger
  const handleRunAlertCheck = async () => {
    setIsCheckingAlerts(true);
    setBannerNotice(null);
    try {
      const res = await stocksAPI.triggerCheck();
      if (res.data?.success) {
        const count = res.data.triggeredNowCount || 0;
        setBannerNotice({
          type: 'success',
          text: count > 0 
            ? `🚨 CMP Alert Check Complete: Evaluated & grouped ${count} stock alert(s)!`
            : `✅ CMP Alert Check Complete: All active stocks evaluated. ${res.data.notifications?.length || 0} alert(s) on record.`
        });
        await fetchDashboardData();
      }
    } catch (err: any) {
      setBannerNotice({
        type: 'error',
        text: `Error checking CMP alerts: ${err.message}`
      });
    } finally {
      setIsCheckingAlerts(false);
    }
  };

  // 8. Save Telegram Config
  const handleSaveTelegramConfig = async () => {
    setIsSavingTelegram(true);
    setTelegramNotice(null);
    try {
      const res = await stocksAPI.saveTelegramConfig({
        domain: 'stocks',
        channelId: telegramConfig.channelId.trim(),
        topics: {
          high_conviction: telegramConfig.topics.high_conviction ? Number(telegramConfig.topics.high_conviction) : null,
          buy_trades: telegramConfig.topics.buy_trades ? Number(telegramConfig.topics.buy_trades) : null,
          sell_trades: telegramConfig.topics.sell_trades ? Number(telegramConfig.topics.sell_trades) : null,
          daily_insights: telegramConfig.topics.daily_insights ? Number(telegramConfig.topics.daily_insights) : null
        }
      });
      if (res.data?.success) {
        setTelegramNotice('✅ Telegram configuration saved successfully! Alerts will now post to your group and topics.');
      }
    } catch (e: any) {
      setTelegramNotice(`❌ Error saving: ${e.response?.data?.message || e.message}`);
    } finally {
      setIsSavingTelegram(false);
    }
  };

  // 9. Send Test Alert to specific topic
  const handleTestTelegramTopic = async (topicKey: string) => {
    setTestingTopic(topicKey);
    setTelegramNotice(null);
    try {
      const res = await stocksAPI.testTelegramTopic({ topic: topicKey });
      if (res.data?.success) {
        setTelegramNotice(`✅ Test alert sent successfully to topic "${topicKey}"! Check your Telegram group.`);
      } else {
        setTelegramNotice(`⚠️ Could not send test: ${res.data?.error || res.data?.message || 'Check channel ID and bot permissions.'}`);
      }
    } catch (e: any) {
      setTelegramNotice(`❌ Test send failed: ${e.response?.data?.message || e.message}`);
    } finally {
      setTestingTopic(null);
    }
  };

  // 10. Sandbox parsing
  const handleParseSandbox = async () => {
    if (!sandboxText.trim()) return;
    setIsParsingSandbox(true);
    setSandboxFeedback(null);
    try {
      const res = await stocksAPI.parseText({
        text: sandboxText,
        source: 'Manual Sandbox Test',
        saveToDB: true
      });

      if (res.data?.isTradeSignal && res.data?.signals?.length > 0) {
        setSandboxFeedback(`✅ Successfully parsed & saved ${res.data.signals.length} signal(s)!`);
        setSandboxText('');
        await fetchDashboardData();
      } else {
        setSandboxFeedback(`ℹ️ Message parsed but no trade signals recognized: ${res.data?.reason || 'Non-stock text'}`);
      }
    } catch (err: any) {
      setSandboxFeedback(`❌ Error parsing: ${err.message}`);
    } finally {
      setIsParsingSandbox(false);
    }
  };

  // 11. Resolve clarification doubt
  const handleResolveClarification = async (signalId: string) => {
    if (!resolvedTickerInput.trim()) return;
    try {
      const res = await stocksAPI.resolveClarification({
        signalId,
        symbol: resolvedTickerInput.trim().toUpperCase()
      });
      if (res.data?.success) {
        setResolvingId(null);
        setResolvedTickerInput('');
        setBannerNotice({
          type: 'success',
          text: `✅ Signal successfully mapped to ${resolvedTickerInput.toUpperCase()}!`
        });
        await fetchDashboardData();
      }
    } catch (err: any) {
      alert(`Error resolving: ${err.message}`);
    }
  };

  // 12. Filter & Sort signals
  const filteredSignals = signals
    .filter(s => {
      // Search
      const matchesSearch = !searchQuery || 
        s.symbol?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        s.companyName?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        s.source?.toLowerCase().includes(searchQuery.toLowerCase());
      if (!matchesSearch) return false;

      // Primary tab
      if (activeTab === 'buy' && (s.action !== 'BUY' || s.isExitCall || s.action === 'REMOVED_FROM_WATCHLIST')) return false;
      if (activeTab === 'sell' && !(s.action?.includes('SELL') || s.action?.includes('EXIT') || s.isExitCall || s.action === 'REMOVED_FROM_WATCHLIST')) return false;
      if (activeTab === 'actionable' && !(s.status === 'TRIGGERED' || s.status === 'IN_BUY_RANGE')) return false;
      if (activeTab === 'clarifications' && !s.requiresClarification) return false;

      // Sub-filter: Favorites / Watchlist Only
      if (favoritesOnly && !userFavorites.includes(s.symbol?.toUpperCase())) return false;

      // Sub-filter: Star Rating (Only active BUY calls can be high-star rated; exited/expired stocks are excluded)
      const star = Number(s.rating || 0);
      const isExit = s.isExitCall || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(s.action) || s.isExpired;
      if (ratingFilter === '4plus' && (star < 4 || isExit)) return false;
      if (ratingFilter === '3plus' && (star < 3 || isExit)) return false;
      if (ratingFilter === 'sub3' && (star >= 3 || star === 0 || isExit)) return false;

      // Sub-filter: Horizon / Call Type
      if (horizonFilter === 'positional' && s.callType !== 'POSITIONAL') return false;
      if (horizonFilter === 'swing' && s.callType !== 'SWING') return false;
      if (horizonFilter === 'long_term' && s.callType !== 'LONG_TERM') return false;

      // Sub-filter: Source & Group
      const src = s.source?.toLowerCase() || '';
      const waGrp = s.whatsappGroup || s.sourceGroup;
      if (sourceFilter === 'multi_source' && !s.hasMultipleSources) return false;
      if (sourceFilter === 'whatsapp' && !src.includes('whatsapp') && !s.sourcesBreakdown?.some(sb => sb.sourceType === 'whatsapp')) return false;
      if (sourceFilter === 'wa_soic' && waGrp !== 'SOIC' && !src.includes('soic')) return false;
      if (sourceFilter === 'wa_watchlist' && waGrp !== 'Watchlist' && !src.includes('watchlist')) return false;
      if (sourceFilter === 'google_sheets' && !src.includes('sheet') && !s.sourcesBreakdown?.some(sb => sb.sourceType === 'google_sheet')) return false;
      if (sourceFilter === 'sheet_watchlist' && !src.includes('watchlist') && !s.sourcesBreakdown?.some(sb => sb.sourceLabel?.includes('Watchlist'))) return false;
      if (sourceFilter === 'sheet_stocklist' && !src.includes('stock list') && !s.sourcesBreakdown?.some(sb => sb.sourceLabel?.includes('Stock list'))) return false;
      if (sourceFilter === 'telegram' && !src.includes('telegram')) return false;

      // Sub-filter: CMP Status
      if (cmpStatusFilter === 'buy_range' && (s.status !== 'IN_BUY_RANGE' || s.isExpired)) return false;
      if (cmpStatusFilter === 'target_met' && s.status !== 'TRIGGERED' && s.status !== 'TGT1_HIT' && s.status !== 'TGT2_HIT') return false;
      if (cmpStatusFilter === 'near_target') {
        if (s.isExpired) return false;
        const cmp = s.currentCMP;
        const tgt = s.target1 || (s.targets && s.targets[0]) || (['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(s.action) ? (s.entryPrice || s.entryMin) : null);
        if (!cmp || !tgt) return false;
        const dist = ((tgt - cmp) / tgt) * 100;
        if (!(dist > 0 && dist <= 6)) return false;
      }
      if (cmpStatusFilter === 'near_buy') {
        if (s.isExpired || s.action !== 'BUY') return false;
        const cmp = s.currentCMP;
        const ceiling = s.entryMax || s.entryPrice;
        if (!cmp || !ceiling) return false;
        const dist = ((cmp - ceiling) / ceiling) * 100;
        if (!(dist > 0 && dist <= 3.5)) return false;
      }
      if (cmpStatusFilter === 'near' && (s.status !== 'NEAR_BUY_RANGE' && s.status !== 'ABOVE_ENTRY')) return false;
      if (cmpStatusFilter === 'expired' && !s.isExpired && s.status !== 'EXPIRED') return false;

      // Sub-filter: Safe Zone Entry Time Window (< 1h, < 3h, < 5h, < 24h / Today, or Near Target)
      if (safeZoneFilter !== 'all') {
        if (safeZoneFilter === 'near_target') {
          if (s.isExpired) return false;
          const cmp = s.currentCMP;
          const tgt = s.target1 || (s.targets && s.targets[0]) || (['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(s.action) ? (s.entryPrice || s.entryMin) : null);
          if (!cmp || !tgt) return false;
          const dist = ((tgt - cmp) / tgt) * 100;
          if (!(dist > 0 && dist <= 6)) return false;
        } else {
          const isBuy = s.action === 'BUY';
          const isExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(s.action) || s.isExitCall;
          const isSafe = (!s.isExpired && (
            (isBuy && (s.status === 'IN_BUY_RANGE' || (s.entryMax && s.currentCMP && s.currentCMP <= s.entryMax))) ||
            (isExit && (s.status === 'TRIGGERED' || (s.entryPrice && s.currentCMP && s.currentCMP >= s.entryPrice)))
          ));
          if (!isSafe) return false;

          if (safeZoneFilter !== 'safe_all') {
            const crossTs = s.lastCrossedAt || s.lastStatusChangedAt || s.cmpUpdatedAt || s.updatedAt || s.timestamp;
            if (!crossTs) return false;
            const crossAgeHours = (Date.now() - new Date(crossTs).getTime()) / (1000 * 60 * 60);

            if (safeZoneFilter === '1h' && crossAgeHours > 1) return false;
            if (safeZoneFilter === '3h' && crossAgeHours > 3) return false;
            if (safeZoneFilter === '5h' && crossAgeHours > 5) return false;
            if (safeZoneFilter === '24h' && crossAgeHours > 24) return false;
            if (safeZoneFilter === '7d' && crossAgeHours > 24 * 7) return false;
          }
        }
      }

      // Multi-select Fundamental / DVM / Long-Hold / Zone / Star filters
      if (!matchesMultiStockFilters(s.symbol, s)) return false;

      return true;
    })
    .sort((a, b) => {
      // Pin Favorites first on default Rating & Source-of-Truth sorts; allow strict metric ranking otherwise
      if (sortBy === 'rating_desc' || sortBy === 'source_priority') {
        const isFavA = userFavorites.includes(a.symbol?.toUpperCase());
        const isFavB = userFavorites.includes(b.symbol?.toUpperCase());
        if (isFavA && !isFavB) return -1;
        if (!isFavA && isFavB) return 1;
      }

      if (sortBy === 'rating_asc') {
        const starA = Number(a.rating || 0);
        const starB = Number(b.rating || 0);
        if (starA !== starB) return starA - starB;
      }

      if (sortBy === 'heavy_buy_range' || sortBy === 'discount_desc') {
        const getBuyDepth = (sig: StockSignal) => {
          if (sig.isExpired || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(sig.action)) return -999;
          const cap = sig.entryMax || sig.entryPrice || sig.entryMin;
          if (!cap || !sig.currentCMP) return sig.status === 'IN_BUY_RANGE' ? 0 : -998;
          return ((cap - sig.currentCMP) / cap) * 100;
        };
        const diff = getBuyDepth(b) - getBuyDepth(a);
        if (Math.abs(diff) > 0.001) return diff;
        return Number(b.rating || 0) - Number(a.rating || 0);
      }

      if (sortBy === 'selling_range') {
        const getSellProximity = (sig: StockSignal) => {
          if (sig.isExpired) return -999;
          const sigAny = sig as any;
          const isExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(sig.action) || sigAny.isExitCall;
          const tgt = sig.target1 || (sigAny.targets && sigAny.targets[0]) || (isExit ? (sig.entryPrice || sig.entryMin) : null);
          if (sig.status === 'TRIGGERED' || sig.status === 'TGT1_HIT' || sig.status === 'TGT2_HIT') {
            if (tgt && sig.currentCMP) return 1000 + ((sig.currentCMP - tgt) / tgt) * 100;
            return 1000;
          }
          if (!tgt || !sig.currentCMP) return isExit ? 500 : -998;
          return ((sig.currentCMP - tgt) / tgt) * 100;
        };
        const diff = getSellProximity(b) - getSellProximity(a);
        if (Math.abs(diff) > 0.001) return diff;
      }

      const commonIntelDiff = compareCommonIntelSort(sortBy, a.symbol, b.symbol);
      if (commonIntelDiff !== null) {
        if (commonIntelDiff !== 0) return commonIntelDiff;
        return Number(b.rating || 0) - Number(a.rating || 0);
      }

      if (sortBy === 'rating_desc') {
        const isBuyA = a.action === 'BUY';
        const isExitA = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(a.action) || a.isExitCall;
        const inRangeA = !a.isExpired && (
          (isBuyA && (a.status === 'IN_BUY_RANGE' || Boolean(a.entryMax && a.currentCMP && a.currentCMP <= a.entryMax))) ||
          (isExitA && (a.status === 'TRIGGERED' || Boolean(a.entryPrice && a.currentCMP && a.currentCMP >= a.entryPrice)))
        );

        const isBuyB = b.action === 'BUY';
        const isExitB = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(b.action) || b.isExitCall;
        const inRangeB = !b.isExpired && (
          (isBuyB && (b.status === 'IN_BUY_RANGE' || Boolean(b.entryMax && b.currentCMP && b.currentCMP <= b.entryMax))) ||
          (isExitB && (b.status === 'TRIGGERED' || Boolean(b.entryPrice && b.currentCMP && b.currentCMP >= b.entryPrice)))
        );

        if (inRangeA && !inRangeB) return -1;
        if (!inRangeA && inRangeB) return 1;

        if (inRangeA && inRangeB) {
          const starA = Number(a.rating || 0);
          const starB = Number(b.rating || 0);
          if (starB !== starA) return starB - starA;

          const discA = a.entryMax && a.currentCMP ? ((a.entryMax - a.currentCMP) / a.entryMax) : 0;
          const discB = b.entryMax && b.currentCMP ? ((b.entryMax - b.currentCMP) / b.entryMax) : 0;
          return discB - discA;
        }

        const starA = Number(a.rating || 0);
        const starB = Number(b.rating || 0);
        if (starB !== starA) return starB - starA;

        const overA = a.entryMax && a.currentCMP ? ((a.currentCMP - a.entryMax) / a.entryMax) : 999;
        const overB = b.entryMax && b.currentCMP ? ((b.currentCMP - b.entryMax) / b.entryMax) : 999;
        return overA - overB;
      }

      if (sortBy === 'source_priority') {
        const getRank = (sourceStr?: string) => {
          const str = (sourceStr || '').toLowerCase();
          if (str.includes('whatsapp')) return 1;
          if (str.includes('sheet')) return 2;
          if (str.includes('telegram')) return 3;
          return 4;
        };
        const rankA = (a as any).sourcePriority || getRank(a.source);
        const rankB = (b as any).sourcePriority || getRank(b.source);
        if (rankA !== rankB) return rankA - rankB;
        return (Number(b.rating || 0)) - (Number(a.rating || 0));
      }
      if (sortBy === 'day_change_desc') {
        return (b.dayChangePercent || 0) - (a.dayChangePercent || 0);
      }
      if (sortBy === 'day_change_asc') {
        return (a.dayChangePercent || 0) - (b.dayChangePercent || 0);
      }
      if (sortBy === 'symbol_asc') {
        return (a.symbol || '').localeCompare(b.symbol || '');
      }
      if (sortBy === 'level_desc') {
        const priceA = a.entryPrice || a.entryMax || a.entryMin || 0;
        const priceB = b.entryPrice || b.entryMax || b.entryMin || 0;
        return priceB - priceA;
      }
      return 0;
    });

  // Ordered stock list for Prev/Next & Swipe inside Stock Research modal (strictly follows active filters & sorting)
  const intelNavList = (() => {
    const items: Array<{ symbol: string; companyName?: string }> = [];
    const seen = new Set<string>();
    if (activeTab === 'portfolio') {
      const holdings = getFilteredSortedPortfolioHoldings();
      for (const h of holdings) {
        const sym = String(h?.symbol || '').toUpperCase().trim();
        if (!sym || seen.has(sym)) continue;
        seen.add(sym);
        const pos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => (p.symbol || '').toUpperCase() === sym);
        items.push({ symbol: sym, companyName: pos?.companyName || h.companyName || sym });
      }
    } else {
      for (const sig of filteredSignals) {
        const sym = String(sig?.symbol || '').toUpperCase().trim();
        if (!sym || seen.has(sym)) continue;
        seen.add(sym);
        items.push({ symbol: sym, companyName: sig.companyName || sym });
      }
    }
    return items;
  })();

  const currentIntelIndex = selectedIntelSymbol
    ? intelNavList.findIndex(item => item.symbol === selectedIntelSymbol)
    : -1;
  const prevIntelItem = currentIntelIndex > 0 ? intelNavList[currentIntelIndex - 1] : null;
  const nextIntelItem = currentIntelIndex >= 0 && currentIntelIndex < intelNavList.length - 1
    ? intelNavList[currentIntelIndex + 1]
    : null;

  const navigateToIntelItem = (item: { symbol: string; companyName?: string } | null) => {
    if (!item) return;
    openStockIntel(item.symbol, item.companyName, 'replace');
  };

  const handleModalTouchStart = (e: React.TouchEvent) => {
    if (!e.touches || e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    // Let horizontally scrollable tables inside the modal scroll normally without triggering stock swipe
    const scrollParent = target?.closest('table, [data-swipe-ignore="true"]') as HTMLElement | null;
    const wrapper = scrollParent?.parentElement;
    const isScrollableBox = Boolean(wrapper && wrapper.scrollWidth > wrapper.clientWidth + 6);
    swipeTouchRef.current = {
      startX: e.touches[0].clientX,
      startY: e.touches[0].clientY,
      ignore: isScrollableBox,
      isHorizontal: false
    };
  };

  const handleModalTouchMove = (e: React.TouchEvent) => {
    const st = swipeTouchRef.current;
    if (!st || st.ignore || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - st.startX;
    const dy = e.touches[0].clientY - st.startY;
    if (!st.isHorizontal && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      st.isHorizontal = true;
    }
    if (st.isHorizontal) {
      // Dampen drag preview cleanly (-45px .. +45px) and prevent navigating past list ends
      const canPrev = Boolean(prevIntelItem);
      const canNext = Boolean(nextIntelItem);
      if ((dx > 0 && !canPrev) || (dx < 0 && !canNext)) {
        setSwipeOffsetX(Math.max(-18, Math.min(18, dx * 0.15)));
      } else {
        setSwipeOffsetX(Math.max(-52, Math.min(52, dx * 0.35)));
      }
    }
  };

  const handleModalTouchEnd = (e: React.TouchEvent) => {
    const st = swipeTouchRef.current;
    swipeTouchRef.current = null;
    setSwipeOffsetX(0);
    if (!st || st.ignore || !e.changedTouches || e.changedTouches.length === 0) return;
    const dx = e.changedTouches[0].clientX - st.startX;
    const dy = e.changedTouches[0].clientY - st.startY;
    if (Math.abs(dx) >= 58 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      if (dx < 0 && nextIntelItem) {
        navigateToIntelItem(nextIntelItem);
      } else if (dx > 0 && prevIntelItem) {
        navigateToIntelItem(prevIntelItem);
      }
    }
  };

  useEffect(() => {
    if (!selectedIntelSymbol) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowRight' && nextIntelItem) {
        e.preventDefault();
        navigateToIntelItem(nextIntelItem);
      } else if (e.key === 'ArrowLeft' && prevIntelItem) {
        e.preventDefault();
        navigateToIntelItem(prevIntelItem);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeStockIntel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedIntelSymbol, prevIntelItem, nextIntelItem]);

  // Derived metrics
  const totalSignals = signals.length;
  const actionableBuys = signals.filter(s => s.action === 'BUY' && s.status === 'IN_BUY_RANGE' && !s.isExpired).length;
  const exitsTriggered = signals.filter(s => s.status === 'TRIGGERED' || s.status === 'TGT1_HIT' || s.status === 'TGT2_HIT').length;
  const nearTargetCount = signals.filter(s => {
    if (s.isExpired) return false;
    const cmp = s.currentCMP;
    const tgt = s.target1 || (s.targets && s.targets[0]) || (['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(s.action) ? (s.entryPrice || s.entryMin) : null);
    if (!cmp || !tgt) return false;
    const dist = ((tgt - cmp) / tgt) * 100;
    return dist > 0 && dist <= 6;
  }).length;
  const nearBuyCount = signals.filter(s => {
    if (s.isExpired || s.action !== 'BUY') return false;
    const cmp = s.currentCMP;
    const ceiling = s.entryMax || s.entryPrice;
    if (!cmp || !ceiling) return false;
    const dist = ((cmp - ceiling) / ceiling) * 100;
    return dist > 0 && dist <= 3.5;
  }).length;
  const expiredBuys = signals.filter(s => s.isExpired || s.status === 'EXPIRED').length;
  const highConvictionCount = signals.filter(s => Number(s.rating || 0) >= 4 && !s.isExpired).length;
  const safeZoneCount = signals.filter(s => {
    const isBuy = s.action === 'BUY';
    const isExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(s.action) || s.isExitCall;
    return (!s.isExpired && (
      (isBuy && (s.status === 'IN_BUY_RANGE' || (s.entryMax && s.currentCMP && s.currentCMP <= s.entryMax))) ||
      (isExit && (s.status === 'TRIGGERED' || (s.entryPrice && s.currentCMP && s.currentCMP >= s.entryPrice)))
    ));
  }).length;
  const pendingDoubts = clarifications.length;
  const alertCount = notifications.length;

  // Helper to format alert descriptions cleanly Line-by-Line without raw markdown clutter
  const renderFormattedAlertMessage = (notif: StockNotification) => {
    const rawMsg = notif.message || '';
    const cleanMsg = rawMsg.replace(/[*_~`]/g, '').trim();

    // Split by newlines or bullets
    const rawSegments = cleanMsg
      .split(/\n|•/)
      .map(s => s.trim())
      .filter(s => s.length > 0);

    const detailRows: { key: string; value: string; isHighlight?: boolean }[] = [];
    let summarySentence = '';

    rawSegments.forEach((segment) => {
      const colonIdx = segment.indexOf(':');
      if (colonIdx > 0 && colonIdx < 35) {
        const key = segment.slice(0, colonIdx).trim();
        const val = segment.slice(colonIdx + 1).trim();
        const isCMP = /cmp/i.test(key);
        const isCeiling = /ceiling|level|target/i.test(key);
        detailRows.push({ key, value: val, isHighlight: isCMP || isCeiling });
      } else if (!summarySentence && segment.length > 5) {
        summarySentence = segment;
      } else {
        detailRows.push({ key: 'Status', value: segment });
      }
    });

    return (
      <div className="alert-card-details">
        {summarySentence && (
          <div className="alert-detail-summary">
            📌 {summarySentence}
          </div>
        )}
        <div className="alert-detail-rows">
          {detailRows.map((row, idx) => (
            <div key={idx} className={`alert-detail-row ${row.isHighlight ? 'highlight-row' : ''}`}>
              <span className="alert-row-key">• {row.key}:</span>
              <span className="alert-row-val">{row.value}</span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const getEffectiveSourcesBreakdown = (entity: StockSignal | BestInsight | null): SourceBreakdownItem[] => {
    if (!entity) return [];
    if (Array.isArray(entity.sourcesBreakdown) && entity.sourcesBreakdown.length > 0) {
      return entity.sourcesBreakdown;
    }
    const fallbackSig: any = (entity as BestInsight).signal || entity;
    const rawSource = fallbackSig.source || entity.source || 'Advisory';
    const isWA = Boolean(fallbackSig.isSourceOfTruth || rawSource.toLowerCase().includes('whatsapp'));
    const isSheet = rawSource.toLowerCase().includes('sheet');
    return [{
      id: fallbackSig.id || entity.symbol,
      symbol: entity.symbol,
      companyName: entity.companyName,
      source: rawSource,
      sourceLabel: isWA ? 'WhatsApp (Source of Truth)' : rawSource,
      sourceType: isWA ? 'whatsapp' : isSheet ? 'google_sheet' : 'telegram',
      action: fallbackSig.action || entity.action || 'BUY',
      price: fallbackSig.entryPrice || fallbackSig.entryMax || (entity as BestInsight).targetLevel || (entity as BestInsight).buyUpto || null,
      rating: fallbackSig.rating ?? entity.rating ?? null,
      status: fallbackSig.status || ((entity as BestInsight).type === 'ACTIONABLE_EXIT' ? 'TRIGGERED' : 'ACTIVE'),
      statusReason: fallbackSig.statusReason || (entity as BestInsight).reason || null,
      isExpired: Boolean(fallbackSig.isExpired || (entity as BestInsight).isExpiredBuy),
      isSourceOfTruth: isWA,
      timestamp: fallbackSig.timestamp,
      sender: fallbackSig.sender,
      rawHeader: fallbackSig.rawHeader || null,
      rawText: fallbackSig.rawText || (entity as BestInsight).reason,
      sheetUrl: fallbackSig.sheetUrl || null,
      sheetTab: fallbackSig.sheetTab || null,
      sheetRow: fallbackSig.sheetRow || null
    }];
  };

  const getSourceRefButtonLabel = (entity: StockSignal | BestInsight): string => {
    const breakdown = getEffectiveSourcesBreakdown(entity);
    if (breakdown.length > 1) {
      return `🔀 View Sources (${breakdown.length})`;
    }
    const first = breakdown[0];
    if (first?.isSourceOfTruth || first?.sourceType === 'whatsapp') {
      return '💬 View Sources (1)';
    }
    if (first?.sourceType === 'google_sheet' || (entity.source || '').toLowerCase().includes('sheet')) {
      return '📊 View Sources (1)';
    }
    return '📄 View Sources (1)';
  };

  const getMatchingSheetSnapshot = (sourceItem: SourceBreakdownItem): SheetSnapshotItem | null => {
    const src = (sourceItem.source || sourceItem.sheetTab || '').toLowerCase();
    if (src.includes('stock list') && sheetSnapshots?.stock_list?.dataUrl) {
      return sheetSnapshots.stock_list;
    }
    if (sheetSnapshots?.watchlist?.dataUrl) {
      return sheetSnapshots.watchlist;
    }
    if (sheetSnapshots?.stock_list?.dataUrl) {
      return sheetSnapshots.stock_list;
    }
    return null;
  };

  const openSignalSourcesBySymbol = (sym: string) => {
    const cleanSym = sym.toUpperCase().trim();
    const match = signals.find(s => s.symbol.toUpperCase() === cleanSym);
    if (match) {
      setSelectedStockForSources(match);
    }
  };

  const sortedNotifications = sortByTimestampDesc(notifications);

  const normalizeWaGroupName = (item: WhatsAppFeedItem) =>
    String(item.chatTitle || item.source || 'WhatsApp')
      .replace(/^WhatsApp:\s*/i, '')
      .trim() || 'WhatsApp';

  const waGroupCounts = new Map<string, number>();
  const waSendersSet = new Set<string>();
  const waSymbolsSet = new Set<string>();

  whatsappFeed.forEach((m) => {
    const grp = normalizeWaGroupName(m);
    waGroupCounts.set(grp, (waGroupCounts.get(grp) || 0) + 1);
    if (m.sender) waSendersSet.add(m.sender.trim());
    (m.matchedSymbols || []).forEach(sym => sym && waSymbolsSet.add(sym.toUpperCase()));
  });

  const waDynamicGroups = Array.from(waGroupCounts.entries())
    .sort((a, b) => {
      const priority = (name: string) =>
        name.toLowerCase().includes('soic') ? 3 : name.toLowerCase().includes('watchlist') ? 2 : 1;
      const diff = priority(b[0]) - priority(a[0]);
      return diff !== 0 ? diff : b[1] - a[1];
    });

  const waUniqueSenders = Array.from(waSendersSet).sort();
  const waUniqueSymbols = Array.from(waSymbolsSet).sort();

  const handleSubmitManualForward = async () => {
    if (!manualForwardText.trim()) return;
    setIsSubmittingForward(true);
    try {
      const res = await stocksAPI.ingestTelegramText({
        text: manualForwardText.trim(),
        group: manualForwardGroup,
        sender: currentUserId || 'Manual Forward',
        topicName: 'Forward'
      });
      if (res.data?.success) {
        setManualForwardText('');
        setShowManualForwardBox(false);
        setBannerNotice({
          type: 'success',
          text: res.data.message || 'Forwarded message ingested & added to WhatsApp feed!'
        });
        await fetchDashboardData(true);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: `Ingest failed: ${err.response?.data?.error || err.message}` });
    } finally {
      setIsSubmittingForward(false);
    }
  };

  const handleDeleteWhatsAppMessage = async (msg: WhatsAppFeedItem) => {
    setDeletingWaId(msg.id);
    try {
      await stocksAPI.deleteWhatsAppMessage(msg.id, {
        text: msg.text,
        chatTitle: msg.chatTitle || msg.source,
        timestamp: msg.timestamp
      });
      setWhatsappFeed(prev => prev.filter(m => m.id !== msg.id));
      setBannerNotice({
        type: 'success',
        text: `🗑️ Deleted message from ${normalizeWaGroupName(msg)}.`
      });
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: `Failed to delete message: ${err.response?.data?.error || err.message}` });
    } finally {
      setDeletingWaId(null);
    }
  };

  const handleScanWhatsAppDuplicates = async () => {
    setShowDuplicatesReview(true);
    setIsLoadingDups(true);
    try {
      const res = await stocksAPI.getWhatsAppDuplicates();
      if (res.data?.success && res.data.data) {
        const rep = res.data.data;
        setDupReport(rep);
        const preChecked: Record<string, boolean> = {};
        (rep.duplicateGroups || []).forEach((g: any) => {
          (g.duplicates || []).forEach((d: any) => {
            if (d?.id) preChecked[d.id] = true;
          });
        });
        setSelectedDupIds(preChecked);
      }
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: `Duplicate scan failed: ${err.response?.data?.error || err.message}` });
    } finally {
      setIsLoadingDups(false);
    }
  };

  const handleDeleteSelectedDuplicates = async () => {
    const idsToDelete = Object.keys(selectedDupIds).filter(id => selectedDupIds[id]);
    if (idsToDelete.length === 0) {
      alert('Select at least one duplicate or wrong message to delete.');
      return;
    }
    setIsDeletingBulkDups(true);
    try {
      const res = await stocksAPI.deleteWhatsAppMessagesBulk(idsToDelete);
      const count = res.data?.data?.deletedCount ?? idsToDelete.length;
      const deletedSet = new Set(idsToDelete);
      setWhatsappFeed(prev => prev.filter(m => !deletedSet.has(m.id)));
      setBannerNotice({
        type: 'success',
        text: `🧹 Deleted ${count} selected duplicate / wrong WhatsApp message(s).`
      });
      await handleScanWhatsAppDuplicates();
    } catch (err: any) {
      setBannerNotice({ type: 'error', text: `Bulk delete failed: ${err.response?.data?.error || err.message}` });
    } finally {
      setIsDeletingBulkDups(false);
    }
  };

  const filteredWhatsappFeed = whatsappFeed.filter((item) => {
    const grp = normalizeWaGroupName(item);
    if (whatsappGroupFilter !== 'all' && grp !== whatsappGroupFilter) return false;

    const txtLower = (item.text || '').toLowerCase();
    const actUpper = String(item.action || '').toUpperCase();
    const isBuyCall = actUpper === 'BUY' || actUpper === 'REINITIATE' || /\b(buy upto|buy zone|fresh buy|re-?initiate)\b/i.test(txtLower);
    const isExitCall = actUpper.includes('EXIT') || actUpper.includes('SELL') || /\b(stock to sell|full exit|complete exit|partial exit|removed from watchlist)\b/i.test(txtLower);
    const isWatchlistMsg = grp.toLowerCase().includes('watchlist') || /\b(india watchlist|global watchlist|conviction\s*[-–:])\b/i.test(txtLower);

    if (whatsappTypeFilter === 'signals' && !item.isTradeSignal) return false;
    if (whatsappTypeFilter === 'buy' && !isBuyCall) return false;
    if (whatsappTypeFilter === 'exit' && !isExitCall) return false;
    if (whatsappTypeFilter === 'watchlist' && !isWatchlistMsg) return false;
    if (whatsappTypeFilter === 'chat' && item.isTradeSignal) return false;

    if (whatsappSenderFilter !== 'all' && (item.sender || '').trim() !== whatsappSenderFilter) return false;
    if (whatsappSymbolFilter !== 'all' && !(item.matchedSymbols || []).map(s => s.toUpperCase()).includes(whatsappSymbolFilter)) return false;

    if (whatsappTimeFilter !== 'all') {
      const ts = new Date(item.timestamp || 0).getTime();
      if (!ts) return false;
      const ageHours = (Date.now() - ts) / (1000 * 60 * 60);
      if (whatsappTimeFilter === '24h' && ageHours > 24) return false;
      if (whatsappTimeFilter === '7d' && ageHours > 24 * 7) return false;
      if (whatsappTimeFilter === '30d' && ageHours > 24 * 30) return false;
    }

    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      txtLower.includes(q) ||
      (item.sender || '').toLowerCase().includes(q) ||
      grp.toLowerCase().includes(q) ||
      (item.matchedSymbols || []).some(s => s.toLowerCase().includes(q))
    );
  });

  return (
    <div className="equity-page">
      {/* 1. Header with Prioritized Mobile Actions */}
      <div className="equity-header">
        <div>
          <h1>📊 Equity Insights Hub</h1>
          <p className="equity-subtitle">
            Multi-engine recommendation aggregator with live CMP market tracking &amp; automated Telegram topic notifications.
          </p>
        </div>
        
        {/* Prioritized Action Bar: Core buttons prominent, secondary collapsible */}
        <div className="header-actions">
          {/* Quick Access: My Portfolio & Alerts */}
          <button 
            className="btn-primary"
            style={{ backgroundColor: '#4f46e5', display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700, boxShadow: '0 2px 4px rgba(79, 70, 229, 0.25)' }}
            onClick={navigateToPortfolio}
            title="Open your personal stock portfolio, conviction star-capping rules, and Telegram dip/profit alerts"
          >
            <span>💼 My Portfolio</span>
            <span style={{ fontSize: '11px', background: 'rgba(255,255,255,0.25)', padding: '1px 6px', borderRadius: '10px' }}>
              {portfolioData?.holdings?.length || 0}
            </span>
          </button>

          {/* Quick Access: Attach Zerodha Excel (Always visible on all tabs & mobile) */}
          <label 
            className="btn-outline btn-excel-attach-header"
            style={{ 
              borderColor: '#0284c7', 
              color: '#0284c7', 
              display: 'inline-flex', 
              alignItems: 'center', 
              gap: '6px', 
              fontWeight: 700, 
              background: '#f0f9ff',
              cursor: isExtractingExcel ? 'wait' : 'pointer',
              padding: '8px 14px',
              borderRadius: '6px',
              fontSize: '13px'
            }}
            title="Attach Zerodha/Broker Excel file (.xlsx, .xls, .csv) to automatically extract and preview all fields"
          >
            <span>{isExtractingExcel ? '⏳ Extracting...' : '📊 Attach Zerodha Excel'}</span>
            <input
              type="file"
              accept=".xlsx, .xls, .csv"
              style={{ display: 'none' }}
              onChange={handleExcelFileSelect}
              disabled={isExtractingExcel}
            />
          </label>

          {/* Priority 1: Force Refresh CMP */}
          <button 
            className="btn-primary"
            style={{ backgroundColor: '#2563eb' }}
            onClick={handleForceRefreshQuotes}
            disabled={isRefreshingQuotes}
            title="Fetch latest CMP quotes from Yahoo/NSE for all stocks"
          >
            {isRefreshingQuotes ? '⚡ Refreshing...' : '⚡ Refresh CMP'}
          </button>

          {/* Priority 2: Telegram Topics Settings */}
          <button 
            className="btn-outline"
            style={{ 
              borderColor: telegramConfig.channelId ? '#2563eb' : '#d97706',
              color: telegramConfig.channelId ? '#1d4ed8' : '#b45309',
              fontWeight: 600
            }}
            onClick={() => setShowTelegramModal(true)}
          >
            📱 Telegram {telegramConfig.channelId ? '✅' : '⚠️'}
          </button>

          {/* Priority 3: Extract Google Sheet */}
          <button 
            className="btn-success"
            style={{ backgroundColor: '#0284c7' }}
            onClick={handleExtractSheets}
            disabled={isExtractingSheets}
          >
            {isExtractingSheets ? '⏳ Extracting...' : '📊 Sheets (9223)'}
          </button>

          {/* Priority 3b: WhatsApp 2-Groups Scrape Status & Trigger */}
          <button 
            className="btn-success"
            style={{ backgroundColor: '#059669', display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}
            onClick={() => setShowWhatsAppStatusModal(true)}
            title="Inspect WhatsApp scrape status & last sync for both groups (SOIC 3yr Research & Watchlist model)"
          >
            <span>💬 WA (2 Groups)</span>
            {isExtractingWhatsApp ? (
              <span>⏳</span>
            ) : (
              <span style={{ fontSize: '10px', background: 'rgba(255,255,255,0.25)', padding: '1px 5px', borderRadius: '10px' }}>
                Last Scrape
              </span>
            )}
          </button>

          {/* Priority 3c: Multi-Website Stock Research Sites */}
          <button
            className="btn-outline"
            style={{ borderColor: '#6366f1', color: '#4338ca', fontWeight: 600 }}
            onClick={() => setShowWebsitesModal(true)}
            title="View & manage Screener, Tijori, Trendlyne, Tickertape & custom research websites"
          >
            🌐 Research Sites ({researchWebsites.filter(w => w.enabled !== false).length || 6})
          </button>

          {/* Priority 4: Expandable More Tools */}
          <button 
            className="btn-outline"
            style={{ fontWeight: 600 }}
            onClick={() => setShowMoreActions(!showMoreActions)}
          >
            {showMoreActions ? '✕ Less Tools' : '⚙️ More Tools ▾'}
          </button>

          {/* Collapsible Tools Drawer */}
          {showMoreActions && (
            <div className="more-actions-drawer">
              <button 
                className="btn-primary"
                style={{ backgroundColor: '#dc2626', fontSize: '12px', padding: '8px 12px' }}
                onClick={handleRunAlertCheck}
                disabled={isCheckingAlerts}
              >
                {isCheckingAlerts ? '⏳ Evaluating CMP...' : '🔔 Run Alert Check'}
              </button>
              <button 
                className="btn-success"
                style={{ fontSize: '12px', padding: '8px 12px', backgroundColor: '#059669' }}
                onClick={() => setShowWhatsAppStatusModal(true)}
              >
                💬 View WA 2-Group Scrape Status
              </button>
              <button 
                className="btn-success"
                style={{ fontSize: '12px', padding: '8px 12px' }}
                onClick={() => handleExtractWhatsApp()}
                disabled={isExtractingWhatsApp}
              >
                {isExtractingWhatsApp ? '⏳ Extracting...' : '⚡ Sync Both WA Groups (Port 9223)'}
              </button>
              <button 
                className="btn-primary"
                style={{ fontSize: '12px', padding: '8px 12px' }}
                onClick={() => setShowSandbox(!showSandbox)}
              >
                {showSandbox ? '✕ Close Sandbox' : '➕ Test / Add Signal'}
              </button>
            </div>
          )}
        </div>
      </div>

      

      {/* 2.0 Offline Static Backup & Browser Caching Notice Banner */}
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

      {/* 2.1 Live Data Refreshed Small Top Label */}
      {liveUpdatedNotice && (
        <div className="live-data-label-row">
          <span className="live-data-small-label">
            <span className="live-dot"></span>
            <span>Live Data Refreshed ({liveUpdatedNotice.count} calls • {liveUpdatedNotice.time})</span>
            <button 
              className="btn-dismiss-small-label"
              onClick={() => setLiveUpdatedNotice(null)}
              title="Dismiss"
            >
              ✕
            </button>
          </span>
        </div>
      )}

      {/* 2. Global Banner Notification */}
      {bannerNotice && (
        <div style={{
          padding: '12px 18px',
          borderRadius: '8px',
          marginBottom: '16px',
          backgroundColor: bannerNotice.type === 'success' ? '#dcfce7' : bannerNotice.type === 'info' ? '#e0f2fe' : bannerNotice.type === 'warning' ? '#fef3c7' : '#fee2e2',
          color: bannerNotice.type === 'success' ? '#15803d' : bannerNotice.type === 'info' ? '#0369a1' : bannerNotice.type === 'warning' ? '#92400e' : '#b91c1c',
          fontWeight: 500
        }}>
          {bannerNotice.text}
        </div>
      )}

      {/* 3. Real-Time Triggered Stock Alerts (Top Priority for Mobile Traders) */}
      {notifications.length > 0 && (
        <div className="alerts-section">
          <div className="alerts-header">
            <div className="alerts-title">
              <span>🚨 Live Actionable Alerts (CMP in Range / Target Met)</span>
              <span className="alerts-count-badge">{notifications.length}</span>
            </div>
            <button 
              className="btn-outline" 
              style={{ fontSize: '12px', padding: '4px 10px', background: '#fff' }}
              onClick={() => setActiveTab('alerts')}
            >
              View All
            </button>
          </div>
          <div className="alerts-grid">
            {sortedNotifications.slice(0, 4).map((notif) => {
              const isBuy = notif.type === 'BUY_ZONE_ENTERED' || notif.type === 'SHEET_NEW_ENTRY' || notif.type === 'SHEET_UPDATE' || (notif.type === 'WHATSAPP_ADVISORY' && notif.action === 'BUY');
              const badgeLabel =
                notif.type === 'WHATSAPP_ADVISORY' ? '💬 WA CALL' :
                notif.type === 'SHEET_NEW_ENTRY' ? '📊 NEW SHEET' :
                notif.type === 'SHEET_UPDATE' ? '📊 SHEET EDIT' :
                isBuy ? '🟢 BUY ZONE' : '🎯 TARGET MET';
              return (
                <div key={notif.id} className={`alert-card ${isBuy ? 'buy_zone' : ''}`}>
                  <div className="alert-card-top">
                    <div>
                      <span className="alert-card-sym">{notif.symbol}</span>
                      <span style={{ fontSize: '12px', color: '#6b7280', marginLeft: '6px' }}>
                        {notif.companyName}
                      </span>
                    </div>
                    <span className={`alert-card-badge ${isBuy ? 'buy' : 'exit'}`}>
                      {badgeLabel}
                    </span>
                  </div>
                  <div className="alert-card-prices">
                    <span>Target Level: <strong>₹{notif.level || (notif as any).entryMax || '-'}</strong></span>
                    <span style={{ color: isBuy ? '#16a34a' : '#dc2626', fontWeight: 700 }}>
                      Live CMP: ₹{notif.currentCMP || '-'}
                    </span>
                  </div>
                  {renderFormattedAlertMessage(notif)}
                  <div className="alert-card-footer">
                    <span>{notif.source || 'Advisory'} • {new Date(notif.timestamp).toLocaleString('en-IN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                    <span className="telegram-sent-tag">
                      📱 Latest-First Sync
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 4. Live Market Stream Bar */}
      <div className="stream-bar">
        <div className="stream-indicator">
          <span className="pulse-dot"></span>
          <span>Live Market Stream: Active (NSE)</span>
          <span style={{ fontSize: '12px', fontWeight: 400, color: '#64748b' }}>
            • Synced: {lastRefreshedAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>
          {refresherStatusMsg && (
            <span className="refresher-status-pill">{refresherStatusMsg}</span>
          )}
        </div>
        <div className="stream-controls">
          <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>Auto-refresh:</span>
          <select 
            value={autoRefreshIntervalSec} 
            onChange={(e) => setAutoRefreshIntervalSec(Number(e.target.value))}
            className="filter-select"
            style={{ padding: '4px 8px', fontSize: '12px' }}
          >
            <option value={10}>Every 10s</option>
            <option value={15}>Every 15s (Default - Prioritized)</option>
            <option value={30}>Every 30s</option>
            <option value={60}>Every 1m</option>
            <option value={0}>Off</option>
          </select>
        </div>
      </div>

      

            {/* 4b. Automation & Master Scheduler Banner */}
      <div className="scheduler-banner">
        <div className="scheduler-left">
          <div className="scheduler-badge-row">
            <span className="status-pill active">
              <span className="pulse-dot"></span>
              {isSchedulerToggling || schedulerState?._syncing
                ? 'Scheduler: SYNCING'
                : 'Scheduler: ALWAYS ACTIVE'}
            </span>
            <span className={`status-pill ${isOldData ? 'old' : 'live'}`}>
              {isOldData ? '📦 Old Data' : '🟢 Live Market Data'}
            </span>
            <span className="scheduler-tag">⚡ CMP: 15s Prioritized (9AM–3:30PM)</span>
            <span className="scheduler-tag">⭐ Tier: Portfolio + 3–5★</span>
            <span className="scheduler-tag">💬 WA: 3m (9223)</span>
            <span className="scheduler-tag">📊 Sheets: 5m (9223)</span>
            <span className="scheduler-tag tg-tag">📱 TG Fallback: 24/7</span>
          </div>
          <div className="scheduler-subtitle">
            Always-on 24/7 background worker ({schedulerState?.environment || 'Cloud/Oracle'}). High-speed 15s live CMP streaming for portfolio holdings and 3–5★ convictions during market hours. Full catalog sweeps every 1 minute.
          </div>
        </div>
        <div className="scheduler-actions">
          <button
            className="btn-outline"
            style={{ fontSize: '11px', padding: '5px 12px', background: '#ecfdf5', borderColor: '#10b981', color: '#065f46', fontWeight: 600 }}
            onClick={handleTriggerSyncNow}
            disabled={isSchedulerToggling}
            title="Trigger immediate CMP quote refresher and evaluate all portfolio alerts"
          >
            {isSchedulerToggling ? '⏳ Syncing...' : '⚡ Sync Now'}
          </button>
          <button
            className="btn-outline"
            style={{ fontSize: '11px', padding: '5px 10px', background: '#fff' }}
            onClick={() => stocksAPI.triggerSchedulerWhatsApp().then(() => fetchDashboardData(true))}
            title="Scan WhatsApp on Chrome 9223 right now"
          >
            💬 WA Now
          </button>
          <button
            className="btn-outline"
            style={{ fontSize: '11px', padding: '5px 10px', background: '#fff' }}
            onClick={() => stocksAPI.triggerSchedulerSheets().then(() => fetchDashboardData(true))}
            title="Scan Google Sheets on Chrome 9223 right now"
          >
            📊 Sheets Now
          </button>
        </div>
      </div>

      {/* 5. Metric Cards (Clean 2x2 Grid on Mobile) */}
      <div className="metrics-grid">
        <div className="metric-card">
          <div className="metric-label">
            Total Signals {isOldData && <span className="badge-old-pill">Old Data</span>}
          </div>
          <div className="metric-value">{totalSignals}</div>
          <div className="metric-sub">Sheet (73) + WhatsApp + Sandbox</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">⭐ High-Conviction</div>
          <div className="metric-value" style={{ color: '#d97706' }}>{highConvictionCount}</div>
          <div className="metric-sub">4★–5★ top rated calls</div>
        </div>
        <div 
          className="metric-card"
          style={{ cursor: 'pointer', borderColor: cmpStatusFilter === 'buy_range' ? '#16a34a' : undefined }}
          onClick={() => setCmpStatusFilter(cmpStatusFilter === 'buy_range' ? 'all' : 'buy_range')}
          title="Click to filter In Buy Range"
        >
          <div className="metric-label">🟢 Buys In Range</div>
          <div className="metric-value" style={{ color: '#16a34a' }}>{actionableBuys}</div>
          <div className="metric-sub">CMP &lt;= Recommended ceiling</div>
        </div>
        <div 
          className="metric-card"
          style={{ cursor: 'pointer', borderColor: cmpStatusFilter === 'near_target' ? '#0284c7' : undefined, background: cmpStatusFilter === 'near_target' ? '#f0f9ff' : undefined }}
          onClick={() => setCmpStatusFilter(cmpStatusFilter === 'near_target' ? 'all' : 'near_target')}
          title="Click to filter Near Target / Exit calls (< 6% away)"
        >
          <div className="metric-label">👀 Near Target / Exit</div>
          <div className="metric-value" style={{ color: '#0284c7' }}>{nearTargetCount}</div>
          <div className="metric-sub">Within 6% of Target / Exit</div>
        </div>
        <div 
          className="metric-card"
          style={{ cursor: 'pointer', borderColor: cmpStatusFilter === 'target_met' ? '#dc2626' : undefined }}
          onClick={() => setCmpStatusFilter(cmpStatusFilter === 'target_met' ? 'all' : 'target_met')}
          title="Click to filter Target Met / Exits"
        >
          <div className="metric-label">🎯 Exits Reached</div>
          <div className="metric-value" style={{ color: '#dc2626' }}>{exitsTriggered}</div>
          <div className="metric-sub">CMP &gt;= Target / Exit level</div>
        </div>
        <div className="metric-card" style={expiredBuys > 0 ? { border: '1px solid #fca5a5', background: '#fff5f5' } : {}}>
          <div className="metric-label">⛔ Buys Expired</div>
          <div className="metric-value" style={{ color: '#be123c' }}>{expiredBuys}</div>
          <div className="metric-sub">WhatsApp Exit active</div>
        </div>
      </div>

      

      {/* 6. Telegram Topics Settings Modal */}
      {showTelegramModal && (
        <div className="modal-overlay" onClick={() => setShowTelegramModal(false)}>
          <div className="telegram-modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="telegram-modal-header">
              <h2>📱 Telegram Dedicated Channel &amp; Topics Routing</h2>
              <button className="modal-close-btn" onClick={() => setShowTelegramModal(false)}>✕</button>
            </div>

            <div className="telegram-tip-box">
              <strong>💡 Telegram Channel vs. Group Recommendation:</strong><br />
              In the Telegram Bot API, <strong>Forum Topics</strong> (separate tabs for Buy Trades, Sell Trades, etc.) are only supported in a <strong>Telegram Supergroup with Topics turned ON</strong>.<br />
              <strong>Best Practice:</strong> Create a Telegram Group, enable <em>Topics</em> in Group Settings, and set Member Permissions so <em>Only Admins can send messages</em>. This gives you the clean, noise-free broadcast experience of a Channel with the organization of Topic tabs!
            </div>

            <div style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontWeight: 600, fontSize: '13px', marginBottom: '6px' }}>
                Telegram Supergroup / Channel ID:
              </label>
              <input 
                type="text"
                placeholder="e.g. -1002345678901 or @my_stock_alerts"
                value={telegramConfig.channelId}
                onChange={(e) => setTelegramConfig({ ...telegramConfig, channelId: e.target.value })}
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '14px',
                  boxSizing: 'border-box'
                }}
              />
              <span style={{ fontSize: '11px', color: '#64748b', marginTop: '4px', display: 'block' }}>
                Stock alerts to <code>@dealshubglobal</code> are permanently blocked to prevent channel mixing.
              </span>
            </div>

            <h4 style={{ margin: '16px 0 10px 0', fontSize: '14px', color: '#1e293b' }}>
              🎯 Topic Thread Routing (Enter Telegram <code>message_thread_id</code>):
            </h4>

            {/* Topic 1: 4-5 Star Trades */}
            <div className="topic-row">
              <div className="topic-row-info">
                <div className="topic-row-title">⭐ 4★–5★ High Conviction Trades</div>
                <div className="topic-row-desc">Top rated advisory calls in buying range</div>
              </div>
              <div className="topic-row-actions">
                <input 
                  type="text"
                  placeholder="Thread ID (e.g. 2)"
                  value={telegramConfig.topics.high_conviction}
                  onChange={(e) => setTelegramConfig({
                    ...telegramConfig,
                    topics: { ...telegramConfig.topics, high_conviction: e.target.value }
                  })}
                  className="topic-input"
                />
                <button 
                  className="btn-test-topic"
                  onClick={() => handleTestTelegramTopic('high_conviction')}
                  disabled={testingTopic === 'high_conviction' || !telegramConfig.channelId}
                >
                  {testingTopic === 'high_conviction' ? 'Sending...' : '🧪 Test'}
                </button>
              </div>
            </div>

            {/* Topic 2: Buy Trades */}
            <div className="topic-row">
              <div className="topic-row-info">
                <div className="topic-row-title">🟢 Buy Trades (2★–3★ &amp; General Buys)</div>
                <div className="topic-row-desc">Fresh buying opportunities in range</div>
              </div>
              <div className="topic-row-actions">
                <input 
                  type="text"
                  placeholder="Thread ID (e.g. 3)"
                  value={telegramConfig.topics.buy_trades}
                  onChange={(e) => setTelegramConfig({
                    ...telegramConfig,
                    topics: { ...telegramConfig.topics, buy_trades: e.target.value }
                  })}
                  className="topic-input"
                />
                <button 
                  className="btn-test-topic"
                  onClick={() => handleTestTelegramTopic('buy_trades')}
                  disabled={testingTopic === 'buy_trades' || !telegramConfig.channelId}
                >
                  {testingTopic === 'buy_trades' ? 'Sending...' : '🧪 Test'}
                </button>
              </div>
            </div>

            {/* Topic 3: Sell Trades */}
            <div className="topic-row">
              <div className="topic-row-info">
                <div className="topic-row-title">🎯 Sell Trades &amp; Target Exits</div>
                <div className="topic-row-desc">Stocks hitting target levels or stop-losses</div>
              </div>
              <div className="topic-row-actions">
                <input 
                  type="text"
                  placeholder="Thread ID (e.g. 4)"
                  value={telegramConfig.topics.sell_trades}
                  onChange={(e) => setTelegramConfig({
                    ...telegramConfig,
                    topics: { ...telegramConfig.topics, sell_trades: e.target.value }
                  })}
                  className="topic-input"
                />
                <button 
                  className="btn-test-topic"
                  onClick={() => handleTestTelegramTopic('sell_trades')}
                  disabled={testingTopic === 'sell_trades' || !telegramConfig.channelId}
                >
                  {testingTopic === 'sell_trades' ? 'Sending...' : '🧪 Test'}
                </button>
              </div>
            </div>

            {/* Topic 4: Daily Insights */}
            <div className="topic-row">
              <div className="topic-row-info">
                <div className="topic-row-title">📊 Daily Insights &amp; Market Movers</div>
                <div className="topic-row-desc">Ranked digests &amp; consensus summaries</div>
              </div>
              <div className="topic-row-actions">
                <input 
                  type="text"
                  placeholder="Thread ID (e.g. 5)"
                  value={telegramConfig.topics.daily_insights}
                  onChange={(e) => setTelegramConfig({
                    ...telegramConfig,
                    topics: { ...telegramConfig.topics, daily_insights: e.target.value }
                  })}
                  className="topic-input"
                />
                <button 
                  className="btn-test-topic"
                  onClick={() => handleTestTelegramTopic('daily_insights')}
                  disabled={testingTopic === 'daily_insights' || !telegramConfig.channelId}
                >
                  {testingTopic === 'daily_insights' ? 'Sending...' : '🧪 Test'}
                </button>
              </div>
            </div>

            {telegramNotice && (
              <div style={{
                padding: '10px 14px',
                borderRadius: '6px',
                marginTop: '12px',
                fontSize: '13px',
                backgroundColor: telegramNotice.includes('✅') ? '#dcfce7' : '#fee2e2',
                color: telegramNotice.includes('✅') ? '#15803d' : '#b91c1c'
              }}>
                {telegramNotice}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '20px' }}>
              <button 
                className="btn-outline" 
                onClick={() => setShowTelegramModal(false)}
              >
                Cancel
              </button>
              <button 
                className="btn-primary"
                onClick={handleSaveTelegramConfig}
                disabled={isSavingTelegram}
              >
                {isSavingTelegram ? 'Saving...' : '💾 Save Telegram Configuration'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Best Insights Highlights Shelf */}
      {insights.length > 0 && (
        <div className="insights-shelf">
          <div className="shelf-title">
            <span>🚀 Best Equity Insights (Ranked by Multi-Engine Consensus &amp; CMP)</span>
            <span style={{ fontSize: '12px', fontWeight: 400, color: '#94a3b8', marginLeft: 'auto' }}>
              Showing {Math.min(insights.length, 6)} highest-conviction calls
            </span>
          </div>
          <div className="insights-grid">
            {insights.slice(0, 6).map((item, idx) => {
              const cardTypeClass = item.type === 'ACTIONABLE_EXIT' ? 'exit' : item.type === 'CONSENSUS' ? 'consensus' : 'buy';
              const actionLabel = item.type === 'ACTIONABLE_EXIT' 
                ? 'TARGET / EXIT MET' 
                : item.type === 'BUY_OPPORTUNITY' 
                  ? 'BUY IN RANGE' 
                  : `CONSENSUS: ${item.action || 'CALL'}`;

              const targetPrice = item.targetLevel || item.buyUpto;
              const hasCMP = item.currentCMP !== null && item.currentCMP !== undefined;

              return (
                <div key={idx} className={`insight-item-card ${cardTypeClass}`}>
                  <div className="insight-card-header">
                    <div>
                      <span className="insight-symbol">{item.symbol}</span>
                      <span style={{ display: 'block', fontSize: '11px', color: '#94a3b8' }}>
                        {item.companyName}
                      </span>
                    </div>
                    <span className={`insight-tag ${item.isExpiredBuy ? 'exit' : cardTypeClass}`}>
                      {item.isExpiredBuy ? '⛔ BUY EXPIRED' : actionLabel}
                    </span>
                  </div>

                  <div className="insight-prices" style={{ alignItems: 'baseline', marginTop: '8px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      <span className="insight-target-label">
                        {item.action === 'BUY' ? 'Buy Upto' : 'Target / Exit'}
                      </span>
                      <span style={{ fontSize: '16px', fontWeight: 700, color: '#fff' }}>
                        {targetPrice ? `₹${targetPrice}` : 'Market / Multiple'}
                      </span>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', marginLeft: 'auto', textAlign: 'right' }}>
                      <span className="insight-target-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '4px' }}>
                        <span className="pulse-dot" style={{ width: '6px', height: '6px', backgroundColor: '#22c55e', display: 'inline-block' }}></span>
                        Live CMP
                      </span>
                      <div className="insight-cmp-badge">
                        {hasCMP ? (
                          <>
                            ₹{item.currentCMP}
                            {item.dayChangePercent !== null && item.dayChangePercent !== undefined && (
                              <span style={{ 
                                fontSize: '11px', 
                                marginLeft: '4px',
                                color: item.dayChangePercent >= 0 ? '#4ade80' : '#f87171' 
                              }}>
                                ({item.dayChangePercent >= 0 ? '+' : ''}{item.dayChangePercent}%)
                              </span>
                            )}
                          </>
                        ) : (
                          'Fetching quote...'
                        )}
                      </div>
                      {item.signal?.cmpUpdatedAt && (
                        <span style={{ fontSize: '10px', color: '#94a3b8', marginTop: '2px', display: 'block' }}>
                          Updated {new Date(item.signal.cmpUpdatedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="insight-reason" style={{ marginTop: '8px', lineHeight: 1.4 }}>
                    {item.rating ? `⭐ Rating ${item.rating} • ` : ''}{item.reason}
                  </div>

                  <div className="insight-footer-meta">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      {item.source?.toLowerCase().includes('whatsapp') ? (
                        <span className="source-of-truth-pill" style={{ padding: '2px 6px', fontSize: '10px' }}>
                          🟢 WhatsApp (Source of Truth)
                        </span>
                      ) : (
                        <span>Source: {item.source || 'Advisory'}</span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="btn-sources-badge"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedStockForSources(item);
                      }}
                      title="View source reference & proof (WhatsApp message / Google Sheet screenshot)"
                    >
                      {getSourceRefButtonLabel(item)}
                    </button>
                    {item.type === 'ACTIONABLE_EXIT' && <span style={{ color: '#f87171', fontWeight: 600 }}>🚨 Exit Alert Sent</span>}
                    {item.type === 'BUY_OPPORTUNITY' && <span style={{ color: '#4ade80', fontWeight: 600 }}>🚀 In Buy Range</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 8. Clarification Alert Banner */}
      {clarifications.length > 0 && (
        <div className="clarification-banner">
          <div className="clarification-text">
            ⚠️ <span className="clarification-count">{clarifications.length} Stock Signal(s)</span> have unmapped tickers (e.g. {clarifications.map(c => `"${c.companyName}"`).slice(0, 2).join(', ')}). You can resolve them on Telegram or directly below.
          </div>
          {activeTab === 'clarifications' ? (
            <button 
              className="btn-primary"
              style={{ backgroundColor: '#059669', borderColor: '#059669', color: '#fff', fontWeight: 700, padding: '7px 14px' }}
              onClick={() => setActiveTab('all')}
            >
              ← Back to Normal View (All Signals)
            </button>
          ) : (
            <button 
              className="btn-outline"
              style={{ borderColor: '#d97706', color: '#b45309' }}
              onClick={() => setActiveTab('clarifications')}
            >
              Review Clarifications
            </button>
          )}
        </div>
      )}

      {/* 9. Primary Tab Bar & Search (Fully Responsive across Desktop, Tablet & Mobile) */}
      <div className="filter-bar responsive-nav-container">
        {/* Mobile Quick View Header with Instant Jump Dropdown */}
        <div className="mobile-view-selector-header">
          <div className="mobile-active-view-info">
            <span className="mobile-view-tag">VIEW</span>
            <span className="mobile-view-title">
              {activeTab === 'all' && `📊 All Signals (${signals.length})`}
              {activeTab === 'portfolio' && `💼 Portfolio (${portfolioData?.holdings?.length || 0})`}
              {activeTab === 'whatsapp' && `💬 WhatsApp (${whatsappFeed.length})`}
              {activeTab === 'actionable' && `⚡ Actionable (${actionableBuys + exitsTriggered})`}
              {activeTab === 'buy' && `🟢 Buy Calls`}
              {activeTab === 'sell' && `🔴 Sell / Exits`}
              {activeTab === 'alerts' && `🚨 Live Alerts (${notifications.length})`}
              {activeTab === 'clarifications' && `⚠️ Needs Resolution (${clarifications.length})`}
            </span>
          </div>
          <select 
            className="mobile-view-dropdown"
            value={activeTab}
            onChange={(e) => {
              const tab = e.target.value as any;
              if (tab === 'portfolio') {
                navigateToPortfolio();
              } else {
                setActiveTab(tab);
              }
            }}
            aria-label="Select View"
          >
            <optgroup label="Main Hubs">
              <option value="all">📊 All Signals ({signals.length})</option>
              <option value="portfolio">💼 My Portfolio &amp; Alerts ({portfolioData?.holdings?.length || 0})</option>
              <option value="whatsapp">💬 WhatsApp Feed ({whatsappFeed.length})</option>
            </optgroup>
            <optgroup label="Action Filters">
              <option value="actionable">⚡ Actionable CMP ({actionableBuys + exitsTriggered})</option>
              <option value="buy">🟢 Buy Calls Only</option>
              <option value="sell">🔴 Sell / Exits Only</option>
              {notifications.length > 0 && (
                <option value="alerts">🚨 Alerts ({notifications.length})</option>
              )}
              {clarifications.length > 0 && (
                <option value="clarifications">⚠️ Needs Resolution ({clarifications.length})</option>
              )}
            </optgroup>
          </select>
        </div>

        {/* 2-Row Grouped Touch Grid on Mobile / Flexible Tab Bar on Desktop */}
        <div className="responsive-tabs-wrapper">
          {/* Row 1: Primary Hubs */}
          <div className="tabs-row hubs-row">
            <button 
              type="button"
              className={`tab-btn hub-btn ${activeTab === 'all' ? 'active' : ''}`}
              onClick={() => setActiveTab('all')}
            >
              <span className="tab-icon">📊</span>
              <span className="tab-text-full">All Signals</span>
              <span className="tab-text-short">Signals</span>
              <span className="tab-count-badge">({signals.length})</span>
            </button>
            <button 
              type="button"
              className={`tab-btn hub-btn portfolio-hub-btn ${activeTab === 'portfolio' ? 'active' : ''}`}
              onClick={navigateToPortfolio}
            >
              <span className="tab-icon">💼</span>
              <span className="tab-text-full">Portfolio &amp; Alerts</span>
              <span className="tab-text-short">Portfolio</span>
              <span className="tab-count-badge">({portfolioData?.holdings?.length || 0})</span>
            </button>
            <button 
              type="button"
              className={`tab-btn hub-btn whatsapp-hub-btn ${activeTab === 'whatsapp' ? 'active' : ''}`}
              onClick={() => setActiveTab('whatsapp')}
            >
              <span className="tab-icon">💬</span>
              <span className="tab-text-full">WhatsApp Feed</span>
              <span className="tab-text-short">WhatsApp</span>
              <span className="tab-count-badge">({whatsappFeed.length})</span>
            </button>
          </div>

          {/* Row 2: Action Filters */}
          <div className="tabs-row filters-row">
            <button 
              type="button"
              className={`tab-btn filter-btn actionable-filter-btn ${activeTab === 'actionable' ? 'active' : ''}`}
              onClick={() => setActiveTab('actionable')}
            >
              <span className="tab-icon">⚡</span>
              <span className="tab-text-full">Actionable CMP</span>
              <span className="tab-text-short">Action</span>
              <span className="tab-count-badge">({actionableBuys + exitsTriggered})</span>
            </button>
            <button 
              type="button"
              className={`tab-btn filter-btn buy-filter-btn ${activeTab === 'buy' ? 'active' : ''}`}
              onClick={() => setActiveTab('buy')}
            >
              <span className="tab-icon">🟢</span>
              <span className="tab-text-full">Buy Calls</span>
              <span className="tab-text-short">Buys</span>
            </button>
            <button 
              type="button"
              className={`tab-btn filter-btn sell-filter-btn ${activeTab === 'sell' ? 'active' : ''}`}
              onClick={() => setActiveTab('sell')}
            >
              <span className="tab-icon">🔴</span>
              <span className="tab-text-full">Sell / Exits</span>
              <span className="tab-text-short">Exits</span>
            </button>
            {notifications.length > 0 && (
              <button 
                type="button"
                className={`tab-btn filter-btn alert-filter-btn ${activeTab === 'alerts' ? 'active' : ''}`}
                onClick={() => setActiveTab('alerts')}
              >
                <span className="tab-icon">🚨</span>
                <span className="tab-text-full">Live Alerts</span>
                <span className="tab-text-short">Alerts</span>
                <span className="tab-count-badge">({notifications.length})</span>
              </button>
            )}
            {clarifications.length > 0 && (
              <button 
                type="button"
                className={`tab-btn filter-btn clarify-filter-btn ${activeTab === 'clarifications' ? 'active' : ''}`}
                onClick={() => setActiveTab(activeTab === 'clarifications' ? 'all' : 'clarifications')}
                title={activeTab === 'clarifications' ? 'Click to return to Normal View' : 'Review unmapped ticker clarifications'}
              >
                <span className="tab-icon">⚠️</span>
                <span className="tab-text-full">{activeTab === 'clarifications' ? '✕ Close' : `Needs Resolution (${clarifications.length})`}</span>
                <span className="tab-text-short">{activeTab === 'clarifications' ? '✕ Close' : `Resolve (${clarifications.length})`}</span>
              </button>
            )}
          </div>
        </div>

        {/* Search Bar (Responsive full-width on mobile, neat inline on desktop) */}
        <div className="search-bar-wrapper">
          <span className="search-prefix-icon">🔍</span>
          <input 
            type="text" 
            placeholder="Search symbol, company or source..." 
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="search-input-responsive"
          />
          {searchQuery && (
            <button 
              type="button"
              className="search-clear-btn" 
              onClick={() => setSearchQuery('')}
              title="Clear search"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {/* 10. Sub-Filters and Sorting Toolbar (Only active for Signal views) */}
      {['all', 'actionable', 'buy', 'sell', 'clarifications'].includes(activeTab) && (
        <div className="subfilter-toolbar">
        {/* Star Rating Chips (Horizontally scrollable on mobile) */}
        <div className="subfilter-group">
          <span className="subfilter-label">Rating:</span>
          <div className="subfilter-chips-container">
            <button 
              className={`filter-chip ${ratingFilter === 'all' ? 'active' : ''}`}
              onClick={() => setRatingFilter('all')}
            >
              All
            </button>
            <button 
              className={`filter-chip rating-4plus ${ratingFilter === '4plus' ? 'active' : ''}`}
              onClick={() => setRatingFilter('4plus')}
            >
              ⭐ 4★–5★ ({highConvictionCount})
            </button>
            <button 
              className={`filter-chip ${ratingFilter === '3plus' ? 'active' : ''}`}
              onClick={() => setRatingFilter('3plus')}
            >
              ⭐ 3★+
            </button>
            <button 
              className={`filter-chip ${ratingFilter === 'sub3' ? 'active' : ''}`}
              onClick={() => setRatingFilter('sub3')}
            >
              ⭐ 1★–2★
            </button>
            <button 
              className={`filter-chip favorite-watchlist-chip ${favoritesOnly ? 'active' : ''}`}
              onClick={() => setFavoritesOnly(!favoritesOnly)}
              title="Show only your preferred Watchlist Favorites"
            >
              ⭐ Favorites ({userFavorites.length})
            </button>
            <button
              type="button"
              className={`filter-chip ${multiGrowthFilter.includes('high') ? 'active' : ''}`}
              style={multiGrowthFilter.includes('high') ? { background: '#dcfce7', color: '#15803d', borderColor: '#86efac', fontWeight: 700 } : undefined}
              onClick={() => toggleMultiFilterValue(setMultiGrowthFilter, 'high')}
              title="Quick toggle: Strong Growth stocks"
            >
              🚀 Strong Grw
            </button>
            <button
              type="button"
              className={`filter-chip multi-filter-trigger-btn ${showMultiFilterDrawer || activeMultiFilterCount > 0 ? 'active' : ''}`}
              onClick={() => setShowMultiFilterDrawer(prev => !prev)}
              title="Multi-select filters for Strong Growth, Durability, Valuation, Momentum, MF Buying & Favorites"
            >
              🎛️ Multi-Filters{activeMultiFilterCount > 0 ? ` (${activeMultiFilterCount})` : ''} {showMultiFilterDrawer ? '▴' : '▾'}
            </button>
          </div>
        </div>

        {/* Horizon, Source, CMP Status, and Sort Controls (Responsive 2x2 grid on mobile) */}
        <div className="subfilter-group" style={{ flex: 1, justifyContent: 'flex-end' }}>
          <div className="subfilter-selects-grid">
            {/* Horizon Dropdown */}
            <select 
              value={horizonFilter} 
              onChange={(e) => setHorizonFilter(e.target.value as any)}
              className="filter-select"
              title="Filter by Investment Horizon"
            >
              <option value="all">🌐 All Horizons</option>
              <option value="long_term">🏛️ Long Term Core (Watchlist)</option>
              <option value="positional">⏳ Positional / Multi-Month</option>
              <option value="swing">⚡ Short Term / Swing</option>
            </select>

            {/* Source Dropdown with Source of Truth Hierarchy */}
            <select 
              value={sourceFilter} 
              onChange={(e) => setSourceFilter(e.target.value as any)}
              className="filter-select"
              title="Filter by Advisory Source (WhatsApp = 1st Priority / Source of Truth)"
            >
              <option value="all">📂 All Advisory Sources</option>
              <option value="multi_source">🔀 Multi-Source (Both WA &amp; Sheet)</option>
              <option value="whatsapp">👑 WhatsApp: All Monitored Groups</option>
              <option value="wa_soic">&nbsp;&nbsp;├─ ⚡ WhatsApp: SOIC (Trade / Swing Calls)</option>
              <option value="wa_watchlist">&nbsp;&nbsp;└─ 📋 WhatsApp: Watchlist (Long-Term Conviction)</option>
              <option value="google_sheets">📑 2nd Priority: Google Sheets (All)</option>
              <option value="sheet_watchlist">&nbsp;&nbsp;├─ Google Sheet: Watchlist</option>
              <option value="sheet_stocklist">&nbsp;&nbsp;└─ Google Sheet: Stock list</option>
              <option value="telegram">✈️ 3rd Priority: Telegram Ingestion</option>
            </select>

            {/* CMP Status Dropdown */}
            <select 
              value={cmpStatusFilter} 
              onChange={(e) => setCmpStatusFilter(e.target.value as any)}
              className="filter-select"
              title="Filter by CMP Target Status"
            >
              <option value="all">🎯 All Statuses</option>
              <option value="near_target">🎯 Near Target / Exit (&lt; 6% away) ({nearTargetCount})</option>
              <option value="target_met">🏆 Target Met / Exits Reached ({exitsTriggered})</option>
              <option value="buy_range">🟢 In Buy Range ({actionableBuys})</option>
              <option value="near_buy">🟡 Near Buy Zone (&lt; 3.5%) ({nearBuyCount})</option>
              <option value="expired">⛔ Expired Buys (WhatsApp Exit) ({expiredBuys})</option>
            </select>

            {/* Safe Zone Time-Window Cross Filter */}
            <select
              value={safeZoneFilter}
              onChange={(e) => setSafeZoneFilter(e.target.value as any)}
              className="filter-select"
              style={{
                fontWeight: 700,
                borderColor: safeZoneFilter !== 'all' ? '#10b981' : undefined,
                background: safeZoneFilter !== 'all' ? '#ecfdf5' : undefined,
                color: safeZoneFilter !== 'all' ? '#047857' : undefined
              }}
              title="Filter by Safe Zone Entry Timing (Matches Notification Alerts)"
            >
              <option value="all">⚡ Safe Zone (All Times)</option>
              <option value="1h">⚡ Crossed &lt; 1 hour ago</option>
              <option value="3h">⚡ Crossed &lt; 3 hours ago</option>
              <option value="5h">⚡ Crossed &lt; 5 hours ago</option>
              <option value="24h">⚡ Crossed Today (&lt; 24h)</option>
              <option value="7d">⚡ Crossed &lt; 7 days (This Week)</option>
              <option value="near_target">🎯 Near Target (&lt; 6% to Exit)</option>
              <option value="safe_all">🟢 All in Safe Zone ({safeZoneCount})</option>
            </select>

            {/* Categorized Multi-Sort Dropdown (Most Used -> Fundamentals) */}
            {renderCategorizedSortDropdown('signals', sortBy, setSortBy)}
          </div>

          {/* View Mode Switcher (Card vs Table) */}
          <div className="view-mode-toggle">
            <button 
              className={`view-mode-btn ${viewMode === 'cards' ? 'active' : ''}`}
              onClick={() => handleSetViewMode('cards')}
              title="Cards View (Best on Mobile)"
            >
              📱 Cards
            </button>
            <button 
              className={`view-mode-btn ${viewMode === 'table' ? 'active' : ''}`}
              onClick={() => handleSetViewMode('table')}
              title="Table View (Best on Desktop)"
            >
              📋 Table
            </button>
          </div>
        </div>
      </div>
      )}
      {['all', 'actionable', 'buy', 'sell', 'clarifications'].includes(activeTab) && renderMultiFilterPanel()}

      

      {/* 11. Sandbox Drawer */}
      {showSandbox && (
        <div className="sandbox-drawer">
          <h3 style={{ margin: '0 0 10px 0', fontSize: '16px' }}>📝 Live Signal Ingestion Sandbox</h3>
          <p style={{ margin: '0 0 12px 0', fontSize: '13px', color: '#64748b' }}>
            Paste any unstructured trade advisory message. The parser isolates the calls, fetches live CMP, stores them, and checks alert conditions.
          </p>
          <textarea
            className="sandbox-textarea"
            placeholder="Paste raw stock message here, e.g.:&#10;Stocks to sell:&#10;Hind zinc&#10;Sell above 575&#10;&#10;New stocks:&#10;Neuland labs&#10;Rating 2&#10;Buy upto 22500"
            value={sandboxText}
            onChange={(e) => setSandboxText(e.target.value)}
          />
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              className="btn-primary"
              onClick={handleParseSandbox}
              disabled={isParsingSandbox || !sandboxText.trim()}
            >
              {isParsingSandbox ? 'Analyzing...' : 'Parse & Save to Database'}
            </button>
            {sandboxFeedback && (
              <span style={{ fontSize: '14px', fontWeight: 500 }}>{sandboxFeedback}</span>
            )}
          </div>
        </div>
      )}

      {/* 12. Alerts Tab View (Strictly Latest First) */}
      {activeTab === 'alerts' ? (
        <div className="signals-container" style={{ padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '8px' }}>
            <h3 style={{ margin: 0, fontSize: '16px' }}>🚨 All Real-Time Dispatched Alerts (Latest First)</h3>
            <span style={{ fontSize: '12px', color: '#64748b' }}>Sorted descending by timestamp</span>
          </div>
          <div className="alerts-grid">
            {sortedNotifications.map((notif) => {
              const isBuy = notif.type === 'BUY_ZONE_ENTERED' || notif.type === 'SHEET_NEW_ENTRY' || notif.type === 'SHEET_UPDATE' || (notif.type === 'WHATSAPP_ADVISORY' && notif.action === 'BUY');
              const badgeLabel =
                notif.type === 'WHATSAPP_ADVISORY' ? '💬 WA CALL' :
                notif.type === 'SHEET_NEW_ENTRY' ? '📊 NEW SHEET' :
                notif.type === 'SHEET_UPDATE' ? '📊 SHEET EDIT' :
                isBuy ? '🟢 BUY ZONE' : '🎯 TARGET MET';
              return (
                <div key={notif.id} className={`alert-card ${isBuy ? 'buy_zone' : ''}`}>
                  <div className="alert-card-top">
                    <div>
                      <span className="alert-card-sym">{notif.symbol}</span>
                      <span style={{ fontSize: '12px', color: '#6b7280', marginLeft: '6px' }}>
                        {notif.companyName}
                      </span>
                    </div>
                    <span className={`alert-card-badge ${isBuy ? 'buy' : 'exit'}`}>
                      {badgeLabel}
                    </span>
                  </div>
                  <div className="alert-card-prices">
                    <span>Target Level: <strong>₹{notif.level || (notif as any).entryMax || '-'}</strong></span>
                    <span style={{ color: isBuy ? '#16a34a' : '#dc2626', fontWeight: 700 }}>
                      Live CMP: ₹{notif.currentCMP || '-'}
                    </span>
                  </div>
                  {renderFormattedAlertMessage(notif)}
                  <div className="alert-card-footer">
                    <span>{notif.source || 'Advisory'} • {new Date(notif.timestamp).toLocaleString('en-IN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                    <button
                      type="button"
                      className="btn-sources-badge"
                      onClick={() => openSignalSourcesBySymbol(notif.symbol)}
                    >
                      📄 View Source
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : activeTab === 'whatsapp' ? (
        /* 12b. Dedicated Multi-Group WhatsApp & Telegram Forward Feed (Descending Timestamp - Latest First) */
        <div className="signals-container" style={{ padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '16px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span>💬 WhatsApp &amp; Forwarded Messages Hub</span>
                <span style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: telegramIngestionInfo?.isPolling || telegramIngestionInfo?.stats?.mode === 'delegated_to_deals_bot' ? '#dcfce7' : '#fef3c7',
                  color: telegramIngestionInfo?.isPolling || telegramIngestionInfo?.stats?.mode === 'delegated_to_deals_bot' ? '#166534' : '#92400e',
                  border: `1px solid ${telegramIngestionInfo?.isPolling || telegramIngestionInfo?.stats?.mode === 'delegated_to_deals_bot' ? '#86efac' : '#fcd34d'}`
                }}>
                  {telegramIngestionInfo?.isPolling
                    ? '📨 Telegram Forward (Topic 6): Live'
                    : telegramIngestionInfo?.stats?.mode === 'delegated_to_deals_bot'
                      ? '📨 Telegram Forward (Deals Bot): Live'
                      : '📨 Telegram Forward: Fallback Ready'}
                </span>
              </h3>
              <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                Deduplicated archive across all monitored WhatsApp chats &amp; Telegram Forwarded messages ({whatsappFeed.length} unique message{whatsappFeed.length === 1 ? '' : 's'}).
              </div>
            </div>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-outline"
                style={{ fontSize: '12px', padding: '5px 10px', borderColor: showDuplicatesReview ? '#d97706' : '#f59e0b', color: '#92400e', background: showDuplicatesReview ? '#fef3c7' : '#fffbeb', fontWeight: 600 }}
                onClick={() => showDuplicatesReview ? setShowDuplicatesReview(false) : handleScanWhatsAppDuplicates()}
                title="Scan for duplicate, cross-posted, and wrong/personal chat messages to review and delete"
              >
                {isLoadingDups ? '⏳ Scanning...' : (showDuplicatesReview ? '✕ Close Duplicate Review' : '🔍 Suggest Duplicates')}
              </button>
              <button
                type="button"
                className="btn-outline"
                style={{ fontSize: '12px', padding: '5px 10px' }}
                onClick={() => setShowManualForwardBox(prev => !prev)}
                title="Manually paste/forward a WhatsApp message when Chrome 9223 is unavailable"
              >
                {showManualForwardBox ? '✕ Close Forward Box' : '📨 Paste / Forward Msg'}
              </button>
              <button
                type="button"
                className="btn-outline"
                style={{ fontSize: '12px', padding: '5px 10px' }}
                onClick={() => setShowWhatsAppStatusModal(true)}
              >
                📊 Scrape Status
              </button>
              <button
                type="button"
                className="btn-success"
                style={{ fontSize: '12px', padding: '5px 10px', backgroundColor: '#059669' }}
                onClick={() => handleExtractWhatsApp()}
                disabled={isExtractingWhatsApp}
              >
                {isExtractingWhatsApp ? '⏳ Syncing 9223...' : '⚡ Sync Chrome 9223'}
              </button>
            </div>
          </div>

          {/* Port 9223 Offline / Stored Archive Fallback Notice */}
          {Object.values(whatsappGroupsStatus).some(g => g.status === 'chat_not_found' || g.status === 'error') && (
            <div style={{
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              borderRadius: '10px',
              padding: '9px 12px',
              marginBottom: '12px',
              fontSize: '12px',
              color: '#92400e',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px'
            }}>
              <span>
                ⚠️ <strong>WhatsApp 9223 Session Disconnected:</strong> Displaying existing stored messages &amp; signals across groups ({whatsappFeed.length} messages loaded). Forward any new call to Telegram <strong>@dealsequity</strong> (Topic 6 / Forward) or use <strong>Paste / Forward Msg</strong>.
              </span>
            </div>
          )}

          {/* Optional Duplicate & Wrong Message Review / Cleanup Panel */}
          {showDuplicatesReview && (
            <div style={{
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              borderRadius: '10px',
              padding: '14px',
              marginBottom: '14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <strong style={{ fontSize: '13px', color: '#92400e' }}>
                    🔍 Suggested Duplicates &amp; Non-Advisory Cleanup ({dupReport ? `${dupReport.totalDuplicateCopies} duplicate(s), ${dupReport.noiseSuggestions?.length || 0} personal/chatter` : 'Scanning...'})
                  </strong>
                  <div style={{ fontSize: '11px', color: '#78350f', marginTop: '2px' }}>
                    Duplicates are pre-checked while keeping the canonical research group message. You can also check wrong/personal messages below and delete all selected at once.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn-outline"
                    style={{ fontSize: '11px', padding: '4px 8px' }}
                    onClick={() => {
                      if (!dupReport) return;
                      const next: Record<string, boolean> = { ...selectedDupIds };
                      (dupReport.noiseSuggestions || []).forEach((n: any) => { next[n.id] = true; });
                      setSelectedDupIds(next);
                    }}
                  >
                    + Check All Personal/Noise ({dupReport?.noiseSuggestions?.length || 0})
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    style={{ fontSize: '11px', padding: '4px 8px' }}
                    onClick={() => setSelectedDupIds({})}
                  >
                    Clear Selection
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ fontSize: '11px', padding: '5px 12px', background: '#dc2626', color: '#fff', fontWeight: 700 }}
                    disabled={isDeletingBulkDups || Object.values(selectedDupIds).filter(Boolean).length === 0}
                    onClick={handleDeleteSelectedDuplicates}
                  >
                    {isDeletingBulkDups
                      ? '⏳ Deleting...'
                      : `🗑️ Delete Selected (${Object.values(selectedDupIds).filter(Boolean).length})`}
                  </button>
                </div>
              </div>

              {isLoadingDups ? (
                <div style={{ fontSize: '12px', color: '#78350f', padding: '8px 0' }}>Scanning WhatsApp archive across groups...</div>
              ) : dupReport && (
                <div style={{ maxHeight: '320px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', paddingRight: '4px' }}>
                  {(dupReport.duplicateGroups || []).map((grp: any, idx: number) => (
                    <div key={`dup-grp-${idx}`} style={{ background: '#ffffff', border: '1px solid #fde68a', borderRadius: '8px', padding: '8px 10px' }}>
                      <div style={{ fontSize: '11px', color: '#166534', background: '#dcfce7', padding: '3px 7px', borderRadius: '5px', marginBottom: '6px', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
                        <span><strong>[KEEP]</strong> {grp.keep?.chatTitle} · {grp.keep?.sender}: &quot;{grp.keep?.preview}&quot;</span>
                        <span>({grp.count} total)</span>
                      </div>
                      {(grp.duplicates || []).map((d: any) => (
                        <label
                          key={d.id}
                          style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '11px', color: '#334155', padding: '3px 4px', cursor: 'pointer' }}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(selectedDupIds[d.id])}
                            onChange={(e) => setSelectedDupIds(prev => ({ ...prev, [d.id]: e.target.checked }))}
                            style={{ marginTop: '2px' }}
                          />
                          <span>
                            <strong style={{ color: '#b91c1c' }}>[DUP]</strong> {d.chatTitle} · {d.sender} ({d.timestamp ? new Date(d.timestamp).toLocaleDateString('en-IN') : ''}) — <em>{d.reason}</em>
                            <div style={{ color: '#64748b' }}>&quot;{d.preview}&quot;</div>
                          </span>
                        </label>
                      ))}
                    </div>
                  ))}

                  {(dupReport.noiseSuggestions || []).length > 0 && (
                    <div style={{ background: '#ffffff', border: '1px solid #fecaca', borderRadius: '8px', padding: '8px 10px' }}>
                      <div style={{ fontSize: '11px', fontWeight: 700, color: '#991b1b', marginBottom: '6px' }}>
                        Personal / Non-Advisory Chat Noise ({dupReport.noiseSuggestions.length})
                      </div>
                      {dupReport.noiseSuggestions.map((n: any) => (
                        <label
                          key={n.id}
                          style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '11px', color: '#334155', padding: '3px 4px', cursor: 'pointer', borderTop: '1px solid #f1f5f9' }}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(selectedDupIds[n.id])}
                            onChange={(e) => setSelectedDupIds(prev => ({ ...prev, [n.id]: e.target.checked }))}
                            style={{ marginTop: '2px' }}
                          />
                          <span>
                            <strong>{n.chatTitle} · {n.sender}</strong> — <em style={{ color: '#b45309' }}>{n.reason}</em>
                            <div style={{ color: '#64748b' }}>&quot;{n.preview}&quot;</div>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}

                  {(dupReport.duplicateGroups || []).length === 0 && (dupReport.noiseSuggestions || []).length === 0 && (
                    <div style={{ fontSize: '12px', color: '#166534', fontWeight: 600 }}>
                      ✅ Zero duplicate or noisy WhatsApp messages found!
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Optional Quick Forward / Manual Ingestion Box */}
          {showManualForwardBox && (
            <div style={{
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: '10px',
              padding: '12px',
              marginBottom: '12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <strong style={{ fontSize: '12px', color: '#0f172a' }}>
                  📨 Forward / Ingest WhatsApp Stock Message (Same pipeline as Telegram Forward Topic 6)
                </strong>
                <select
                  className="filter-select"
                  value={manualForwardGroup}
                  onChange={(e) => setManualForwardGroup(e.target.value)}
                  style={{ fontSize: '12px', padding: '4px 8px' }}
                >
                  <option value="SOIC 3yr Research (Telegram Fwd)">SOIC 3yr Research</option>
                  <option value="Watchlist model (Telegram Fwd)">Watchlist model</option>
                  <option value="Telegram Forward">General Forward</option>
                </select>
              </div>
              <textarea
                rows={3}
                placeholder="Paste copied WhatsApp call here (e.g. Stock to sell: COFORGE Full exit, or India watchlist New addition: ...)"
                value={manualForwardText}
                onChange={(e) => setManualForwardText(e.target.value)}
                style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '12px', boxSizing: 'border-box' }}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ fontSize: '12px', padding: '6px 14px' }}
                  disabled={isSubmittingForward || !manualForwardText.trim()}
                  onClick={handleSubmitManualForward}
                >
                  {isSubmittingForward ? '⏳ Ingesting...' : '✓ Ingest & Parse Signal'}
                </button>
              </div>
            </div>
          )}

          {/* 2-Group Last Scrape Status Banner */}
          <div className="wa-groups-status-banner">
            <div className="wa-group-card">
              <div className="wa-group-header">
                <div className="wa-group-name-wrap">
                  <span>📈</span>
                  <span>SOIC 3yr Research</span>
                </div>
                <span className={`wa-status-badge ${whatsappGroupsStatus['SOIC 3yr Research']?.status || 'idle'}`}>
                  {whatsappGroupsStatus['SOIC 3yr Research']?.status === 'success' ? '● Synced' : (whatsappGroupsStatus['SOIC 3yr Research']?.status || 'idle')}
                </span>
              </div>
              <div className="wa-group-meta">
                <span>🕒 Last Scraped: <strong>{whatsappGroupsStatus['SOIC 3yr Research']?.lastScrapedAt ? new Date(whatsappGroupsStatus['SOIC 3yr Research'].lastScrapedAt!).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }) : 'Never'}</strong></span>
                <span>• {waGroupCounts.get('SOIC 3yr Research') || 0} stored msgs</span>
                <span>• {whatsappGroupsStatus['SOIC 3yr Research']?.signalsFound || 0} signals</span>
              </div>
              {whatsappGroupsStatus['SOIC 3yr Research']?.latestMessage && (
                <div className="wa-group-latest" title={whatsappGroupsStatus['SOIC 3yr Research'].latestMessage || ''}>
                  &quot;{whatsappGroupsStatus['SOIC 3yr Research'].latestMessage}&quot;
                </div>
              )}
            </div>

            <div className="wa-group-card">
              <div className="wa-group-header">
                <div className="wa-group-name-wrap">
                  <span>📋</span>
                  <span>Watchlist model</span>
                </div>
                <span className={`wa-status-badge ${whatsappGroupsStatus['Watchlist model']?.status || 'idle'}`}>
                  {whatsappGroupsStatus['Watchlist model']?.status === 'success' ? '● Synced' : (whatsappGroupsStatus['Watchlist model']?.status || 'idle')}
                </span>
              </div>
              <div className="wa-group-meta">
                <span>🕒 Last Scraped: <strong>{whatsappGroupsStatus['Watchlist model']?.lastScrapedAt ? new Date(whatsappGroupsStatus['Watchlist model'].lastScrapedAt!).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }) : 'Never'}</strong></span>
                <span>• {waGroupCounts.get('Watchlist model') || 0} stored msgs</span>
                <span>• {whatsappGroupsStatus['Watchlist model']?.signalsFound || 0} signals</span>
              </div>
              {whatsappGroupsStatus['Watchlist model']?.latestMessage && (
                <div className="wa-group-latest" title={whatsappGroupsStatus['Watchlist model'].latestMessage || ''}>
                  &quot;{whatsappGroupsStatus['Watchlist model'].latestMessage}&quot;
                </div>
              )}
            </div>
          </div>

          {/* Dynamic Multi-Group Filter Chips */}
          <div className="wa-filter-chips">
            <button
              type="button"
              className={`wa-filter-chip ${whatsappGroupFilter === 'all' ? 'active' : ''}`}
              onClick={() => setWhatsappGroupFilter('all')}
            >
              All Groups ({whatsappFeed.length})
            </button>
            {waDynamicGroups.map(([grpName, count]) => (
              <button
                key={grpName}
                type="button"
                className={`wa-filter-chip ${whatsappGroupFilter === grpName ? 'active' : ''}`}
                onClick={() => setWhatsappGroupFilter(grpName)}
              >
                {grpName.toLowerCase().includes('soic')
                  ? '📈 '
                  : grpName.toLowerCase().includes('watchlist')
                    ? '📋 '
                    : grpName.toLowerCase().includes('telegram')
                      ? '📨 '
                      : '💬 '}
                {grpName} ({count})
              </button>
            ))}
          </div>

          {/* Rich Sub-Filters Bar: Message Type, Sender, Ticker & Timeframe */}
          <div className="wa-subfilters-bar">
            <select
              className="filter-select"
              value={whatsappTypeFilter}
              onChange={(e) => setWhatsappTypeFilter(e.target.value as any)}
              title="Filter by Message Type"
              style={{ fontSize: '12px', padding: '5px 8px' }}
            >
              <option value="all">📋 All Types</option>
              <option value="signals">📢 Trade Signals Only</option>
              <option value="buy">🟢 Buy / Entry Calls</option>
              <option value="exit">🎯 Exits / Sells</option>
              <option value="watchlist">⭐ Watchlist Additions/Removals</option>
              <option value="chat">💬 Non-Signal Discussion</option>
            </select>

            <select
              className="filter-select"
              value={whatsappSenderFilter}
              onChange={(e) => setWhatsappSenderFilter(e.target.value)}
              title="Filter by Sender"
              style={{ fontSize: '12px', padding: '5px 8px' }}
            >
              <option value="all">👤 All Senders ({waUniqueSenders.length})</option>
              {waUniqueSenders.map(sender => (
                <option key={sender} value={sender}>{sender}</option>
              ))}
            </select>

            <select
              className="filter-select"
              value={whatsappSymbolFilter}
              onChange={(e) => setWhatsappSymbolFilter(e.target.value)}
              title="Filter by Stock Symbol"
              style={{ fontSize: '12px', padding: '5px 8px' }}
            >
              <option value="all">📈 All Tickers ({waUniqueSymbols.length})</option>
              {waUniqueSymbols.map(sym => (
                <option key={sym} value={sym}>{sym}</option>
              ))}
            </select>

            <select
              className="filter-select"
              value={whatsappTimeFilter}
              onChange={(e) => setWhatsappTimeFilter(e.target.value as any)}
              title="Filter by Timeframe"
              style={{ fontSize: '12px', padding: '5px 8px' }}
            >
              <option value="all">🕒 All Time</option>
              <option value="24h">Last 24 Hours</option>
              <option value="7d">Last 7 Days</option>
              <option value="30d">Last 30 Days</option>
            </select>

            <span style={{ fontSize: '11px', color: '#475569', fontWeight: 600, marginLeft: 'auto' }}>
              Showing <strong>{filteredWhatsappFeed.length}</strong> of {whatsappFeed.length}
            </span>

            {(whatsappGroupFilter !== 'all' || whatsappTypeFilter !== 'all' || whatsappSenderFilter !== 'all' || whatsappSymbolFilter !== 'all' || whatsappTimeFilter !== 'all') && (
              <button
                type="button"
                className="btn-outline"
                style={{ fontSize: '11px', padding: '4px 8px', color: '#dc2626', borderColor: '#fca5a5' }}
                onClick={() => {
                  setWhatsappGroupFilter('all');
                  setWhatsappTypeFilter('all');
                  setWhatsappSenderFilter('all');
                  setWhatsappSymbolFilter('all');
                  setWhatsappTimeFilter('all');
                }}
              >
                ✕ Clear
              </button>
            )}
          </div>

          {filteredWhatsappFeed.length === 0 ? (
            <div style={{ padding: '40px 20px', textAlign: 'center', color: '#9ca3af' }}>
              <div style={{ fontSize: '26px', marginBottom: '8px' }}>💬</div>
              <div>No messages match the current group/filters{searchQuery ? ` for "${searchQuery}"` : ''}.</div>
              <div style={{ fontSize: '12px', marginTop: '4px' }}>Clear filters, sync Chrome 9223, or paste/forward a message via Telegram Topic 6.</div>
            </div>
          ) : (
            <div className="wa-feed-list">
              {filteredWhatsappFeed.map((msg) => (
                <div key={msg.id} className={`wa-feed-card ${msg.isTradeSignal ? 'has-signal' : ''}`}>
                  <div className="wa-feed-header">
                    <div className="wa-feed-sender-group">
                      <span className="wa-feed-sender-badge">
                        💬 {normalizeWaGroupName(msg)} · {msg.sender || 'Unknown'}
                      </span>
                      {msg.sourceType === 'telegram_forward' && (
                        <span style={{ background: '#e0e7ff', color: '#3730a3', border: '1px solid #c7d2fe', fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: '999px' }}>
                          📨 Telegram Forward
                        </span>
                      )}
                      {msg.fromSignalArchive && (
                        <span style={{ background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1', fontSize: '10px', fontWeight: 600, padding: '1px 6px', borderRadius: '999px' }}>
                          🗄️ Archive
                        </span>
                      )}
                      {msg.isTradeSignal && (
                        <span className="wa-feed-signal-tag">📢 Trade Signal</span>
                      )}
                      {(msg.matchedSymbols || []).map((sym) => (
                        <button
                          key={sym}
                          type="button"
                          className="btn-sources-badge"
                          onClick={() => openSignalSourcesBySymbol(sym)}
                          title={`Open source reference for ${sym}`}
                        >
                          📈 {sym} Ref
                        </button>
                      ))}
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      <span className="wa-feed-timestamp" title={msg.header || msg.timestamp}>
                        🕒 {new Date(msg.timestamp).toLocaleString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: true
                        })}
                      </span>
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={deletingWaId === msg.id}
                        onClick={() => handleDeleteWhatsAppMessage(msg)}
                        title="Delete this WhatsApp message permanently"
                        style={{ padding: '2px 7px', fontSize: '11px', color: '#dc2626', borderColor: '#fca5a5', background: '#fff5f5' }}
                      >
                        {deletingWaId === msg.id ? '...' : '🗑️ Delete'}
                      </button>
                    </div>
                  </div>
                  {msg.header && (
                    <div className="wa-feed-raw-header">{msg.header.trim()}</div>
                  )}
                  <div className="wa-feed-body">{msg.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : activeTab === 'portfolio' ? (
        /* 12c. User Portfolio & Personalized Strategy Alerts View */
        <div className="portfolio-container">
          {/* Compact Header Bar: Row 1 (Profile + Status Pills) | Row 2 (Grouped Actions + Single Import Menu) */}
          <div className="portfolio-header-bar">
            <div className="portfolio-header-top-row">
              <div className="portfolio-user-info">
                <div className="portfolio-user-badge user-switcher-badge">
                  <span title="User Profile">👤</span>
                  <select
                    className="user-select-dropdown"
                    value={currentUserId}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__add_new__') {
                        const newName = window.prompt('Enter new User Profile ID / Name (e.g. rajesh, demo_user, family_portfolio):');
                        if (newName && newName.trim()) {
                          handleAddNewUser(newName);
                        }
                      } else {
                        handleSwitchUser(val);
                      }
                    }}
                    title="Switch user portfolio profile or create a new one"
                  >
                    {availableUsers.map((u) => {
                      const summary = userSummaryList.find(s => s.userId === u);
                      const count = summary ? summary.holdingsCount : (u === currentUserId ? (portfolioData?.holdings?.length ?? null) : null);
                      const countStr = count !== null && count !== undefined ? ` (${count})` : '';
                      return (
                        <option key={u} value={u}>
                          {u === 'default_user' ? `default_user (Main)${countStr}` : `${u}${countStr}`}
                        </option>
                      );
                    })}
                    <option value="__add_new__">➕ + Add New Profile...</option>
                  </select>
                  <button
                    type="button"
                    className="btn-add-user-quick"
                    onClick={() => {
                      const newName = window.prompt('Enter new User Profile ID / Name (e.g. rajesh, demo_user, family_portfolio):');
                      if (newName && newName.trim()) {
                        handleAddNewUser(newName);
                      }
                    }}
                    title="Create a new user portfolio and sync across devices"
                  >
                    + User
                  </button>
                  <button
                    type="button"
                    className="btn-sync-users-quick"
                    onClick={handleManualCloudDBSync}
                    disabled={isSyncingDb}
                    title="Sync latest holdings & users from Cloud Database"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  >
                    {isSyncingDb ? '⏳' : '🔄 Sync'}
                  </button>
                </div>
              </div>

              <div className="portfolio-status-pills">
                {portfolioData?.telegram?.username ? (
                  <a
                    href="https://t.me/dealsequity"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="portfolio-telegram-badge active"
                    style={{ padding: '4px 10px', fontSize: '11px' }}
                    title="Direct 1-to-1 and topic alerts active"
                  >
                    📱 @{portfolioData.telegram.username.replace(/^@/, '')}
                  </a>
                ) : (
                  <button
                    type="button"
                    className="portfolio-telegram-badge inactive"
                    style={{ padding: '4px 10px', fontSize: '11px' }}
                    onClick={() => setShowStrategyModal(true)}
                    title="Configure Telegram username for alerts"
                  >
                    ⚠️ Link Telegram
                  </button>
                )}

                <button
                  type="button"
                  className="portfolio-telegram-badge"
                  style={{
                    padding: '4px 10px',
                    fontSize: '11px',
                    background: strategyForm.notificationScope === 'FAVORITES_ONLY'
                      ? '#fef3c7'
                      : strategyForm.notificationScope === 'FAVORITES_AND_HOLDINGS'
                        ? '#e0e7ff'
                        : strategyForm.notificationScope === 'EXCLUDE_MUTED'
                          ? '#fee2e2'
                          : '#f1f5f9',
                    color: strategyForm.notificationScope === 'FAVORITES_ONLY'
                      ? '#b45309'
                      : strategyForm.notificationScope === 'FAVORITES_AND_HOLDINGS'
                        ? '#3730a3'
                        : strategyForm.notificationScope === 'EXCLUDE_MUTED'
                          ? '#991b1b'
                          : '#334155',
                    border: `1px solid ${
                      strategyForm.notificationScope === 'FAVORITES_ONLY'
                        ? '#fcd34d'
                        : strategyForm.notificationScope === 'FAVORITES_AND_HOLDINGS'
                          ? '#c7d2fe'
                          : strategyForm.notificationScope === 'EXCLUDE_MUTED'
                            ? '#fca5a5'
                            : '#cbd5e1'
                    }`,
                    cursor: 'pointer'
                  }}
                  onClick={() => setShowStrategyModal(true)}
                  title="Customize per-user notification scope"
                >
                  {strategyForm.notificationScope === 'FAVORITES_ONLY'
                    ? '⭐ Scope: Favorites Only'
                    : strategyForm.notificationScope === 'FAVORITES_AND_HOLDINGS'
                      ? '💼 Scope: Holdings+Favs'
                      : strategyForm.notificationScope === 'EXCLUDE_MUTED'
                        ? `🔕 Scope: Excl. ${userExcludedStocks.length} Muted`
                        : '📢 Scope: All Alerts'}
                </button>

                <button
                  type="button"
                  className={`btn-mode-toggle ${strategyForm.portfolioMode === 'RIGOROUS' ? 'mode-rigorous' : 'mode-longterm'}`}
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  onClick={handleTogglePortfolioMode}
                  title="Click to toggle ⚡ Rigorous (2-3% Dip / +5% Sell) vs 🛡️ Long-Term"
                >
                  <span>{strategyForm.portfolioMode === 'RIGOROUS' ? '⚡ Rigorous (2-3% / +5%)' : '🛡️ Long-Term'}</span>
                </button>
              </div>
            </div>

            <div className="portfolio-action-btns">
              <button
                type="button"
                className="btn-primary"
                style={{ background: '#4f46e5', color: '#fff', fontWeight: 600, padding: '6px 12px', fontSize: '12px' }}
                onClick={handleOpenAddHolding}
              >
                ➕ Add Holding
              </button>

              {/* Single Grouped Import Button (Fast Bulk Dump + Attach Excel + Import CSV) */}
              <div className="import-dropdown-wrapper">
                <button
                  type="button"
                  className="btn-primary"
                  style={{
                    background: 'linear-gradient(135deg, #2563eb 0%, #4f46e5 100%)',
                    color: '#fff',
                    fontWeight: 600,
                    padding: '6px 12px',
                    fontSize: '12px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px'
                  }}
                  onClick={() => setShowImportMenu(prev => !prev)}
                  title="All portfolio import options (Bulk Dump, Broker Excel, CSV/Text)"
                >
                  <span>{isExtractingExcel ? '⏳ Extracting Excel...' : '📥 Import Holdings ▾'}</span>
                </button>
                <input
                  ref={excelFileInputRef}
                  type="file"
                  accept=".xlsx, .xls, .csv"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    setShowImportMenu(false);
                    handleExcelFileSelect(e);
                  }}
                  disabled={isExtractingExcel}
                />
                {showImportMenu && (
                  <div className="import-dropdown-menu">
                    <button
                      type="button"
                      className="import-dropdown-item"
                      onClick={() => {
                        setIsBulkDumpOpen(prev => !prev);
                        setShowImportMenu(false);
                      }}
                    >
                      <span>🚀 Fast Bulk Dump (50–100+ Stocks)</span>
                      <span className="import-dropdown-sub">Paste directly from Zerodha, Groww, Angel, Upstox</span>
                    </button>
                    <button
                      type="button"
                      className="import-dropdown-item"
                      onClick={() => {
                        setShowImportMenu(false);
                        excelFileInputRef.current?.click();
                      }}
                    >
                      <span>📊 Upload Broker Excel (.xlsx / .xls / .csv)</span>
                      <span className="import-dropdown-sub">Auto-extract &amp; preview broker holdings sheet</span>
                    </button>
                    <button
                      type="button"
                      className="import-dropdown-item"
                      onClick={() => {
                        setShowImportMenu(false);
                        setShowBulkImportModal(true);
                      }}
                    >
                      <span>📝 Import CSV / Custom Text</span>
                      <span className="import-dropdown-sub">Paste CSV or SYMBOL, QTY, PRICE lines</span>
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn-outline"
                style={{
                  borderColor: showWatchlistManager ? '#d97706' : '#fcd34d',
                  color: '#92400e',
                  background: showWatchlistManager ? '#fef3c7' : '#fffbeb',
                  fontWeight: 600,
                  padding: '6px 11px',
                  fontSize: '12px'
                }}
                onClick={() => setShowWatchlistManager(prev => !prev)}
                title={`Choose ${currentUserId}'s Personal Watchlist & De-Starred/Muted Stocks`}
              >
                ⭐ Watchlist ({userFavorites.length}){userExcludedStocks.length > 0 ? ` · 🔕 ${userExcludedStocks.length}` : ''}
              </button>

              <button
                type="button"
                className="btn-outline"
                style={{ borderColor: '#4f46e5', color: '#4f46e5', fontWeight: 600, padding: '6px 11px', fontSize: '12px' }}
                onClick={() => setShowStrategyModal(true)}
              >
                ⚙️ Strategy &amp; Caps
              </button>

              <button
                type="button"
                className="btn-outline"
                style={{ borderColor: '#dc2626', color: '#dc2626', fontWeight: 600, padding: '6px 11px', fontSize: '12px' }}
                onClick={handleTriggerPersonalAlerts}
                disabled={isEvaluatingAlerts}
              >
                {isEvaluatingAlerts ? '⏳ Evaluating...' : '⚡ Check Alerts'}
              </button>
            </div>
          </div>

          {/* Fast Multi-Broker Bulk Dump & Portfolio Importer Workspace */}
          {isBulkDumpOpen && (
            <div className="bulk-dump-workspace" style={{ marginBottom: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <div style={{ fontSize: '16px', fontWeight: 700, color: '#1e1b4b', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span>⚡ Fast Multi-Broker Bulk Dump &amp; Importer</span>
                    <span style={{ fontSize: '11px', background: '#e0e7ff', color: '#3730a3', padding: '2px 8px', borderRadius: '12px', fontWeight: 600 }}>
                      Supports 50 to 100+ Stocks
                    </span>
                  </div>
                  <div style={{ fontSize: '13px', color: '#64748b', marginTop: '2px' }}>
                    Select rows directly from Zerodha Kite, Groww, Angel One, Upstox, or Excel, copy (<kbd>Ctrl+C</kbd>), and paste below. Symbols, quantities, and buy prices are auto-detected instantly.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsBulkDumpOpen(false)}
                  style={{ background: 'none', border: 'none', fontSize: '18px', cursor: 'pointer', color: '#94a3b8' }}
                  title="Close Workspace"
                >
                  ✕
                </button>
              </div>

              {/* Broker Preset Tabs Bar */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <div className="broker-presets-bar">
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>Broker Preset:</span>
                  <button
                    type="button"
                    className={`broker-preset-btn ${selectedBrokerPreset === 'zerodha' ? 'active zerodha' : ''}`}
                    onClick={() => handleSelectBrokerPreset('zerodha')}
                  >
                    🔵 Zerodha Kite / Console
                  </button>
                  <button
                    type="button"
                    className={`broker-preset-btn ${selectedBrokerPreset === 'groww' ? 'active groww' : ''}`}
                    onClick={() => handleSelectBrokerPreset('groww')}
                  >
                    🟢 Groww
                  </button>
                  <button
                    type="button"
                    className={`broker-preset-btn ${selectedBrokerPreset === 'angel' ? 'active angel' : ''}`}
                    onClick={() => handleSelectBrokerPreset('angel')}
                  >
                    🔴 Angel One
                  </button>
                  <button
                    type="button"
                    className={`broker-preset-btn ${selectedBrokerPreset === 'upstox' ? 'active upstox' : ''}`}
                    onClick={() => handleSelectBrokerPreset('upstox')}
                  >
                    🟣 Upstox
                  </button>
                  <button
                    type="button"
                    className={`broker-preset-btn ${selectedBrokerPreset === 'auto' ? 'active auto' : ''}`}
                    onClick={() => handleSelectBrokerPreset('auto')}
                  >
                    ✨ Auto-Detect / Excel / CSV
                  </button>
                </div>

                {/* File Upload Shortcut */}
                <label className="bulk-dump-dropzone" style={{ margin: 0, padding: '4px 12px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{ fontSize: '14px' }}>📁</span>
                  <span style={{ fontSize: '12px', fontWeight: 600, color: '#4338ca' }}>Upload CSV / Text File</span>
                  <input
                    type="file"
                    accept=".csv,.txt,.tsv"
                    onChange={handleFileUpload}
                    style={{ display: 'none' }}
                  />
                </label>
              </div>

              {/* Format Hint Banner */}
              <div style={{ background: '#f8fafc', borderLeft: '3px solid #6366f1', padding: '8px 12px', fontSize: '12px', color: '#475569', borderRadius: '0 6px 6px 0' }}>
                {selectedBrokerPreset === 'zerodha' && (
                  <span>💡 <strong>Zerodha Mode:</strong> In Kite/Console Holdings, select your table rows &amp; press Ctrl+C. Columns: <code>Instrument | Qty. | Avg. cost | LTP...</code></span>
                )}
                {selectedBrokerPreset === 'groww' && (
                  <span>💡 <strong>Groww Mode:</strong> Copy holdings list from Groww web or app. Columns: <code>Stock | Shares | Avg. price | Current price...</code></span>
                )}
                {selectedBrokerPreset === 'angel' && (
                  <span>💡 <strong>Angel One Mode:</strong> Copy holdings rows from Angel One web. Columns: <code>Symbol | Quantity | Avg Price | LTP...</code></span>
                )}
                {selectedBrokerPreset === 'upstox' && (
                  <span>💡 <strong>Upstox Mode:</strong> Copy holdings from Upstox Pro. Columns: <code>Scrip Name | Quantity | Buy Average | LTP...</code></span>
                )}
                {selectedBrokerPreset === 'auto' && (
                  <span>💡 <strong>Auto / Excel Mode:</strong> Paste any table, tab-delimited, or comma-separated rows. Formats supported: <code>SYMBOL, QTY, PRICE</code> or <code>SYMBOL, DEMAT, QTY, PRICE</code></span>
                )}
              </div>

              {/* Destination Account & Options */}
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '14px', background: '#f8fafc', padding: '10px 14px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#334155' }}>🏢 Assign To Demat Account:</span>
                  <select
                    className="portfolio-form-select"
                    style={{ width: 'auto', padding: '4px 10px', fontSize: '12px', fontWeight: 600 }}
                    value={bulkDumpAccount}
                    onChange={(e) => {
                      setBulkDumpAccount(e.target.value);
                      if (bulkDumpInputText) {
                        const parsed = parseBrokerDump(bulkDumpInputText, selectedBrokerPreset, e.target.value);
                        setParsedDumpHoldings(parsed);
                      }
                    }}
                  >
                    {(portfolioData?.dematAccounts || ['Zerodha', 'Groww', 'Angel One', 'Upstox', 'Fortify Demat 1', 'Fortify Demat 2', 'HDFC Sky', 'ICICI Direct']).map((acc: string) => (
                      <option key={acc} value={acc}>{acc}</option>
                    ))}
                  </select>
                </div>

                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#475569', cursor: 'pointer', userSelect: 'none' }}>
                  <input
                    type="checkbox"
                    checked={bulkDumpReplace}
                    onChange={(e) => setBulkDumpReplace(e.target.checked)}
                  />
                  <span>Replace existing holdings in entire portfolio (Clean wipe &amp; fresh import)</span>
                </label>
              </div>

              {/* Paste Textarea */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <textarea
                  className="portfolio-form-textarea"
                  style={{
                    minHeight: '130px',
                    fontFamily: 'Consolas, Monaco, monospace',
                    fontSize: '12px',
                    padding: '10px 12px',
                    border: '1px solid #cbd5e1',
                    borderRadius: '8px',
                    background: '#ffffff'
                  }}
                  placeholder={
                    selectedBrokerPreset === 'zerodha'
                      ? "Paste Zerodha rows here (e.g.):\nTCS\t10\t3800.00\t4100.00\t41000\t+3000\nINFY\t25\t1450.50\t1620.00\t40500\t+4237.5\nRELIANCE\t15\t2850.00\t2950.00\t..."
                      : selectedBrokerPreset === 'groww'
                      ? "Paste Groww rows here (e.g.):\nTATAMOTORS\t50\t940.20\t1010.00\t+3490\nITC\t100\t430.00\t465.00\t+3500\n..."
                      : "Paste rows here (e.g. SYMBOL, QTY, PRICE or TAB-separated table from broker / Excel):\nTCS, 10, 3800\nINFY, 25, 1450.50\nRELIANCE, 15, 2850\n..."
                  }
                  value={bulkDumpInputText}
                  onChange={(e) => handleBulkDumpTextChange(e.target.value)}
                />
              </div>

              {/* Live Preview Summary & Import Action */}
              {parsedDumpHoldings.length > 0 && (
                <>
                  <div className="bulk-preview-summary-card">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 700, fontSize: '14px', color: '#15803d' }}>
                        ✅ {parsedDumpHoldings.length} Stocks Detected
                      </span>
                      <span>•</span>
                      <span>Target: <strong>{bulkDumpAccount}</strong></span>
                      <span>•</span>
                      <span>
                        Total Invested Value: <strong>₹{parsedDumpHoldings.reduce((sum, h) => sum + (h.quantity * h.avgBuyPrice), 0).toLocaleString('en-IN')}</strong>
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ padding: '6px 12px', fontSize: '12px', borderColor: '#cbd5e1', color: '#64748b' }}
                        onClick={() => {
                          setBulkDumpInputText('');
                          setParsedDumpHoldings([]);
                        }}
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        className="btn-primary"
                        style={{
                          background: '#16a34a',
                          padding: '6px 16px',
                          fontSize: '13px',
                          fontWeight: 700,
                          boxShadow: '0 2px 4px rgba(22, 163, 74, 0.25)'
                        }}
                        onClick={handleExecuteBulkDumpImport}
                        disabled={isImportingDump}
                      >
                        {isImportingDump ? '⏳ Importing...' : `📥 Import All ${parsedDumpHoldings.length} Stocks`}
                      </button>
                    </div>
                  </div>

                  {/* Live Parsed Preview Table */}
                  <div className="bulk-preview-table-container">
                    <table className="portfolio-table" style={{ fontSize: '12px', margin: 0 }}>
                      <thead>
                        <tr>
                          <th style={{ width: '40px' }}>#</th>
                          <th>Symbol</th>
                          <th>Target Demat</th>
                          <th>Quantity</th>
                          <th>Avg Buy Price</th>
                          <th>Invested (₹)</th>
                          <th style={{ width: '50px', textAlign: 'center' }}>Remove</th>
                        </tr>
                      </thead>
                      <tbody>
                        {parsedDumpHoldings.map((h, idx) => {
                          const estVal = h.quantity * h.avgBuyPrice;
                          return (
                            <tr key={`${h.symbol}_${idx}`}>
                              <td style={{ color: '#94a3b8' }}>{idx + 1}</td>
                              <td style={{ fontWeight: 700, color: '#1e293b' }}>{h.symbol}</td>
                              <td>
                                <span style={{ background: '#f1f5f9', padding: '2px 6px', borderRadius: '4px', fontSize: '11px', color: '#475569' }}>
                                  {h.dematAccount}
                                </span>
                              </td>
                              <td style={{ fontWeight: 600 }}>{h.quantity}</td>
                              <td>₹{h.avgBuyPrice.toLocaleString('en-IN')}</td>
                              <td style={{ fontWeight: 700, color: '#0f172a' }}>₹{Math.round(estVal).toLocaleString('en-IN')}</td>
                              <td style={{ textAlign: 'center' }}>
                                <button
                                  type="button"
                                  onClick={() => handleRemovePreviewHolding(idx)}
                                  style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: '14px', padding: '2px 6px' }}
                                  title="Remove this row"
                                >
                                  ✕
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Portfolio Metrics Grid */}
          <div className="portfolio-metrics-grid">
            <div className="portfolio-metric-card">
              <span className="portfolio-metric-label">Total Invested</span>
              <span className="portfolio-metric-value">
                ₹{(portfolioInsights?.portfolioSummary?.totalInvested || 0).toLocaleString('en-IN')}
              </span>
              <span className="portfolio-metric-sub">Across all Demat accounts</span>
            </div>

            <div className="portfolio-metric-card">
              <span className="portfolio-metric-label">Current Market Value</span>
              <span className="portfolio-metric-value">
                ₹{(portfolioInsights?.portfolioSummary?.totalCurrentValue || 0).toLocaleString('en-IN')}
              </span>
              <span className="portfolio-metric-sub">Live CMP Valuation</span>
            </div>

            <div className="portfolio-metric-card">
              <span className="portfolio-metric-label">Overall Unrealized P&amp;L</span>
              <span
                className="portfolio-metric-value"
                style={{
                  color: (portfolioInsights?.portfolioSummary?.totalPnlAmount || 0) >= 0 ? '#16a34a' : '#dc2626'
                }}
              >
                {(portfolioInsights?.portfolioSummary?.totalPnlPercent || 0) >= 0 ? '+' : ''}
                {portfolioInsights?.portfolioSummary?.totalPnlPercent || 0}%
              </span>
              <span className="portfolio-metric-sub" style={{ color: (portfolioInsights?.portfolioSummary?.totalPnlAmount || 0) >= 0 ? '#16a34a' : '#dc2626' }}>
                ₹{(portfolioInsights?.portfolioSummary?.totalPnlAmount || 0).toLocaleString('en-IN')}
              </span>
            </div>

            <div className="portfolio-metric-card">
              <span className="portfolio-metric-label">Total Holdings</span>
              <span className="portfolio-metric-value">
                {portfolioData?.holdings?.length || 0}
              </span>
              <span className="portfolio-metric-sub">
                {portfolioInsights?.portfolioSummary?.uniqueStocksCount || 0} Unique Stocks
              </span>
            </div>

            <div 
              className={`portfolio-metric-card strategy-triggers-card ${portfolioStrategyFilter !== 'ALL' ? 'active-filter' : ''}`}
              title="Click to filter holdings by Strategy Action Triggers"
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="portfolio-metric-label">Strategy Action Triggers</span>
                {portfolioStrategyFilter !== 'ALL' && (
                  <button
                    type="button"
                    className="btn-clear-trigger-filter"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPortfolioStrategyFilter('ALL');
                    }}
                    title="Clear strategy filter and show all holdings"
                  >
                    ✕ Clear Filter
                  </button>
                )}
              </div>
              <div 
                className="portfolio-metric-value" 
                style={{ color: '#4f46e5', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px' }}
                onClick={() => setPortfolioStrategyFilter(prev => prev === 'ACTIONABLE' ? 'ALL' : 'ACTIONABLE')}
                title="Click to filter by all actionable stock triggers"
              >
                <span>{actionableTriggersCount}</span>
                {portfolioStrategyFilter === 'ACTIONABLE' && (
                  <span style={{ fontSize: '11px', fontWeight: 700, background: '#4f46e5', color: '#fff', padding: '2px 8px', borderRadius: '12px' }}>
                    Active Filter (All Triggers)
                  </span>
                )}
              </div>
              <div className="portfolio-metric-sub trigger-filter-buttons">
                <button
                  type="button"
                  className={`trigger-sub-btn buy-dips-btn ${portfolioStrategyFilter === 'BUY_DIP' ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPortfolioStrategyFilter(prev => prev === 'BUY_DIP' ? 'ALL' : 'BUY_DIP');
                  }}
                  title="Click to filter by Dip Buy Eligible opportunities"
                >
                  🟢 {buyDipsCount} Buy Dips
                </button>
                <span>•</span>
                <button
                  type="button"
                  className={`trigger-sub-btn profit-targets-btn ${portfolioStrategyFilter === 'PROFIT_MET' ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPortfolioStrategyFilter(prev => prev === 'PROFIT_MET' ? 'ALL' : 'PROFIT_MET');
                  }}
                  title="Click to filter by Profit Targets Met & Advisory Exits"
                >
                  🎯 {profitTargetsCount} Profit Targets
                </button>
              </div>
            </div>
          </div>

          {/* Per-User Personal Watchlist & De-Star / Mute Drawer (Toggled via ⭐ Watchlist button above) */}
          {showWatchlistManager && (
          <div style={{
            background: '#ffffff',
            border: '1px solid #fcd34d',
            borderRadius: '12px',
            padding: '12px 16px',
            marginBottom: '6px',
            boxShadow: '0 2px 6px rgba(15, 23, 42, 0.06)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                  ⭐ {currentUserId}&apos;s Personal Watchlist ({userFavorites.length})
                </span>
                <span style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: '#fef3c7',
                  color: '#92400e',
                  border: '1px solid #fcd34d'
                }}>
                  ★ {userFavorites.length} Starred
                </span>
                <span style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: userExcludedStocks.length > 0 ? '#fee2e2' : '#f1f5f9',
                  color: userExcludedStocks.length > 0 ? '#991b1b' : '#64748b',
                  border: `1px solid ${userExcludedStocks.length > 0 ? '#fca5a5' : '#cbd5e1'}`
                }}>
                  🔕 {userExcludedStocks.length} De-Starred / Muted
                </span>
              </div>
              <button
                type="button"
                className="btn-outline"
                style={{ fontSize: '12px', padding: '4px 10px', fontWeight: 600 }}
                onClick={() => setShowWatchlistManager(false)}
              >
                ✕ Close
              </button>
            </div>

            {/* Active Watchlist & Muted Quick Pills */}
            {(userFavorites.length > 0 || userExcludedStocks.length > 0) && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '10px', alignItems: 'center' }}>
                {userFavorites.map(sym => {
                  const sigMatch = signals.find((s: any) => (s.symbol || '').toUpperCase() === sym);
                  const cmpVal = sigMatch?.currentCMP ? `₹${Number(sigMatch.currentCMP).toLocaleString('en-IN')}` : '';
                  return (
                    <span
                      key={`fav-${sym}`}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        background: '#fffbeb',
                        border: '1px solid #fcd34d',
                        color: '#92400e',
                        padding: '3px 8px',
                        borderRadius: '999px',
                        fontSize: '11px',
                        fontWeight: 700
                      }}
                    >
                      <span>★ {sym}{cmpVal ? ` · ${cmpVal}` : ''}{sigMatch?.rating ? ` · ${sigMatch.rating}★` : ''}</span>
                      <button
                        type="button"
                        onClick={() => handleToggleFavorite(sym)}
                        title={`Remove ${sym} from Watchlist`}
                        style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#b45309', fontWeight: 700, padding: '0 2px', fontSize: '12px', lineHeight: 1 }}
                      >
                        ✕
                      </button>
                    </span>
                  );
                })}
                {userExcludedStocks.map(sym => (
                  <span
                    key={`mute-${sym}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      background: '#fef2f2',
                      border: '1px solid #fca5a5',
                      color: '#991b1b',
                      padding: '3px 8px',
                      borderRadius: '999px',
                      fontSize: '11px',
                      fontWeight: 700
                    }}
                  >
                    <span>🔕 {sym} (Muted)</span>
                    <button
                      type="button"
                      onClick={() => handleToggleExcludedStock(sym)}
                      title={`Unmute ${sym} notifications`}
                      style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#b91c1c', fontWeight: 700, padding: '0 2px', fontSize: '12px', lineHeight: 1 }}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Expandable Stock Chooser for Every User */}
            {showWatchlistManager && (() => {
              const allKnownSymbolsMap = new Map<string, { symbol: string; companyName: string; cmp: number; rating: number; action: string }>();
              signals.forEach((s: any) => {
                const sym = (s.symbol || '').toUpperCase().trim();
                if (!sym || allKnownSymbolsMap.has(sym)) return;
                allKnownSymbolsMap.set(sym, {
                  symbol: sym,
                  companyName: s.companyName || sym,
                  cmp: Number(s.currentCMP || 0),
                  rating: Number(s.rating || 0),
                  action: s.action || 'WATCH'
                });
              });
              (portfolioData?.holdings || []).forEach((h: any) => {
                const sym = (h.symbol || '').toUpperCase().trim();
                if (!sym || allKnownSymbolsMap.has(sym)) return;
                allKnownSymbolsMap.set(sym, {
                  symbol: sym,
                  companyName: h.companyName || sym,
                  cmp: Number(h.currentCMP || 0),
                  rating: 0,
                  action: 'HOLD'
                });
              });
              [...userFavorites, ...userExcludedStocks].forEach(sym => {
                if (!allKnownSymbolsMap.has(sym)) {
                  allKnownSymbolsMap.set(sym, { symbol: sym, companyName: sym, cmp: 0, rating: 0, action: 'CUSTOM' });
                }
              });

              const q = watchlistSearchQuery.trim().toLowerCase();
              const chooserList = Array.from(allKnownSymbolsMap.values())
                .filter(item => !q || item.symbol.toLowerCase().includes(q) || item.companyName.toLowerCase().includes(q))
                .sort((a, b) => {
                  const favDiff = (userFavorites.includes(b.symbol) ? 1 : 0) - (userFavorites.includes(a.symbol) ? 1 : 0);
                  if (favDiff !== 0) return favDiff;
                  return b.rating - a.rating || a.symbol.localeCompare(b.symbol);
                });

              const handleAddCustomSymbol = (target: 'favorite' | 'mute') => {
                const sym = customWatchlistSymbol.toUpperCase().trim().replace(/[^A-Z0-9._-]/g, '');
                if (!sym) return;
                if (target === 'favorite' && !userFavorites.includes(sym)) {
                  handleToggleFavorite(sym);
                } else if (target === 'mute' && !userExcludedStocks.includes(sym)) {
                  handleToggleExcludedStock(sym);
                }
                setCustomWatchlistSymbol('');
              };

              return (
                <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px dashed #e2e8f0' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px', alignItems: 'center' }}>
                    <input
                      type="text"
                      placeholder="🔍 Search advisory or holding stocks..."
                      value={watchlistSearchQuery}
                      onChange={(e) => setWatchlistSearchQuery(e.target.value)}
                      className="portfolio-form-input"
                      style={{ flex: '1 1 200px', maxWidth: '300px', padding: '6px 10px', fontSize: '12px' }}
                    />
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <input
                        type="text"
                        placeholder="Custom NSE ticker (e.g. TRENT)"
                        value={customWatchlistSymbol}
                        onChange={(e) => setCustomWatchlistSymbol(e.target.value.toUpperCase())}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddCustomSymbol('favorite');
                          }
                        }}
                        className="portfolio-form-input"
                        style={{ width: '175px', padding: '6px 10px', fontSize: '12px' }}
                      />
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ padding: '6px 10px', fontSize: '11px', background: '#d97706' }}
                        onClick={() => handleAddCustomSymbol('favorite')}
                      >
                        ★ Add Watchlist
                      </button>
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ padding: '6px 10px', fontSize: '11px', borderColor: '#fca5a5', color: '#991b1b' }}
                        onClick={() => handleAddCustomSymbol('mute')}
                      >
                        🔕 Mute Stock
                      </button>
                    </div>
                  </div>
                  <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                    gap: '8px',
                    maxHeight: '240px',
                    overflowY: 'auto',
                    paddingRight: '4px'
                  }}>
                    {chooserList.slice(0, 60).map(item => {
                      const isStarred = userFavorites.includes(item.symbol);
                      const isMuted = userExcludedStocks.includes(item.symbol);
                      return (
                        <div
                          key={`pick-${item.symbol}`}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
                            padding: '7px 10px',
                            borderRadius: '8px',
                            border: isStarred ? '1px solid #fcd34d' : isMuted ? '1px solid #fca5a5' : '1px solid #e2e8f0',
                            background: isStarred ? '#fffbeb' : isMuted ? '#fef2f2' : '#f8fafc'
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 700, fontSize: '12px', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <span>{item.symbol}</span>
                              {item.rating > 0 && <span style={{ fontSize: '10px', color: '#d97706' }}>{item.rating}★</span>}
                            </div>
                            <div style={{ fontSize: '10px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {item.cmp > 0 ? `₹${item.cmp.toLocaleString('en-IN')} · ` : ''}{item.companyName}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                            <button
                              type="button"
                              className={`star-favorite-btn ${isStarred ? 'is-favorited' : ''}`}
                              onClick={(e) => handleToggleFavorite(item.symbol, e)}
                              title={isStarred ? `Remove ${item.symbol} from Watchlist` : `Add ${item.symbol} to Watchlist`}
                              style={{ fontSize: '15px' }}
                            >
                              {isStarred ? '★' : '☆'}
                            </button>
                            <button
                              type="button"
                              className={`mute-stock-btn ${isMuted ? 'is-muted' : ''}`}
                              onClick={(e) => handleToggleExcludedStock(item.symbol, e)}
                              title={isMuted ? `Unmute ${item.symbol}` : `De-star / Mute ${item.symbol} alerts`}
                            >
                              {isMuted ? '🔕' : '🔔'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}
          </div>
          )}

          {/* Demat Account Filter Chips (Zero-related accounts excluded) & Right-Aligned View Mode Switcher */}
          <div className="portfolio-controls-bar">
            <div className="portfolio-demat-bar">
              <button
                type="button"
                className={`portfolio-demat-chip ${selectedDematAccount === 'ALL' ? 'active' : ''}`}
                onClick={() => setSelectedDematAccount('ALL')}
              >
                All Demat Accounts ({portfolioData?.holdings?.length || 0})
              </button>
              {activeDematAccounts.map((acc: string) => {
                const count = (portfolioData?.holdings || []).filter((h: any) => h.dematAccount === acc).length;
                return (
                  <button
                    key={acc}
                    type="button"
                    className={`portfolio-demat-chip ${selectedDematAccount === acc ? 'active' : ''}`}
                    onClick={() => setSelectedDematAccount(acc)}
                  >
                    🏢 {acc} ({count})
                  </button>
                );
              })}
              <button
                type="button"
                className={`portfolio-demat-chip ${portfolioFavoritesOnly ? 'active' : ''}`}
                style={portfolioFavoritesOnly ? { background: '#f59e0b', color: '#fff', borderColor: '#d97706' } : { borderColor: '#fcd34d', color: '#b45309', background: '#fffbeb' }}
                onClick={() => setPortfolioFavoritesOnly(prev => !prev)}
                title={`Filter holdings starred as Favorite for ${currentUserId}`}
              >
                ⭐ Favorites Only ({(portfolioData?.holdings || []).filter((h: any) => userFavorites.includes((h.symbol || '').toUpperCase())).length})
              </button>
              <button
                type="button"
                className={`portfolio-demat-chip ${multiGrowthFilter.includes('high') ? 'active' : ''}`}
                style={multiGrowthFilter.includes('high') ? { background: '#16a34a', color: '#fff', borderColor: '#15803d' } : { borderColor: '#86efac', color: '#15803d', background: '#f0fdf4' }}
                onClick={() => toggleMultiFilterValue(setMultiGrowthFilter, 'high')}
                title="Quick filter: Strong Growth holdings"
              >
                🚀 Strong Grw
              </button>
              <button
                type="button"
                className={`portfolio-demat-chip ${showMultiFilterDrawer || activeMultiFilterCount > 0 ? 'active' : ''}`}
                onClick={() => setShowMultiFilterDrawer(prev => !prev)}
                title="Multi-select filters for Strong Growth, Durability, Valuation, Momentum & Mutual Funds"
              >
                🎛️ Multi-Filters{activeMultiFilterCount > 0 ? ` (${activeMultiFilterCount})` : ''} {showMultiFilterDrawer ? '▴' : '▾'}
              </button>
              {portfolioStrategyFilter !== 'ALL' && (
                <button
                  type="button"
                  className="portfolio-demat-chip strategy-active-chip"
                  onClick={() => setPortfolioStrategyFilter('ALL')}
                  title="Click to clear strategy filter"
                >
                  ⚡ Filter: {portfolioStrategyFilter === 'BUY_DIP' ? '🟢 Buy Dips' : portfolioStrategyFilter === 'PROFIT_MET' ? '🎯 Profit Targets' : '⚡ All Triggers'} ✕
                </button>
              )}
            </div>

            {/* Extreme Right: Categorized Sort Dropdown, View Mode Toggle (Cards vs Table) & Caps Summary */}
            <div className="portfolio-view-right-wrapper">
              {renderCategorizedSortDropdown('portfolio', portfolioSortBy, setPortfolioSortBy)}
              <div
                className="portfolio-caps-summary"
                style={{ cursor: 'pointer' }}
                onClick={() => setShowStrategyModal(true)}
                title="Click to configure Top & Lower Saturation limits for this account"
              >
                {strategyForm.enableTopSaturation !== false ? `Top 5★ ₹${(strategyForm.star5 / 1000).toFixed(0)}k` : '♾️ Top Cap Off'}
                {strategyForm.enableLowerSaturation ? ` | Floor ₹${(Number(strategyForm.defaultLowerSaturation ?? 20000) / 1000).toFixed(0)}k` : ''}
                {` | Dip ${strategyForm.rigorousDipPercent}%`}
              </div>
              <div className="portfolio-view-toggle">
                <button
                  type="button"
                  className={`portfolio-view-btn ${portfolioViewMode === 'cards' ? 'active' : ''}`}
                  onClick={() => handleSetPortfolioViewMode('cards')}
                  title="Cards / Tiles View (Recommended for Mobile & Tablets)"
                >
                  📱 Cards
                </button>
                <button
                  type="button"
                  className={`portfolio-view-btn ${portfolioViewMode === 'table' ? 'active' : ''}`}
                  onClick={() => handleSetPortfolioViewMode('table')}
                  title="Table View (Desktop / Spreadsheet)"
                >
                  📋 Table
                </button>
              </div>
            </div>
          </div>
          {renderMultiFilterPanel()}

          {/* Holdings & Strategy Alert View (Cards vs Table) */}
          <div className="portfolio-table-wrapper">
            {isPortfolioLoading && !portfolioData ? (
              <div style={{ padding: '40px', textAlign: 'center', color: '#64748b' }}>
                ⏳ Loading your portfolio holdings and evaluating CMP insights...
              </div>
            ) : (portfolioData?.holdings || []).length === 0 ? (
              <div style={{ padding: '40px 20px', textAlign: 'center', color: '#64748b' }}>
                <div style={{ fontSize: '32px', marginBottom: '8px' }}>💼</div>
                <div style={{ fontWeight: 700, fontSize: '16px', color: '#0f172a' }}>Your Portfolio is Empty</div>
                <div style={{ fontSize: '13px', marginTop: '4px', maxWidth: '420px', margin: '6px auto 16px' }}>
                  Add your stock holdings from Fortify, Zerodha, Groww, or other Demat accounts to track conviction allocation caps and get personal Telegram dip/profit alerts.
                </div>
                <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
                  <button type="button" className="btn-primary" onClick={handleOpenAddHolding}>
                    ➕ Add Single Stock
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ background: '#2563eb' }}
                    onClick={() => {
                      setIsBulkDumpOpen(true);
                      window.scrollTo({ top: 300, behavior: 'smooth' });
                    }}
                  >
                    🚀 Fast Bulk Dump (50-100+ Stocks)
                  </button>
                  <button type="button" className="btn-outline" onClick={() => setShowBulkImportModal(true)}>
                    📤 Import Excel / CSV
                  </button>
                </div>
              </div>
            ) : portfolioViewMode === 'cards' ? (
              /* ── CARDS / TILES VIEW (Mobile-First Touch Cards) ── */
              <div className="portfolio-cards-grid">
                {(() => {
                  const holdingsList = getFilteredSortedPortfolioHoldings();

                  if (holdingsList.length === 0 && (searchQuery.trim() || portfolioStrategyFilter !== 'ALL' || portfolioFavoritesOnly || activeMultiFilterCount > 0)) {
                    return (
                      <div style={{ textAlign: 'center', padding: '32px 16px', color: '#64748b', gridColumn: '1 / -1' }}>
                        <div style={{ fontSize: '24px', marginBottom: '6px' }}>🔍</div>
                        <div style={{ fontWeight: 600 }}>
                          No holdings matched {portfolioFavoritesOnly ? 'Favorites Only' : ''} {activeMultiFilterCount > 0 ? `(${activeMultiFilterCount} multi-filters)` : ''} {portfolioStrategyFilter !== 'ALL' ? `strategy filter "${portfolioStrategyFilter}"` : ''} {searchQuery ? `& search "${searchQuery}"` : ''}
                        </div>
                        <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', marginTop: '8px', flexWrap: 'wrap' }}>
                          {activeMultiFilterCount > 0 && (
                            <button type="button" className="btn-outline" style={{ fontSize: '11px', padding: '4px 12px' }} onClick={clearAllMultiFilters}>
                              Clear Multi-Filters
                            </button>
                          )}
                          {portfolioFavoritesOnly && (
                            <button 
                              type="button" 
                              className="btn-outline" 
                              style={{ fontSize: '11px', padding: '4px 12px' }} 
                              onClick={() => setPortfolioFavoritesOnly(false)}
                            >
                              Show All Holdings
                            </button>
                          )}
                          {portfolioStrategyFilter !== 'ALL' && (
                            <button 
                              type="button" 
                              className="btn-outline" 
                              style={{ fontSize: '11px', padding: '4px 12px' }} 
                              onClick={() => setPortfolioStrategyFilter('ALL')}
                            >
                              Clear Strategy Filter
                            </button>
                          )}
                          {searchQuery.trim() && (
                            <button 
                              type="button" 
                              className="btn-outline" 
                              style={{ fontSize: '11px', padding: '4px 12px' }} 
                              onClick={() => setSearchQuery('')}
                            >
                              Clear Search
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  }

                  return holdingsList.map((h: any) => {
                    const pos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === h.symbol) || null;
                    const cmp = pos?.cmp || 0;
                    const pnlPercent = h.avgBuyPrice > 0 && cmp > 0 ? (((cmp - h.avgBuyPrice) / h.avgBuyPrice) * 100) : 0;
                    const pnlAmount = cmp > 0 ? ((cmp - h.avgBuyPrice) * h.quantity) : 0;
                    const starRating = pos?.starRating || 0;
                    const totalInvestedInStock = pos?.totalInvested || h.investedAmount;
                    const {
                      topSatEnabled,
                      lowerSatEnabled,
                      effectiveCap,
                      effectiveLowerCap,
                      isCapReached,
                      capFillPercent,
                      capRoom,
                      isCoreFloorProtected
                    } = getStockCapMetrics(h.symbol, totalInvestedInStock, pos);

                    // Strategy Status
                    const isRigorous = strategyForm.portfolioMode === 'RIGOROUS';
                    const buyDipThreshold = isRigorous ? Number(strategyForm.rigorousDipPercent || 2.5) : Number(strategyForm.buyDipThresholdPercent || 10);
                    const sellProfitThreshold = isRigorous ? Number(strategyForm.rigorousProfitPercent || 5.0) : Number(strategyForm.sellProfitThresholdPercent || 20);
                    const isDip = (pos?.strategyStatus === 'BUY_DIP' || pnlPercent <= -buyDipThreshold) && !isCapReached && cmp > 0;
                    const isProfitMet = !isCoreFloorProtected && (pos?.strategyStatus === 'PROFIT_TARGET_MET' || pos?.strategyStatus === 'SELL_PROFIT' || pnlPercent >= sellProfitThreshold) && cmp > 0;
                    const isAdvisoryExit = pos?.strategyStatus === 'ADVISORY_EXIT' || pos?.advisoryStatus === 'TRIGGERED' || /SELL|EXIT|REMOVED/.test(String(pos?.advisoryAction || '').toUpperCase());

                    return (
                      <div
                        className="portfolio-stock-card is-clickable-card"
                        key={h.id}
                        onClick={() => openStockIntel(h.symbol, pos?.companyName || h.companyName)}
                        style={{ cursor: 'pointer' }}
                        title="Click anywhere on card for Growth, DVM, Mutual Funds, Promoters & Holding details"
                      >
                        {/* Card Header: Symbol, Demat, Rating Left | Star, Mute & CMP Right */}
                        <div className="portfolio-card-header">
                          <div className="portfolio-card-title-group">
                            <div className="portfolio-card-symbol-row">
                              <span
                                className="portfolio-card-symbol"
                                style={{ textDecoration: 'underline', textDecorationStyle: 'dotted' }}
                              >
                                {h.symbol}
                              </span>
                              {(stockIntelMap[(h.symbol || '').toUpperCase()]?.progressSummary?.criticalEventCount || 0) > 0 && (
                                <span
                                  style={{ fontSize: '9px', background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b', borderRadius: '4px', padding: '1px 5px', fontWeight: 700 }}
                                  title="Transition / Acquisition detected — click card for details"
                                >
                                  🔔 M&amp;A / Trans
                                </span>
                              )}
                              <span className="portfolio-card-demat">{h.dematAccount}</span>
                              {starRating > 0 ? (
                                <span className="portfolio-card-stars">⭐ {starRating}★</span>
                              ) : (
                                <span className="portfolio-card-unrated">Unrated</span>
                              )}
                              {userExcludedStocks.includes((h.symbol || '').toUpperCase()) && (
                                <span style={{ fontSize: '10px', background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5', borderRadius: '4px', padding: '1px 5px', fontWeight: 700 }}>
                                  🔕 Muted
                                </span>
                              )}
                            </div>
                            <div className="portfolio-card-company-name" title={pos?.companyName || h.companyName || ''}>
                              {pos?.companyName || h.companyName || h.symbol}
                            </div>
                          </div>
                          <div className="portfolio-card-price-group">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '4px', marginBottom: '2px' }}>
                              <button
                                type="button"
                                className={`mute-stock-btn ${userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? 'is-muted' : ''}`}
                                onClick={(e) => handleToggleExcludedStock(h.symbol, e)}
                                title={userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? `Unmute ${h.symbol} notifications` : `De-star / Mute ${h.symbol} notifications for ${currentUserId}`}
                              >
                                {userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? '🔕' : '🔔'}
                              </button>
                              <button
                                type="button"
                                className={`star-favorite-btn ${userFavorites.includes((h.symbol || '').toUpperCase()) ? 'is-favorited' : ''}`}
                                onClick={(e) => handleToggleFavorite(h.symbol, e)}
                                title={userFavorites.includes((h.symbol || '').toUpperCase()) ? `Remove ${h.symbol} from ${currentUserId} Watchlist` : `Star ${h.symbol} as Priority Favorite for ${currentUserId}`}
                                style={{ fontSize: '16px', padding: '0 2px' }}
                              >
                                {userFavorites.includes((h.symbol || '').toUpperCase()) ? '★' : '☆'}
                              </button>
                            </div>
                            <div className="portfolio-card-cmp">
                              {cmp > 0 ? (
                                <>
                                  <span className="pulse-dot" style={{ width: '6px', height: '6px', backgroundColor: '#22c55e', display: 'inline-block' }}></span>
                                  <span>₹{cmp.toLocaleString('en-IN')}</span>
                                </>
                              ) : (
                                <span style={{ color: '#94a3b8', fontSize: '12px' }}>Fetching...</span>
                              )}
                            </div>
                            {pos?.dayChangePercent !== undefined && pos?.dayChangePercent !== null && cmp > 0 && (
                              <div className={`portfolio-card-daychange ${pos.dayChangePercent >= 0 ? 'positive' : 'negative'}`}>
                                ({pos.dayChangePercent >= 0 ? '+' : ''}{pos.dayChangePercent}%)
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Card 3-Stat Grid */}
                        <div className="portfolio-card-stats-grid">
                          <div className="portfolio-card-stat">
                            <span className="stat-label">Qty &amp; Avg</span>
                            <span className="stat-value">{h.quantity} sh</span>
                            <span className="stat-sub">@ ₹{h.avgBuyPrice.toLocaleString('en-IN')}</span>
                          </div>
                          <div className="portfolio-card-stat">
                            <span className="stat-label">Invested / Cur</span>
                            <span className="stat-value">₹{h.investedAmount.toLocaleString('en-IN')}</span>
                            <span className="stat-sub">Cur: ₹{Math.round(cmp * h.quantity).toLocaleString('en-IN')}</span>
                          </div>
                          <div className="portfolio-card-stat">
                            <span className="stat-label">Unrealized P&amp;L</span>
                            <span className={`stat-value ${pnlPercent >= 0 ? 'text-profit' : 'text-loss'}`}>
                              {pnlPercent >= 0 ? '+' : ''}{pnlPercent.toFixed(1)}%
                            </span>
                            <span className={`stat-sub ${pnlAmount >= 0 ? 'text-profit' : 'text-loss'}`}>
                              {pnlAmount >= 0 ? '+' : ''}₹{Math.round(pnlAmount).toLocaleString('en-IN')}
                            </span>
                          </div>
                        </div>

                        {/* Growth, Durability, Valuation, Momentum & Last Synced */}
                        {renderCardIntelStrip(h.symbol)}

                        {/* Conviction Cap Saturation Progress Bar */}
                        <div className="portfolio-card-cap-box">
                          <div className="portfolio-cap-bar">
                            <div
                              className="portfolio-cap-fill"
                              style={{
                                width: topSatEnabled ? `${capFillPercent}%` : '100%',
                                background: !topSatEnabled ? '#10b981' : (isCapReached ? '#f59e0b' : '#4f46e5'),
                                opacity: !topSatEnabled ? 0.35 : 1
                              }}
                            />
                          </div>
                          <div className="portfolio-card-cap-meta">
                            <span className="cap-meta-text">
                              {topSatEnabled ? (
                                <>
                                  ₹{(totalInvestedInStock / 1000).toFixed(0)}k / ₹{(effectiveCap / 1000).toFixed(0)}k
                                  <strong style={{ marginLeft: '4px', color: isCapReached ? '#d97706' : '#4f46e5' }}>
                                    ({isCapReached ? 'SATURATED' : `${capFillPercent}%`})
                                  </strong>
                                </>
                              ) : (
                                <>
                                  ₹{(totalInvestedInStock / 1000).toFixed(0)}k
                                  <strong style={{ marginLeft: '4px', color: '#047857' }}>
                                    (♾️ Top Cap Off)
                                  </strong>
                                </>
                              )}
                              {lowerSatEnabled && effectiveLowerCap > 0 && (
                                <span style={{ marginLeft: '6px', fontSize: '10px', fontWeight: 700, color: isCoreFloorProtected ? '#0369a1' : '#64748b' }}>
                                  • Floor ₹{(effectiveLowerCap / 1000).toFixed(0)}k
                                </span>
                              )}
                            </span>
                            <div className="cap-meta-actions">
                              <span className="cap-meta-room">
                                {!topSatEnabled
                                  ? 'Unlimited Buy'
                                  : (isCapReached ? 'Max Full' : `Room: ₹${(capRoom ?? Math.max(0, effectiveCap - totalInvestedInStock)).toLocaleString('en-IN')}`)}
                              </span>
                              <button
                                type="button"
                                className="btn-edit-cap-compact"
                                onClick={(e) => { e.stopPropagation(); handleEditStockSaturation(h.symbol, effectiveCap, totalInvestedInStock, pos); }}
                                title="Edit Top Cap & Lower Bottom Floor for this stock"
                              >
                                ✏️ Edit Cap
                              </button>
                            </div>
                          </div>
                        </div>

                        {/* Card Footer: Strategy Alert Badge & Action Buttons */}
                        <div className="portfolio-card-footer">
                          <div className="portfolio-card-strategy-status">
                            {isAdvisoryExit ? (
                              <span className="portfolio-strategy-badge sell_profit">🚨 Advisory Exit</span>
                            ) : isProfitMet ? (
                              <span className="portfolio-strategy-badge sell_profit">🎯 Profit Target Met</span>
                            ) : isDip ? (
                              <span className="portfolio-strategy-badge buy_dip">🟢 Dip Buy Eligible</span>
                            ) : isCoreFloorProtected ? (
                              <span
                                className="portfolio-strategy-badge hold"
                                style={{ background: '#e0f2fe', color: '#0369a1', border: '1px solid #7dd3fc' }}
                                title={`Core Floor ₹${effectiveLowerCap.toLocaleString('en-IN')} protected: profit surges won't trigger sell; buy dips & explicit Sell/Exit alerts notify normally.`}
                              >
                                🛡️ Core Floor Kept
                              </span>
                            ) : isCapReached ? (
                              <span className="portfolio-strategy-badge cap_reached">⚪ Cap Reached</span>
                            ) : (
                              <span className="portfolio-strategy-badge hold">🟡 Holding</span>
                            )}
                          </div>
                          <div className="portfolio-card-action-btns">
                            <button
                              type="button"
                              className="portfolio-card-action-btn edit"
                              onClick={(e) => { e.stopPropagation(); handleOpenEditHolding(h); }}
                              title="Edit holding"
                            >
                              ✏️ Edit
                            </button>
                            <button
                              type="button"
                              className="portfolio-card-action-btn delete"
                              onClick={(e) => { e.stopPropagation(); handleDeleteHolding(h.id); }}
                              title="Delete holding"
                            >
                              🗑️
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            ) : (
              /* ── TABLE VIEW (Spreadsheet / Full Data Grid) ── */
              <table className="portfolio-table">
                <thead>
                  <tr>
                    <th>Stock / Symbol</th>
                    <th>Demat Account</th>
                    <th>Qty &amp; Avg Buy</th>
                    <th>Invested</th>
                    <th>Live CMP</th>
                    <th>P&amp;L (%)</th>
                    <th>Conviction Cap</th>
                    <th>Strategy Status</th>
                    <th style={{ textAlign: 'center' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const holdingsList = getFilteredSortedPortfolioHoldings();

                    if (holdingsList.length === 0 && (searchQuery.trim() || portfolioStrategyFilter !== 'ALL' || portfolioFavoritesOnly || activeMultiFilterCount > 0)) {
                      return (
                        <tr>
                          <td colSpan={9} style={{ textAlign: 'center', padding: '32px 16px', color: '#64748b' }}>
                            <div style={{ fontSize: '20px', marginBottom: '6px' }}>🔍</div>
                            <div style={{ fontWeight: 600 }}>
                              No holdings matched {portfolioFavoritesOnly ? 'Favorites Only' : ''} {activeMultiFilterCount > 0 ? `(${activeMultiFilterCount} multi-filters)` : ''} {portfolioStrategyFilter !== 'ALL' ? `strategy filter "${portfolioStrategyFilter}"` : ''} {searchQuery ? `& search "${searchQuery}"` : ''}
                            </div>
                            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', marginTop: '8px', flexWrap: 'wrap' }}>
                              {activeMultiFilterCount > 0 && (
                                <button type="button" className="btn-outline" style={{ fontSize: '11px', padding: '3px 10px' }} onClick={clearAllMultiFilters}>
                                  Clear Multi-Filters
                                </button>
                              )}
                              {portfolioFavoritesOnly && (
                                <button 
                                  type="button" 
                                  className="btn-outline" 
                                  style={{ fontSize: '11px', padding: '3px 10px' }} 
                                  onClick={() => setPortfolioFavoritesOnly(false)}
                                >
                                  Show All Holdings
                                </button>
                              )}
                              {portfolioStrategyFilter !== 'ALL' && (
                                <button 
                                  type="button" 
                                  className="btn-outline" 
                                  style={{ fontSize: '11px', padding: '3px 10px' }} 
                                  onClick={() => setPortfolioStrategyFilter('ALL')}
                                >
                                  Clear Strategy Filter
                                </button>
                              )}
                              {searchQuery.trim() && (
                                <button 
                                  type="button" 
                                  className="btn-outline" 
                                  style={{ fontSize: '11px', padding: '3px 10px' }} 
                                  onClick={() => setSearchQuery('')}
                                >
                                  Clear Search
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    }

                    return holdingsList.map((h: any) => {
                      const pos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => p.symbol === h.symbol) || null;
                      const cmp = pos?.cmp || 0;
                      const pnlPercent = h.avgBuyPrice > 0 && cmp > 0 ? (((cmp - h.avgBuyPrice) / h.avgBuyPrice) * 100) : 0;
                      const pnlAmount = cmp > 0 ? ((cmp - h.avgBuyPrice) * h.quantity) : 0;
                      const starRating = pos?.starRating || 0;
                      const totalInvestedInStock = pos?.totalInvested || h.investedAmount;
                      const {
                        topSatEnabled,
                        lowerSatEnabled,
                        effectiveCap,
                        effectiveLowerCap,
                        isCapReached,
                        capFillPercent,
                        capRoom,
                        isCoreFloorProtected
                      } = getStockCapMetrics(h.symbol, totalInvestedInStock, pos);

                      // Strategy Status
                      const isRigorous = strategyForm.portfolioMode === 'RIGOROUS';
                      const buyDipThreshold = isRigorous ? Number(strategyForm.rigorousDipPercent || 2.5) : Number(strategyForm.buyDipThresholdPercent || 10);
                      const sellProfitThreshold = isRigorous ? Number(strategyForm.rigorousProfitPercent || 5.0) : Number(strategyForm.sellProfitThresholdPercent || 20);
                      const isDip = (pos?.strategyStatus === 'BUY_DIP' || pnlPercent <= -buyDipThreshold) && !isCapReached && cmp > 0;
                      const isProfitMet = !isCoreFloorProtected && (pos?.strategyStatus === 'PROFIT_TARGET_MET' || pos?.strategyStatus === 'SELL_PROFIT' || pnlPercent >= sellProfitThreshold) && cmp > 0;
                      const isAdvisoryExit = pos?.strategyStatus === 'ADVISORY_EXIT' || pos?.advisoryStatus === 'TRIGGERED' || /SELL|EXIT|REMOVED/.test(String(pos?.advisoryAction || '').toUpperCase());

                      return (
                        <tr
                          key={h.id}
                          onClick={() => openStockIntel(h.symbol, pos?.companyName || h.companyName)}
                          style={{ cursor: 'pointer' }}
                          title="Click row for Growth, DVM, Mutual Funds, Promoters & Holding details"
                        >
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <div
                                className="portfolio-stock-name"
                                style={{ textDecoration: 'underline', textDecorationStyle: 'dotted' }}
                              >
                                {h.symbol}
                              </div>
                              {(stockIntelMap[(h.symbol || '').toUpperCase()]?.progressSummary?.criticalEventCount || 0) > 0 && (
                                <span
                                  style={{ fontSize: '9px', background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b', borderRadius: '3px', padding: '0 4px', fontWeight: 700 }}
                                >
                                  🔔 M&amp;A
                                </span>
                              )}
                              {userFavorites.includes((h.symbol || '').toUpperCase()) && (
                                <span style={{ fontSize: '9px', background: '#fef3c7', color: '#92400e', border: '1px solid #f59e0b', borderRadius: '3px', padding: '0 4px', fontWeight: 700 }}>
                                  Fav
                                </span>
                              )}
                              {userExcludedStocks.includes((h.symbol || '').toUpperCase()) && (
                                <span style={{ fontSize: '9px', background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5', borderRadius: '3px', padding: '0 4px', fontWeight: 700 }}>
                                  Muted
                                </span>
                              )}
                            </div>
                            <div className="portfolio-stock-company">
                              {starRating > 0 ? `⭐ ${starRating}★ Conviction` : 'Unrated'}
                              {pos?.companyName ? ` • ${pos.companyName}` : ''}
                            </div>
                            {renderCardIntelStrip(h.symbol, true)}
                          </td>
                          <td>
                            <span style={{ background: '#f1f5f9', padding: '3px 8px', borderRadius: '4px', fontSize: '11px', fontWeight: 600, color: '#334155' }}>
                              {h.dematAccount}
                            </span>
                          </td>
                          <td>
                            <div style={{ fontWeight: 600 }}>{h.quantity} shares</div>
                            <div style={{ fontSize: '11px', color: '#64748b' }}>@ ₹{h.avgBuyPrice.toLocaleString('en-IN')}</div>
                          </td>
                          <td style={{ fontWeight: 700 }}>
                            ₹{h.investedAmount.toLocaleString('en-IN')}
                          </td>
                          <td>
                            <div style={{ fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '4px' }}>
                              {cmp > 0 ? (
                                <>
                                  <span className="pulse-dot" style={{ width: '6px', height: '6px', backgroundColor: '#22c55e', display: 'inline-block' }}></span>
                                  <span>₹{cmp.toLocaleString('en-IN')}</span>
                                </>
                              ) : (
                                <span style={{ color: '#94a3b8', fontSize: '12px' }}>Fetching...</span>
                              )}
                            </div>
                            {pos?.dayChangePercent !== undefined && pos?.dayChangePercent !== null && cmp > 0 && (
                              <div style={{ fontSize: '11px', color: pos.dayChangePercent >= 0 ? '#16a34a' : '#dc2626' }}>
                                ({pos.dayChangePercent >= 0 ? '+' : ''}{pos.dayChangePercent}%)
                              </div>
                            )}
                          </td>
                          <td>
                            <div style={{ fontWeight: 700, color: pnlPercent >= 0 ? '#16a34a' : '#dc2626' }}>
                              {pnlPercent >= 0 ? '+' : ''}{pnlPercent.toFixed(1)}%
                            </div>
                            <div style={{ fontSize: '11px', color: pnlAmount >= 0 ? '#16a34a' : '#dc2626' }}>
                              {pnlAmount >= 0 ? '+' : ''}₹{Math.round(pnlAmount).toLocaleString('en-IN')}
                            </div>
                          </td>
                          <td>
                            <div className="portfolio-cap-container">
                              <div className="portfolio-cap-bar">
                                <div
                                  className="portfolio-cap-fill"
                                  style={{
                                    width: topSatEnabled ? `${capFillPercent}%` : '100%',
                                    background: !topSatEnabled ? '#10b981' : (isCapReached ? '#f59e0b' : '#4f46e5'),
                                    opacity: !topSatEnabled ? 0.35 : 1
                                  }}
                                />
                              </div>
                              <div className="portfolio-cap-text" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                {topSatEnabled ? (
                                  <>
                                    <span>₹{(totalInvestedInStock / 1000).toFixed(0)}k / ₹{(effectiveCap / 1000).toFixed(0)}k</span>
                                    <span style={{ fontWeight: 700, color: isCapReached ? '#d97706' : '#4f46e5' }}>
                                      {isCapReached ? '🎯 SATURATED' : `${capFillPercent}%`}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <span>₹{(totalInvestedInStock / 1000).toFixed(0)}k</span>
                                    <span style={{ fontWeight: 700, color: '#047857' }}>♾️ Top Off</span>
                                  </>
                                )}
                              </div>
                              <div style={{ marginTop: '3px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '4px' }}>
                                <span style={{ fontSize: '10px', color: '#64748b' }}>
                                  {!topSatEnabled
                                    ? (lowerSatEnabled ? `Floor: ₹${(effectiveLowerCap / 1000).toFixed(0)}k` : 'Unlimited Buy')
                                    : (isCapReached ? 'Max saturation reached' : `Room: ₹${(capRoom ?? Math.max(0, effectiveCap - totalInvestedInStock)).toLocaleString('en-IN')}`)}
                                  {topSatEnabled && lowerSatEnabled ? ` • Floor ₹${(effectiveLowerCap / 1000).toFixed(0)}k` : ''}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); handleEditStockSaturation(h.symbol, effectiveCap, totalInvestedInStock, pos); }}
                                  title="Edit Top Cap & Lower Bottom Floor for this stock"
                                  style={{
                                    fontSize: '9px',
                                    padding: '1px 5px',
                                    borderRadius: '4px',
                                    border: '1px solid #cbd5e1',
                                    background: '#f8fafc',
                                    cursor: 'pointer',
                                    color: '#475569'
                                  }}
                                >
                                  ✏️ Edit Cap
                                </button>
                              </div>
                            </div>
                          </td>
                          <td>
                            {isAdvisoryExit ? (
                              <span className="portfolio-strategy-badge sell_profit" title="WhatsApp / Advisory issued SELL/EXIT call for this stock">
                                🚨 Advisory Exit
                              </span>
                            ) : isProfitMet ? (
                              <span className="portfolio-strategy-badge sell_profit" title={`Profit target of +${sellProfitThreshold}% met. Consider booking profit!`}>
                                🎯 Profit Target Met
                              </span>
                            ) : isDip ? (
                              <span className="portfolio-strategy-badge buy_dip" title={`CMP down ${Math.abs(pnlPercent).toFixed(1)}% and cap has room. Recommend accumulating next tranche!`}>
                                🟢 Dip Buy Eligible
                              </span>
                            ) : isCoreFloorProtected ? (
                              <span
                                className="portfolio-strategy-badge hold"
                                style={{ background: '#e0f2fe', color: '#0369a1', border: '1px solid #7dd3fc' }}
                                title={`Core Floor ₹${effectiveLowerCap.toLocaleString('en-IN')} protected: profit surges suppressed; buy dips & explicit Sell/Exit alerts trigger normally.`}
                              >
                                🛡️ Core Floor Kept
                              </span>
                            ) : isCapReached ? (
                              <span className="portfolio-strategy-badge cap_reached" title="Capital saturation cap reached. Buy alerts paused.">
                                ⚪ Cap Reached
                              </span>
                            ) : (
                              <span className="portfolio-strategy-badge hold" title="Within normal fluctuation range.">
                                🟡 Holding
                              </span>
                            )}
                          </td>
                          <td style={{ textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                            <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                              <button
                                type="button"
                                className={`star-favorite-btn ${userFavorites.includes((h.symbol || '').toUpperCase()) ? 'is-favorited' : ''}`}
                                onClick={(e) => handleToggleFavorite(h.symbol, e)}
                                title={userFavorites.includes((h.symbol || '').toUpperCase()) ? `Remove ${h.symbol} from ${currentUserId} Watchlist` : `Star ${h.symbol} as Priority Favorite for ${currentUserId}`}
                                style={{ fontSize: '15px', padding: '2px 4px' }}
                              >
                                {userFavorites.includes((h.symbol || '').toUpperCase()) ? '★' : '☆'}
                              </button>
                              <button
                                type="button"
                                className={`mute-stock-btn ${userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? 'is-muted' : ''}`}
                                onClick={(e) => handleToggleExcludedStock(h.symbol, e)}
                                title={userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? `Unmute ${h.symbol} notifications` : `De-star / Mute ${h.symbol} notifications`}
                              >
                                {userExcludedStocks.includes((h.symbol || '').toUpperCase()) ? '🔕' : '🔔'}
                              </button>
                              <button
                                type="button"
                                className="btn-outline"
                                style={{ padding: '3px 8px', fontSize: '11px' }}
                                onClick={(e) => { e.stopPropagation(); handleOpenEditHolding(h); }}
                                title="Edit holding quantity or buy price"
                              >
                                ✏️
                              </button>
                              <button
                                type="button"
                                className="btn-outline"
                                style={{ padding: '3px 8px', fontSize: '11px', color: '#dc2626', borderColor: '#fca5a5' }}
                                onClick={(e) => { e.stopPropagation(); handleDeleteHolding(h.id); }}
                                title="Delete holding"
                              >
                                🗑️
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    });
                  })()}
                </tbody>
              </table>
            )}
          </div>
        </div>
      ) : (
        /* 13. Signals Container: Supports both Touch Cards & Full Table */
        <div className={`signals-container view-${viewMode}`}>
          {/* Header Bar with Live Signal Count and View Mode Switcher */}
          <div className="signals-view-header">
            <div className="signals-count-info">
              <span className="signals-count-badge">{filteredSignals.length}</span>
              <span className="signals-count-text">
                {filteredSignals.length === 1 ? 'Trade Signal' : 'Trade Signals'}
                {activeTab !== 'all' && ` • Tab: ${activeTab.toUpperCase()}`}
              </span>
            </div>
            <div className="signals-view-switcher">
              <button
                type="button"
                className={`view-switch-btn ${viewMode === 'cards' ? 'active' : ''}`}
                onClick={() => handleSetViewMode('cards')}
                title="Cards View (Zero horizontal scroll on mobile)"
              >
                📱 Cards
              </button>
              <button
                type="button"
                className={`view-switch-btn ${viewMode === 'table' ? 'active' : ''}`}
                onClick={() => handleSetViewMode('table')}
                title="Table View (Desktop / Spreadsheet)"
              >
                📋 Table
              </button>
            </div>
          </div>

          {isLoading && signals.length === 0 ? (
            <div style={{ padding: '60px 20px', textAlign: 'center', color: '#4f46e5' }}>
              <div style={{ fontSize: '32px', marginBottom: '12px' }}>⏳</div>
              <div style={{ fontWeight: 600, fontSize: '16px' }}>Loading Live Trade Signals & Market Quotes...</div>
              <div style={{ fontSize: '13px', color: '#6b7280', marginTop: '6px' }}>Connecting to Multi-DB & refreshing live CMPs...</div>
            </div>
          ) : filteredSignals.length === 0 ? (
            <div style={{ padding: '40px 20px', textAlign: 'center', color: '#9ca3af' }}>
              <div style={{ fontSize: '24px', marginBottom: '8px' }}>🔍</div>
              <div>No stock signals found matching your current filter.</div>
              <div style={{ fontSize: '12px', marginTop: '4px' }}>Try switching the tab to "All" or adjusting the star rating filter above.</div>
            </div>
          ) : (
            <>
              {/* Touch-Friendly Mobile Cards View */}
              <div className="mobile-signals-cards">
                {filteredSignals.map((sig) => {
                  const isBuy = sig.action === 'BUY';
                  const isSell = sig.action?.includes('SELL') || sig.action?.includes('EXIT');
                  const cardClass = isBuy ? 'buy-card' : isSell ? 'sell-card' : 'watch-card';
                  const star = Number(sig.rating || 0);
                  const isResolvingThis = resolvingId === sig.id;
                  const isExpanded = Boolean(expandedCardIds[sig.id]);
                  const isTooltipOpen = activeTooltipId === sig.id;
                  const safeZoneBadge = getSafeZoneCrossBadge(sig);
                  const isFav = userFavorites.includes(sig.symbol?.toUpperCase());
                  const isMuted = userExcludedStocks.includes(sig.symbol?.toUpperCase());

                  const shortStatusText = sig.isExpired 
                    ? '⛔ EXPIRED' 
                    : (sig.status === 'IN_BUY_RANGE' ? '🟢 In Range' 
                    : (sig.status === 'TRIGGERED' ? '🎯 Exit Met' 
                    : (sig.status === 'ABOVE_ENTRY' ? '⚠️ Above Range' 
                    : (sig.status === 'SL_HIT' ? '🛑 SL Hit' 
                    : (sig.status === 'TGT1_HIT' ? '🏆 Tgt Met' 
                    : (sig.status || 'Active'))))));

                  return (
                    <div
                      key={sig.id}
                      className={`mobile-signal-card is-clickable-card ${cardClass} ${isFav ? 'is-favorite-card' : ''} ${isExpanded ? 'is-expanded' : 'is-compact'}`}
                      onClick={() => openStockIntel(sig.symbol, sig.companyName)}
                      style={{ cursor: 'pointer' }}
                      title="Click anywhere on card for Growth, DVM, Mutual Funds, Promoters & Research"
                    >
                      {/* Compact Header Line */}
                      <div className="mobile-card-compact-header">
                        <div className="mobile-card-primary-info">
                          <span
                            className="mobile-card-symbol"
                            style={{ textDecoration: 'underline', textDecorationStyle: 'dotted' }}
                          >
                            {sig.symbol}
                          </span>
                          {(stockIntelMap[(sig.symbol || '').toUpperCase()]?.progressSummary?.criticalEventCount || 0) > 0 && (
                            <span
                              style={{ background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, fontSize: '9px' }}
                            >
                              🔔 M&amp;A
                            </span>
                          )}
                          {isFav && (
                            <span className="favorite-badge-pill" style={{ background: '#fef3c7', color: '#92400e', border: '1px solid #f59e0b', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, fontSize: '9px' }}>
                              ⭐ Fav
                            </span>
                          )}
                          {isMuted && (
                            <span style={{ background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, fontSize: '9px' }}>
                              🔕 Muted
                            </span>
                          )}
                          {star > 0 && !(sig.isExitCall || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(sig.action) || sig.isExpired) && (
                            <span className="mobile-card-stars">{'⭐'.repeat(star)} ({star}★)</span>
                          )}
                          {star > 0 && (sig.isExitCall || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(sig.action) || sig.isExpired) && (
                            <span style={{ fontSize: '10px', color: '#94a3b8', fontWeight: 600 }}>({star}★ prior)</span>
                          )}
                          <span className={`badge-action ${sig.action?.toLowerCase() || 'watch'}`}>
                            {sig.action}
                          </span>
                          {(sig.whatsappGroup === 'Watchlist' || sig.source?.toLowerCase().includes('watchlist')) ? (
                            <span className="source-watchlist-pill" style={{ background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, fontSize: '9px' }}>
                              📋 Watchlist
                            </span>
                          ) : (sig.whatsappGroup === 'SOIC' || sig.source?.toLowerCase().includes('soic')) ? (
                            <span className="source-soic-pill" style={{ background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, fontSize: '9px' }}>
                              ⚡ SOIC
                            </span>
                          ) : (
                            <span className="source-secondary-pill" style={{ fontSize: '9px', padding: '1px 5px' }}>
                              {sig.sourceLabel || sig.source}
                            </span>
                          )}
                        </div>

                        {/* Right: Favorite Star, Mute, Compact Status Pill & Action Buttons */}
                        <div className="mobile-card-action-cluster">
                          <div className="status-with-info-cluster">
                            <span className={`badge-status-compact ${sig.isExpired ? 'expired' : (sig.status?.toLowerCase() || 'active')}`}>
                              {shortStatusText}
                            </span>
                            <button
                              type="button"
                              className={`btn-info-icon ${isTooltipOpen ? 'active' : ''}`}
                              onClick={(e) => toggleCardTooltip(sig.id, e)}
                              title="Click for full status explanation & history"
                            >
                              ⓘ
                            </button>
                          </div>
                          <button
                            type="button"
                            className={`star-favorite-btn ${isFav ? 'is-favorited' : ''}`}
                            onClick={(e) => handleToggleFavorite(sig.symbol, e)}
                            title={isFav ? `Remove ${sig.symbol} from ${currentUserId} Watchlist` : `Add ${sig.symbol} to ${currentUserId} Watchlist`}
                          >
                            {isFav ? '★' : '☆'}
                          </button>
                          <button
                            type="button"
                            className={`mute-stock-btn ${isMuted ? 'is-muted' : ''}`}
                            onClick={(e) => handleToggleExcludedStock(sig.symbol, e)}
                            title={isMuted ? `Unmute ${sig.symbol} alerts` : `De-star / Mute ${sig.symbol} alerts`}
                          >
                            {isMuted ? '🔕' : '🔔'}
                          </button>
                          <button
                            type="button"
                            className="btn-toggle-show-more"
                            onClick={(e) => { e.stopPropagation(); toggleCardExpanded(sig.id); }}
                            title={isExpanded ? 'Collapse extra details' : 'Expand full details'}
                          >
                            {isExpanded ? 'Less ▴' : 'More ▾'}
                          </button>
                        </div>
                      </div>

                      {/* Pricing Row (Single compact row) */}
                      <div className="mobile-card-compact-prices">
                        <div className="compact-price-item">
                          <span className="compact-price-label">{sig.action === 'BUY' ? 'Call Lvl:' : 'Exit Lvl:'}</span>
                          <span className="compact-price-value">₹{sig.entryPrice || sig.entryMax || sig.entryMin || '-'}</span>
                        </div>
                        <span className="compact-price-divider">•</span>
                        <div className="compact-price-item">
                          <span className="compact-price-label">Live CMP:</span>
                          <span className="compact-price-value" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            {sig.currentCMP ? (
                              <>
                                <span>₹{sig.currentCMP}</span>
                                {sig.dayChangePercent !== undefined && sig.dayChangePercent !== null && (
                                  <span className={`cmp-change ${sig.dayChangePercent >= 0 ? 'pos' : 'neg'}`} style={{ fontSize: '11px', fontWeight: 700 }}>
                                    ({sig.dayChangePercent >= 0 ? '+' : ''}{sig.dayChangePercent}%)
                                  </span>
                                )}
                              </>
                            ) : (
                              <span style={{ fontSize: '12px', color: '#9ca3af' }}>Pending</span>
                            )}
                          </span>
                        </div>
                        {safeZoneBadge && (
                          <div className="compact-safe-zone-tag">
                            {safeZoneBadge.label}
                          </div>
                        )}
                      </div>

                      {/* Growth, Durability, Valuation, Momentum & Last Synced */}
                      {renderCardIntelStrip(sig.symbol)}

                      {/* 'i' Info Tooltip / Callout (Opened via ⓘ icon) */}
                      {isTooltipOpen && (
                        <div className="mobile-card-tooltip-popover" onClick={(e) => e.stopPropagation()}>
                          <div className="tooltip-header">
                            <span style={{ fontWeight: 700, fontSize: '11px' }}>Status & Transition Details</span>
                            <button type="button" className="btn-close-tooltip" onClick={(e) => toggleCardTooltip(sig.id, e)}>✕</button>
                          </div>
                          <div className="tooltip-body">
                            <p className="tooltip-reason">{sig.statusReason || 'Signal currently tracked against live market CMP.'}</p>
                            {sig.previousStatus && sig.previousStatus !== sig.status && (
                              <div className="tooltip-history-row">
                                <span className="tooltip-badge-pill">🔄 State Transition: <strong>{sig.previousStatus}</strong> ➔ <strong>{sig.status}</strong></span>
                              </div>
                            )}
                            {safeZoneBadge && (
                              <div className="tooltip-history-row">
                                <span className="tooltip-badge-pill" style={{ background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0', lineHeight: 1.4 }}>
                                  {safeZoneBadge.dipDetail ? `⚡ ${safeZoneBadge.dipDetail}${safeZoneBadge.shortLabel ? ' • ' + safeZoneBadge.shortLabel : ''}` : safeZoneBadge.label}
                                </span>
                              </div>
                            )}
                            {sig.isExpired && (
                              <div className="tooltip-history-row" style={{ color: '#b91c1c', fontSize: '11px', marginTop: '4px' }}>
                                🛑 WhatsApp exit issued. Buy is expired unless reinitiated in WhatsApp.
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Expandable Details Drawer (Opened via "Show More ▾") */}
                      {isExpanded && (
                        <div className="mobile-card-expandable-drawer">
                          <div className="drawer-row">
                            <span className="drawer-label">Company:</span>
                            <span className="drawer-val font-semibold">{sig.companyName || sig.symbol}</span>
                          </div>
                          <div className="drawer-row">
                            <span className="drawer-label">Horizon / Call:</span>
                            <span className="drawer-val">{sig.callType || 'SWING'} {sig.timeHorizon ? `(${sig.timeHorizon})` : ''}</span>
                          </div>
                          {sig.target1 && (
                            <div className="drawer-row">
                              <span className="drawer-label">Target:</span>
                              <span className="drawer-val">₹{sig.target1}</span>
                            </div>
                          )}
                          {sig.stopLoss && (
                            <div className="drawer-row">
                              <span className="drawer-label">Stop Loss:</span>
                              <span className="drawer-val">₹{sig.stopLoss}</span>
                            </div>
                          )}
                          <div className="drawer-footer-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className="btn-sources-badge"
                              onClick={(e) => { e.stopPropagation(); setSelectedStockForSources(sig); }}
                              title="Click to view comparative sources"
                            >
                              <span>📑</span> {getSourceRefButtonLabel(sig)}
                            </button>
                            {sig.requiresClarification && (
                              <button 
                                className="btn-resolve-pill"
                                onClick={(e) => { e.stopPropagation(); setResolvingId(sig.id); }}
                              >
                                ✏️ Resolve Ticker
                              </button>
                            )}
                          </div>
                          {sig.requiresClarification && isResolvingThis && (
                            <div style={{ display: 'flex', gap: '4px', marginTop: '8px' }} onClick={(e) => e.stopPropagation()}>
                              <input 
                                type="text" 
                                placeholder="Ticker (e.g. MOTHERSON)"
                                value={resolvedTickerInput}
                                onChange={(e) => setResolvedTickerInput(e.target.value)}
                                style={{ width: '110px', padding: '3px 6px', fontSize: '12px' }}
                              />
                              <button className="btn-primary" style={{ padding: '3px 8px', fontSize: '12px' }} onClick={() => handleResolveClarification(sig.id)}>Save</button>
                              <button className="btn-outline" style={{ padding: '3px 8px', fontSize: '12px' }} onClick={() => setResolvingId(null)}>✕</button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Full Data Table View with Horizontal Scroll */}
              <div className="signals-table-wrapper">
                <table className="signals-table">
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Symbol / Company</th>
                      <th>Rating</th>
                      <th>Call Level (₹)</th>
                      <th>Live CMP (₹)</th>
                      <th>Market Status</th>
                      <th>Source &amp; Horizon</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSignals.map((sig) => {
                      const actionClass = sig.action?.toLowerCase() || 'watch';
                      const statusClass = sig.status?.toLowerCase() || 'active';
                      const isResolvingThis = resolvingId === sig.id;
                      const star = Number(sig.rating || 0);
                      const isFav = userFavorites.includes(sig.symbol?.toUpperCase());
                      const isMuted = userExcludedStocks.includes(sig.symbol?.toUpperCase());

                      return (
                        <tr
                          key={sig.id}
                          onClick={() => openStockIntel(sig.symbol, sig.companyName)}
                          style={{ cursor: 'pointer', ...(sig.isExpired ? { background: '#fff5f5' } : (isMuted ? { background: '#fef2f2' } : (isFav ? { background: '#fffbeb' } : {}))) }}
                          title="Click row for Growth, DVM, Mutual Funds, Promoters & Research"
                        >
                          <td>
                            <span className={`badge-action ${sig.isExpired ? 'expired' : actionClass}`}>
                              {sig.action}
                            </span>
                            {sig.isExpired && (
                              <span style={{ display: 'block', fontSize: '10px', color: '#be123c', fontWeight: 700, marginTop: '2px' }}>
                                ⛔ EXPIRED
                              </span>
                            )}
                          </td>
                          <td>
                            <div className="symbol-name-col">
                              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                                <span
                                  className="symbol-code"
                                  style={{ textDecoration: 'underline', textDecorationStyle: 'dotted', color: '#1d4ed8' }}
                                >
                                  {sig.symbol}
                                </span>
                                {(stockIntelMap[(sig.symbol || '').toUpperCase()]?.progressSummary?.criticalEventCount || 0) > 0 && (
                                  <span
                                    style={{ fontSize: '9px', background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b', borderRadius: '3px', padding: '0 4px', fontWeight: 700 }}
                                    title="Acquisition or transition event detected"
                                  >
                                    🔔 M&amp;A
                                  </span>
                                )}
                                {isFav && (
                                  <span style={{ fontSize: '9px', background: '#fef3c7', color: '#92400e', border: '1px solid #f59e0b', borderRadius: '3px', padding: '0 3px', fontWeight: 700 }}>
                                    Fav
                                  </span>
                                )}
                                {isMuted && (
                                  <span style={{ fontSize: '9px', background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5', borderRadius: '3px', padding: '0 3px', fontWeight: 700 }}>
                                    Muted
                                  </span>
                                )}
                              </div>
                              <span className="company-sub">
                                {sig.companyName}
                              </span>
                              {renderCardIntelStrip(sig.symbol, true)}
                            </div>
                          </td>
                          <td>
                            {(sig.isExitCall || ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(sig.action) || sig.isExpired) ? (
                              <span style={{ color: '#94a3b8', fontSize: '11px', fontWeight: 600 }} title={`Exit call provided. Prior rating: ${star}★`}>
                                {star > 0 ? `(Prior ${star}★)` : '-'}
                              </span>
                            ) : star > 0 ? (
                              <span style={{ 
                                fontWeight: 700, 
                                color: star >= 4 ? '#d97706' : star === 3 ? '#16a34a' : '#64748b' 
                              }}>
                                {'⭐'.repeat(star)} ({star}★)
                              </span>
                            ) : (
                              <span style={{ color: '#9ca3af' }}>-</span>
                            )}
                          </td>
                          <td>
                            <strong style={{ fontSize: '15px' }}>
                              ₹{sig.entryPrice || sig.entryMax || sig.entryMin || '-'}
                            </strong>
                          </td>
                          <td>
                            {sig.currentCMP ? (
                              <div className="cmp-cell">
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                  <span className="pulse-dot" style={{ width: '6px', height: '6px' }}></span>
                                  ₹{sig.currentCMP}
                                </span>
                                {sig.dayChangePercent !== undefined && sig.dayChangePercent !== null && (
                                  <span className={`cmp-change ${sig.dayChangePercent >= 0 ? 'pos' : 'neg'}`}>
                                    ({sig.dayChangePercent >= 0 ? '+' : ''}{sig.dayChangePercent}%)
                                  </span>
                                )}
                                {sig.cmpUpdatedAt && (
                                  <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '2px' }}>
                                    {new Date(sig.cmpUpdatedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span style={{ color: '#9ca3af', fontStyle: 'italic' }}>Pending quote</span>
                            )}
                          </td>
                          <td>
                            <span className={`badge-status ${sig.isExpired ? 'expired' : statusClass}`}>
                              {sig.isExpired ? '⛔ Buy Expired (WhatsApp Exit)' : (sig.statusReason || sig.status)}
                            </span>
                            {sig.previousStatus && sig.previousStatus !== sig.status && (
                              <div style={{ marginTop: '4px' }}>
                                <span
                                  className="state-changed-pill"
                                  title={`State transitioned from ${sig.previousStatus} to ${sig.status}${sig.lastStatusChangedAt ? ' at ' + new Date(sig.lastStatusChangedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}`}
                                >
                                  🔄 Was: {sig.previousStatus}
                                </span>
                              </div>
                            )}
                            {(() => {
                              const sz = getSafeZoneCrossBadge(sig);
                              return sz ? (
                                <div style={{ marginTop: '4px' }}>
                                  <span className="compact-safe-zone-tag" title={sz.dipDetail || sz.label}>
                                    {sz.label}
                                  </span>
                                </div>
                              ) : null;
                            })()}
                          </td>
                          <td>
                            <div style={{ fontSize: '12px', color: '#4b5563', lineHeight: 1.3 }}>
                              {(sig.whatsappGroup === 'Watchlist' || sig.source?.toLowerCase().includes('watchlist')) ? (
                                <div className="source-watchlist-pill" style={{ display: 'inline-flex', marginBottom: '4px', background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0', padding: '2px 6px', borderRadius: '4px', fontWeight: 600, fontSize: '11px' }}>
                                  📋 Watchlist (Long-Term){sig.conviction ? ` • ${sig.conviction}` : ''}
                                </div>
                              ) : (sig.whatsappGroup === 'SOIC' || sig.source?.toLowerCase().includes('soic')) ? (
                                <div className="source-soic-pill" style={{ display: 'inline-flex', marginBottom: '4px', background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', padding: '2px 6px', borderRadius: '4px', fontWeight: 600, fontSize: '11px' }}>
                                  ⚡ SOIC (Trade Call)
                                </div>
                              ) : sig.source?.toLowerCase().includes('whatsapp') ? (
                                <div className="source-of-truth-pill" style={{ display: 'inline-flex', marginBottom: '4px' }}>
                                  👑 WhatsApp (Source of Truth)
                                </div>
                              ) : (
                                <div className="source-secondary-pill" style={{ display: 'inline-flex', marginBottom: '4px' }}>
                                  📄 {sig.source}
                                </div>
                              )}
                              <div style={{ marginTop: '2px', marginBottom: '4px' }}>
                                <button
                                  type="button"
                                  className="btn-sources-badge"
                                  onClick={(e) => { e.stopPropagation(); setSelectedStockForSources(sig); }}
                                  title="Click to inspect source reference (WhatsApp message / Google Sheet screenshot)"
                                >
                                  {getSourceRefButtonLabel(sig)}
                                </button>
                              </div>
                              <div style={{ color: '#6b7280', fontSize: '11px' }}>
                                {sig.callType || 'General'}
                              </div>
                            </div>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                              {sig.requiresClarification ? (
                                isResolvingThis ? (
                                  <div style={{ display: 'flex', gap: '6px' }}>
                                    <input 
                                      type="text" 
                                      placeholder="NSE Symbol"
                                      value={resolvedTickerInput}
                                      onChange={(e) => setResolvedTickerInput(e.target.value)}
                                      style={{ width: '90px', padding: '4px', fontSize: '12px' }}
                                    />
                                    <button 
                                      className="btn-primary" 
                                      style={{ padding: '4px 8px', fontSize: '12px' }}
                                      onClick={() => handleResolveClarification(sig.id)}
                                    >
                                      Save
                                    </button>
                                    <button 
                                      className="btn-outline" 
                                      style={{ padding: '4px 8px', fontSize: '12px' }}
                                      onClick={() => setResolvingId(null)}
                                    >
                                      ✕
                                    </button>
                                  </div>
                                ) : (
                                  <button 
                                    className="btn-outline"
                                    style={{ borderColor: '#d97706', color: '#b45309', fontSize: '12px', padding: '4px 10px' }}
                                    onClick={() => {
                                      setResolvingId(sig.id);
                                      setResolvedTickerInput(sig.symbol);
                                    }}
                                  >
                                    Resolve Ticker
                                  </button>
                                )
                              ) : (
                                <span style={{ color: '#10b981', fontSize: '13px' }}>✓ Synced</span>
                              )}
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className={`star-favorite-btn ${isFav ? 'is-favorited' : ''}`}
                                  onClick={(e) => handleToggleFavorite(sig.symbol, e)}
                                  title={isFav ? `Remove ${sig.symbol} from ${currentUserId} Watchlist` : `Add ${sig.symbol} to ${currentUserId} Watchlist`}
                                >
                                  {isFav ? '★' : '☆'}
                                </button>
                                <button
                                  type="button"
                                  className={`mute-stock-btn ${isMuted ? 'is-muted' : ''}`}
                                  onClick={(e) => handleToggleExcludedStock(sig.symbol, e)}
                                  title={isMuted ? `Unmute ${sig.symbol} notifications` : `De-star / Mute ${sig.symbol} notifications`}
                                >
                                  {isMuted ? '🔕' : '🔔'}
                                </button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* 9. Comparative Sources & Visual Reference Modal (All Single & Multi-Source Scenarios) */}
      {selectedStockForSources && (() => {
        const effectiveBreakdown = getEffectiveSourcesBreakdown(selectedStockForSources);
        const isMultiSourceModal = effectiveBreakdown.length > 1;
        const hasWA = effectiveBreakdown.some(sb => sb.isSourceOfTruth || sb.sourceType === 'whatsapp');

        return (
          <div className="modal-overlay" onClick={() => setSelectedStockForSources(null)}>
            <div className="sources-modal-content" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>
                      {selectedStockForSources.symbol} — {isMultiSourceModal ? 'Advisory Sources Comparison' : 'Source Reference & Proof'}
                    </h3>
                    <span className="badge-multi-source-count">
                      {effectiveBreakdown.length} {effectiveBreakdown.length === 1 ? 'Source' : 'Sources'}
                    </span>
                  </div>
                  <div style={{ fontSize: '13px', color: '#64748b', marginTop: '2px' }}>
                    {selectedStockForSources.companyName}
                    {selectedStockForSources.currentCMP && (
                      <span style={{ marginLeft: '8px', fontWeight: 600, color: '#0f172a' }}>
                        | Live CMP: ₹{selectedStockForSources.currentCMP}
                        {selectedStockForSources.dayChangePercent !== undefined && selectedStockForSources.dayChangePercent !== null && (
                          <span style={{ 
                            marginLeft: '4px',
                            color: selectedStockForSources.dayChangePercent >= 0 ? '#16a34a' : '#dc2626'
                          }}>
                            ({selectedStockForSources.dayChangePercent >= 0 ? '+' : ''}{selectedStockForSources.dayChangePercent}%)
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>
                <button className="modal-close" onClick={() => setSelectedStockForSources(null)}>✕</button>
              </div>

              <div className="sources-modal-body">
                {/* Verdict / Source Reference Banner */}
                <div className="verdict-banner">
                  <div className="verdict-banner-title">
                    {isMultiSourceModal
                      ? '👑 WhatsApp is the 1st Priority Final Source of Truth'
                      : hasWA
                        ? '💬 WhatsApp Message Reference (Source of Truth)'
                        : '📊 Google Sheet Reference & Live Screenshot Proof'}
                  </div>
                  <div className="verdict-banner-desc">
                    {selectedStockForSources.finalVerdict || (
                      hasWA
                        ? 'Exact original WhatsApp advisory message captured with sender and timestamp. WhatsApp advisories take strict 1st-priority precedence.'
                        : 'Row metadata extracted directly from the SOIC Google Sheet along with the latest captured tab screenshot.'
                    )}
                  </div>
                </div>

                {/* Sources Cards Grid */}
                <div className="sources-grid">
                  {effectiveBreakdown.map((sourceItem, idx) => {
                    const isWA = sourceItem.isSourceOfTruth || sourceItem.sourceType === 'whatsapp';
                    const isSheet = sourceItem.sourceType === 'google_sheet' || (sourceItem.source || '').toLowerCase().includes('sheet');
                    const isExit = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes(sourceItem.action?.toUpperCase());
                    const matchingSnap = isSheet ? getMatchingSheetSnapshot(sourceItem) : null;

                    return (
                      <div 
                        key={sourceItem.id || idx} 
                        className={`source-card ${isWA ? 'source-card-whatsapp' : 'source-card-secondary'}`}
                      >
                        <div className="source-card-header">
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontSize: '18px' }}>{isWA ? '👑' : '📊'}</span>
                            <div>
                              <div className="source-card-title">{sourceItem.sourceLabel}</div>
                              <div className="source-card-priority">
                                {isWA ? '1st Priority • Ultimate Source of Truth' : '2nd Priority • Google Sheet Baseline'}
                              </div>
                            </div>
                          </div>
                          <span className={`badge-action ${sourceItem.isExpired ? 'expired' : isExit ? 'sell' : 'buy'}`}>
                            {sourceItem.action}
                          </span>
                        </div>

                        <div className="source-card-stats">
                          <div className="source-stat-box">
                            <span className="source-stat-label">
                              {isExit ? 'Exit / Call Price' : 'Buy Range / Ceiling'}
                            </span>
                            <span className="source-stat-val">
                              {sourceItem.price ? `₹${sourceItem.price}` : 'Market Price'}
                            </span>
                          </div>

                          {sourceItem.rating ? (
                            <div className="source-stat-box">
                              <span className="source-stat-label">Conviction</span>
                              <span className="source-stat-val" style={{ color: '#d97706' }}>
                                {'⭐'.repeat(sourceItem.rating)} ({sourceItem.rating}★)
                              </span>
                            </div>
                          ) : null}

                          <div className="source-stat-box">
                            <span className="source-stat-label">Signal Status</span>
                            <span className={`source-status-badge ${sourceItem.isExpired ? 'status-expired' : 'status-active'}`}>
                              {sourceItem.isExpired ? '⛔ EXPIRED' : (sourceItem.status || 'ACTIVE')}
                            </span>
                          </div>
                        </div>

                        {sourceItem.statusReason && (
                          <div className="source-status-reason">
                            <strong>Note: </strong>{sourceItem.statusReason}
                          </div>
                        )}

                        {sourceItem.rawHeader && (
                          <div className="source-header-meta">
                            <span>🕒 Header:</span> <code>{sourceItem.rawHeader.trim()}</code>
                          </div>
                        )}

                        {sourceItem.sheetTab && (
                          <div className="source-sheet-meta">
                            <span>
                              📑 Tab: <strong>{sourceItem.sheetTab}</strong>
                              {sourceItem.sheetRow ? ` • Row ${sourceItem.sheetRow}` : ''}
                            </span>
                            {sourceItem.sheetUrl && (
                              <a
                                href={sourceItem.sheetUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="sheet-open-link"
                              >
                                ↗ Open Row in Sheet
                              </a>
                            )}
                          </div>
                        )}

                        {sourceItem.rawText && (
                          <div className="source-raw-box">
                            <div className="source-raw-label">
                              {isWA ? 'Original WhatsApp Advisory Message:' : 'Google Sheet Source Entry:'}
                            </div>
                            <div className="source-raw-content">
                              {sourceItem.sender && <span style={{ color: '#059669', fontWeight: 600 }}>{sourceItem.sender}: </span>}
                              {sourceItem.rawText}
                            </div>
                          </div>
                        )}

                        {isSheet && matchingSnap && (
                          <div className="sheet-snapshot-preview-box">
                            <div className="sheet-snapshot-header">
                              <span>📸 Google Sheet Screenshot ({matchingSnap.tab})</span>
                              <span style={{ fontSize: '10px', color: '#64748b' }}>
                                Captured {new Date(matchingSnap.capturedAt).toLocaleString('en-IN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="sheet-snapshot-img-btn"
                              onClick={() => setExpandedSnapshot(matchingSnap)}
                              title="Click to enlarge Google Sheet screenshot"
                            >
                              <img
                                src={matchingSnap.dataUrl}
                                alt={`Google Sheet ${matchingSnap.tab} Reference`}
                                className="sheet-snapshot-thumb"
                              />
                              <span className="sheet-snapshot-zoom-hint">🔍 Click to Enlarge</span>
                            </button>
                          </div>
                        )}

                        <div className="source-card-footer">
                          <span>Timestamp: {sourceItem.timestamp ? new Date(sourceItem.timestamp).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : 'Active'}</span>
                          {isWA && (
                            <span className="source-truth-tag">
                              ✓ Controls Final Portfolio Action
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="modal-footer" style={{ justifyContent: 'flex-end' }}>
                <button className="btn-secondary" onClick={() => setSelectedStockForSources(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 9b. Fullscreen Lightbox for Google Sheet Reference Screenshot */}
      {expandedSnapshot && (
        <div className="modal-overlay" style={{ zIndex: 1200 }} onClick={() => setExpandedSnapshot(null)}>
          <div className="snapshot-lightbox" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0, fontSize: '16px' }}>
                  📸 Google Sheet Visual Reference — {expandedSnapshot.tab}
                </h3>
                <div style={{ fontSize: '12px', color: '#64748b' }}>
                  Captured: {new Date(expandedSnapshot.capturedAt).toLocaleString('en-IN')}
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                {expandedSnapshot.url && (
                  <a
                    href={expandedSnapshot.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn-outline"
                    style={{ fontSize: '12px', padding: '5px 10px', textDecoration: 'none' }}
                  >
                    ↗ Open Live Sheet
                  </a>
                )}
                <button className="modal-close" onClick={() => setExpandedSnapshot(null)}>✕</button>
              </div>
            </div>
            <div style={{ padding: '12px', overflow: 'auto', maxHeight: '78vh', textAlign: 'center', background: '#0f172a' }}>
              <img
                src={expandedSnapshot.dataUrl}
                alt={`Google Sheet ${expandedSnapshot.tab}`}
                style={{ maxWidth: '100%', height: 'auto', borderRadius: '6px', border: '1px solid #334155' }}
              />
            </div>
          </div>
        </div>
      )}

      {/* 9c. WhatsApp 2-Group Scrape Monitor Modal */}
      {showWhatsAppStatusModal && (
        <div className="modal-overlay" style={{ zIndex: 1200 }} onClick={() => setShowWhatsAppStatusModal(false)}>
          <div className="wa-status-modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0, fontSize: '16px' }}>
                  💬 WhatsApp 2-Group Scrape Monitor (Chrome Port 9223)
                </h3>
                <div style={{ fontSize: '12px', color: '#64748b' }}>
                  Tracking SOIC 3yr Research &amp; Watchlist model via WhatsApp Web Lists filter pills (&quot;Stock&quot;).
                </div>
              </div>
              <button className="modal-close" onClick={() => setShowWhatsAppStatusModal(false)}>✕</button>
            </div>

            <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px', overflowY: 'auto' }}>
              <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', padding: '10px 14px', borderRadius: '8px', fontSize: '12px', color: '#166534' }}>
                💡 <strong>Persistent Database Storage:</strong> Signals and updates are loaded directly from the database and displayed instantly. Live scraping via Chrome is only needed on-demand when fresh WhatsApp messages or watchlist images arrive.
              </div>

              {/* Group 1: SOIC 3yr Research */}
              <div className="wa-group-card" style={{ border: '1px solid #cbd5e1' }}>
                <div className="wa-group-header">
                  <div className="wa-group-name-wrap">
                    <span style={{ fontSize: '18px' }}>📈</span>
                    <div>
                      <span style={{ fontSize: '15px', fontWeight: 700 }}>SOIC 3yr Research</span>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>Primary trade advisories &amp; exit recommendations</div>
                    </div>
                  </div>
                  <span className={`wa-status-badge ${whatsappGroupsStatus['SOIC 3yr Research']?.status || 'idle'}`}>
                    {whatsappGroupsStatus['SOIC 3yr Research']?.status === 'success' ? '● Synced' : (whatsappGroupsStatus['SOIC 3yr Research']?.status || 'idle')}
                  </span>
                </div>
                <div className="wa-group-meta" style={{ marginTop: '4px' }}>
                  <span>🕒 Last Scraped: <strong>{whatsappGroupsStatus['SOIC 3yr Research']?.lastScrapedAt ? new Date(whatsappGroupsStatus['SOIC 3yr Research'].lastScrapedAt!).toLocaleString('en-IN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : 'Never'}</strong></span>
                  <span>• <strong>{whatsappGroupsStatus['SOIC 3yr Research']?.totalMessagesScanned || 0}</strong> msgs scanned</span>
                  <span>• <strong>{whatsappGroupsStatus['SOIC 3yr Research']?.signalsFound || 0}</strong> trade signals</span>
                </div>
                {whatsappGroupsStatus['SOIC 3yr Research']?.latestMessage && (
                  <div className="wa-group-latest" style={{ whiteSpace: 'normal', marginTop: '6px' }}>
                    <strong>Latest Message:</strong> &quot;{whatsappGroupsStatus['SOIC 3yr Research'].latestMessage}&quot;
                  </div>
                )}
                {whatsappGroupsStatus['SOIC 3yr Research']?.lastError && (
                  <div style={{ color: '#dc2626', fontSize: '12px' }}>
                    ⚠️ {whatsappGroupsStatus['SOIC 3yr Research'].lastError}
                  </div>
                )}
              </div>

              {/* Group 2: Watchlist model */}
              <div className="wa-group-card" style={{ border: '1px solid #cbd5e1' }}>
                <div className="wa-group-header">
                  <div className="wa-group-name-wrap">
                    <span style={{ fontSize: '18px' }}>📋</span>
                    <div>
                      <span style={{ fontSize: '15px', fontWeight: 700 }}>Watchlist model</span>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>Global watchlist updates, additions/removals &amp; Google Sheet links</div>
                    </div>
                  </div>
                  <span className={`wa-status-badge ${whatsappGroupsStatus['Watchlist model']?.status || 'idle'}`}>
                    {whatsappGroupsStatus['Watchlist model']?.status === 'success' ? '● Synced' : (whatsappGroupsStatus['Watchlist model']?.status || 'idle')}
                  </span>
                </div>
                <div className="wa-group-meta" style={{ marginTop: '4px' }}>
                  <span>🕒 Last Scraped: <strong>{whatsappGroupsStatus['Watchlist model']?.lastScrapedAt ? new Date(whatsappGroupsStatus['Watchlist model'].lastScrapedAt!).toLocaleString('en-IN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : 'Never'}</strong></span>
                  <span>• <strong>{whatsappGroupsStatus['Watchlist model']?.totalMessagesScanned || 0}</strong> msgs scanned</span>
                  <span>• <strong>{whatsappGroupsStatus['Watchlist model']?.signalsFound || 0}</strong> trade signals</span>
                </div>
                {whatsappGroupsStatus['Watchlist model']?.latestMessage && (
                  <div className="wa-group-latest" style={{ whiteSpace: 'normal', marginTop: '6px' }}>
                    <strong>Latest Message:</strong> &quot;{whatsappGroupsStatus['Watchlist model'].latestMessage}&quot;
                  </div>
                )}
                {whatsappGroupsStatus['Watchlist model']?.lastError && (
                  <div style={{ color: '#dc2626', fontSize: '12px' }}>
                    ⚠️ {whatsappGroupsStatus['Watchlist model'].lastError}
                  </div>
                )}
              </div>
            </div>

            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <button
                className="btn-success"
                style={{ backgroundColor: '#059669', fontSize: '13px', padding: '7px 14px' }}
                onClick={() => handleExtractWhatsApp()}
                disabled={isExtractingWhatsApp}
              >
                {isExtractingWhatsApp ? '⏳ Scraping Both Groups...' : '⚡ Scrape Both Groups Now'}
              </button>
              <button className="btn-secondary" onClick={() => setShowWhatsAppStatusModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 1: Add / Edit Holding */}
      {showHoldingModal && (
        <div className="modal-overlay" onClick={() => setShowHoldingModal(false)}>
          <div className="portfolio-modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{editingHoldingId ? '✏️ Edit Stock Holding' : '➕ Add Stock Holding'}</h3>
              <button className="modal-close-btn" onClick={() => setShowHoldingModal(false)}>✕</button>
            </div>
            <div className="portfolio-modal-body">
              <div className="portfolio-form-row">
                <div className="portfolio-form-group">
                  <label className="portfolio-form-label">Stock Symbol / Ticker *</label>
                  <input
                    type="text"
                    className="portfolio-form-input"
                    placeholder="e.g. LLOYDSME, ACUTAAS, HDFCLIFE"
                    value={holdingForm.symbol}
                    onChange={(e) => setHoldingForm({ ...holdingForm, symbol: e.target.value.toUpperCase() })}
                    disabled={Boolean(editingHoldingId)}
                  />
                  <span style={{ fontSize: '11px', color: '#64748b' }}>NSE/BSE recognized symbol</span>
                </div>

                <div className="portfolio-form-group">
                  <label className="portfolio-form-label">Demat Account *</label>
                  <select
                    className="portfolio-form-input"
                    value={holdingForm.dematAccount}
                    onChange={(e) => setHoldingForm({ ...holdingForm, dematAccount: e.target.value })}
                  >
                    {(portfolioData?.dematAccounts || ['Zerodha', 'Groww', 'Fortify Demat 1', 'Fortify Demat 2']).map((acc: string) => (
                      <option key={acc} value={acc}>{acc}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="portfolio-form-row">
                <div className="portfolio-form-group">
                  <label className="portfolio-form-label">Quantity (Shares) *</label>
                  <input
                    type="number"
                    className="portfolio-form-input"
                    placeholder="e.g. 20"
                    value={holdingForm.quantity}
                    onChange={(e) => setHoldingForm({ ...holdingForm, quantity: e.target.value })}
                  />
                </div>

                <div className="portfolio-form-group">
                  <label className="portfolio-form-label">Average Buy Price (₹) *</label>
                  <input
                    type="number"
                    step="0.05"
                    className="portfolio-form-input"
                    placeholder="e.g. 1800"
                    value={holdingForm.avgBuyPrice}
                    onChange={(e) => setHoldingForm({ ...holdingForm, avgBuyPrice: e.target.value })}
                  />
                </div>
              </div>

              {Number(holdingForm.quantity) > 0 && Number(holdingForm.avgBuyPrice) > 0 && (
                <div style={{ background: '#f8fafc', padding: '10px 14px', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '13px' }}>
                  💰 Total Invested: <strong>₹{(Number(holdingForm.quantity) * Number(holdingForm.avgBuyPrice)).toLocaleString('en-IN')}</strong>
                </div>
              )}

              <div className="portfolio-form-group">
                <label className="portfolio-form-label">Notes (Optional)</label>
                <input
                  type="text"
                  className="portfolio-form-input"
                  placeholder="e.g. Long term tranche 1, SIP, etc."
                  value={holdingForm.notes}
                  onChange={(e) => setHoldingForm({ ...holdingForm, notes: e.target.value })}
                />
              </div>
            </div>

            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button className="btn-secondary" onClick={() => setShowHoldingModal(false)}>
                Cancel
              </button>
              <button className="btn-primary" style={{ background: '#4f46e5' }} onClick={handleSaveHolding}>
                {editingHoldingId ? 'Update Holding' : 'Save to Portfolio'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: Bulk Import Excel / CSV */}
      {showBulkImportModal && (
        <div className="modal-overlay" onClick={() => setShowBulkImportModal(false)}>
          <div className="portfolio-modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>📤 Bulk Import Holdings from Excel / CSV</h3>
              <button className="modal-close-btn" onClick={() => setShowBulkImportModal(false)}>✕</button>
            </div>
            <div className="portfolio-modal-body">
              {/* Option A: Direct Excel / CSV Attachment */}
              <div className="excel-upload-dropzone">
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <div style={{ fontSize: '28px' }}>📑</div>
                  <div style={{ flex: 1, minWidth: '220px' }}>
                    <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                      Attach Zerodha / Broker Excel File (.xlsx, .xls, .csv)
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      Automatically extracts Symbol, Quantity, Buy Price (Avg. cost), CMP, Invested, and P&amp;L
                    </div>
                  </div>
                  <label className="btn-primary" style={{ background: '#0284c7', cursor: isExtractingExcel ? 'wait' : 'pointer', padding: '6px 14px', fontSize: '12px', whiteSpace: 'nowrap' }}>
                    {isExtractingExcel ? '⏳ Extracting...' : '📁 Choose Excel File'}
                    <input
                      type="file"
                      accept=".xlsx, .xls, .csv"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        setShowBulkImportModal(false);
                        handleExcelFileSelect(e);
                      }}
                      disabled={isExtractingExcel}
                    />
                  </label>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', margin: '4px 0' }}>
                <div style={{ flex: 1, height: '1px', background: '#e2e8f0' }}></div>
                <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700 }}>OR PASTE TEXT DATA</span>
                <div style={{ flex: 1, height: '1px', background: '#e2e8f0' }}></div>
              </div>

              <div style={{ fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
                Paste tabular data directly from <strong>Excel</strong> or <strong>CSV</strong>.
                <div style={{ marginTop: '6px', fontSize: '12px', background: '#f8fafc', padding: '8px 12px', borderRadius: '6px', fontFamily: 'monospace' }}>
                  Symbol, DematAccount, Quantity, AvgBuyPrice<br />
                  LLOYDSME, Zerodha, 20, 1800<br />
                  ACUTAAS, Groww, 5, 3940<br />
                  HDFCLIFE, Fortify Demat 1, 50, 565
                </div>
              </div>

              <div className="portfolio-form-group">
                <label className="portfolio-form-label">Paste Table or CSV Data:</label>
                <textarea
                  className="portfolio-form-input"
                  style={{ minHeight: '140px', fontFamily: 'monospace', fontSize: '12px' }}
                  placeholder={`Symbol, DematAccount, Quantity, AvgBuyPrice\nLLOYDSME, Zerodha, 20, 1800\nACUTAAS, Groww, 5, 3940`}
                  value={bulkImportText}
                  onChange={(e) => setBulkImportText(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <input
                  type="checkbox"
                  id="replaceHoldings"
                  checked={bulkReplaceExisting}
                  onChange={(e) => setBulkReplaceExisting(e.target.checked)}
                />
                <label htmlFor="replaceHoldings" style={{ fontSize: '13px', color: '#334155', cursor: 'pointer' }}>
                  Replace all existing holdings (uncheck to append or update)
                </label>
              </div>
            </div>

            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button className="btn-secondary" onClick={() => setShowBulkImportModal(false)}>
                Cancel
              </button>
              <button className="btn-success" style={{ background: '#059669' }} onClick={handleConfirmBulkImport}>
                Parse &amp; Import Holdings
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Strategy & Capping Settings */}
      {showStrategyModal && (
        <div className="modal-overlay" onClick={() => setShowStrategyModal(false)}>
          <div className="portfolio-modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>⚙️ Configurable Strategy &amp; Capping Rules</h3>
              <button className="modal-close-btn" onClick={() => setShowStrategyModal(false)}>✕</button>
            </div>
            <div className="portfolio-modal-body">
              {/* Portfolio Mode Selection */}
              <div style={{ marginBottom: '16px' }}>
                <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a', marginBottom: '4px' }}>
                  ⚡ Alert Strategy Mode
                </div>
                <div style={{ fontSize: '12px', color: '#64748b', marginBottom: '10px' }}>
                  Choose your monitoring mode. Both modes strictly monitor WhatsApp &amp; SOIC signals 24/7.
                </div>
                <div className="mode-selection-cards">
                  <div
                    className={`mode-card ${strategyForm.portfolioMode === 'RIGOROUS' ? 'selected rigorous' : ''}`}
                    onClick={() => setStrategyForm({ ...strategyForm, portfolioMode: 'RIGOROUS' })}
                  >
                    <div className="mode-card-header">
                      <div className="mode-card-title" style={{ color: '#92400e' }}>
                        <span>⚡</span> Rigorous Mode
                      </div>
                      <span className="mode-card-badge" style={{ background: '#fef3c7', color: '#92400e', border: '1px solid #f59e0b' }}>
                        Active Dip/Surge
                      </span>
                    </div>
                    <div className="mode-card-desc">
                      • <strong>Buy on 2% - 3% Dips:</strong> Triggers accumulation alerts on dips until saturation is reached.<br />
                      • <strong>Sell on +5% Surges:</strong> Alerts profit booking when stock gains +5%.<br />
                      • <strong>Saturation Capping:</strong> Pauses buy alerts once target allocation is reached.<br />
                      • <strong>Target Stars:</strong> 3★, 4★, and 5★ conviction stocks.
                    </div>
                  </div>

                  <div
                    className={`mode-card ${strategyForm.portfolioMode === 'LONG_TERM' ? 'selected longterm' : ''}`}
                    onClick={() => setStrategyForm({ ...strategyForm, portfolioMode: 'LONG_TERM' })}
                  >
                    <div className="mode-card-header">
                      <div className="mode-card-title" style={{ color: '#1e40af' }}>
                        <span>🛡️</span> Long-Term Mode
                      </div>
                      <span className="mode-card-badge" style={{ background: '#eff6ff', color: '#1e40af', border: '1px solid #3b82f6' }}>
                        Accumulation &amp; Exits
                      </span>
                    </div>
                    <div className="mode-card-desc">
                      • <strong>Entry Zone Accumulation:</strong> Notifies when solid stocks enter Buy Zone.<br />
                      • <strong>Noise-Free:</strong> Suppresses micro 2-3% fluctuations and +5% noise.<br />
                      • <strong>Deep Value:</strong> Only alerts on deep accumulation dips under saturation.<br />
                      • <strong>Long-Term Target:</strong> Alerts on major milestone targets.
                    </div>
                  </div>
                </div>

                {/* Inviolable Exit Call Callout */}
                <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', padding: '10px 14px', borderRadius: '8px', fontSize: '12px', color: '#991b1b', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '16px' }}>🚨</span>
                  <span><strong>Universal Rule:</strong> WhatsApp / Advisory <strong>COMPLETE_EXIT</strong> &amp; <strong>SELL</strong> calls trigger instant alerts across <em>both</em> modes irrespective of positions or profit!</span>
                </div>
              </div>

              {/* Two-Sided Account Saturation Controls (Top Limit & Lower Bottom Floor) */}
              <div style={{ background: '#f8fafc', padding: '14px 16px', borderRadius: '10px', border: '1px solid #cbd5e1', marginBottom: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' }}>
                  <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                    🎯 Account Saturation Limits ({currentUserId}) — Top Cap &amp; Lower Core Floor
                  </div>
                  <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: (!strategyForm.enableTopSaturation && !strategyForm.enableLowerSaturation) ? '#ecfdf5' : '#eff6ff', color: (!strategyForm.enableTopSaturation && !strategyForm.enableLowerSaturation) ? '#047857' : '#1d4ed8', border: '1px solid #bfdbfe' }}>
                    {strategyForm.enableTopSaturation && strategyForm.enableLowerSaturation
                      ? 'Both Active (Disable None)'
                      : strategyForm.enableTopSaturation
                        ? 'Top Limit Only'
                        : strategyForm.enableLowerSaturation
                          ? 'Lower Floor Only'
                          : '♾️ Saturation Disabled'}
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: '#475569', marginBottom: '10px', lineHeight: 1.45 }}>
                  Disable <strong>either one</strong>, <strong>neither</strong>, or <strong>both</strong> limits for this account:
                </div>

                {/* Quick 4-Way Saturation Preset Selector */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '6px', marginBottom: '12px' }}>
                  {[
                    {
                      label: '🟢 Enable Both (Disable None)',
                      desc: 'Top buy cap + Bottom core floor active',
                      top: true,
                      lower: true
                    },
                    {
                      label: '⬆️ Top Limit Only',
                      desc: 'Stop buys at cap; sell profits anytime',
                      top: true,
                      lower: false
                    },
                    {
                      label: '⬇️ Lower Floor Only',
                      desc: 'Unlimited buy dips; keep core floor',
                      top: false,
                      lower: true
                    },
                    {
                      label: '♾️ Disable Both (Unlimited)',
                      desc: 'No cap on buys; profit sells active',
                      top: false,
                      lower: false
                    }
                  ].map(preset => {
                    const isActive = (strategyForm.enableTopSaturation === preset.top) && (strategyForm.enableLowerSaturation === preset.lower);
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setStrategyForm({ ...strategyForm, enableTopSaturation: preset.top, enableLowerSaturation: preset.lower })}
                        style={{
                          textAlign: 'left',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          border: isActive ? '2px solid #2563eb' : '1px solid #cbd5e1',
                          background: isActive ? '#eff6ff' : '#ffffff',
                          cursor: 'pointer'
                        }}
                      >
                        <div style={{ fontSize: '11.5px', fontWeight: 700, color: isActive ? '#1e40af' : '#0f172a' }}>
                          {isActive ? '✓ ' : ''}{preset.label}
                        </div>
                        <div style={{ fontSize: '10px', color: '#64748b', marginTop: '2px' }}>{preset.desc}</div>
                      </button>
                    );
                  })}
                </div>

                {/* Individual Toggle + Inputs for Top & Lower Saturation */}
                <div className="portfolio-form-row" style={{ gap: '12px' }}>
                  <div style={{ background: '#ffffff', padding: '10px 12px', borderRadius: '8px', border: strategyForm.enableTopSaturation ? '1px solid #93c5fd' : '1px dashed #cbd5e1' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '12.5px', color: '#0f172a', cursor: 'pointer', marginBottom: '6px' }}>
                      <input
                        type="checkbox"
                        checked={strategyForm.enableTopSaturation}
                        onChange={(e) => setStrategyForm({ ...strategyForm, enableTopSaturation: e.target.checked })}
                      />
                      <span>⬆️ Enable Top Saturation Limit (Max Buy Cap)</span>
                    </label>
                    <label className="portfolio-form-label">Default Top Saturation per Stock (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      disabled={!strategyForm.enableTopSaturation}
                      className="portfolio-form-input"
                      style={!strategyForm.enableTopSaturation ? { opacity: 0.55, background: '#f1f5f9' } : undefined}
                      value={strategyForm.defaultStockSaturation}
                      onChange={(e) => setStrategyForm({ ...strategyForm, defaultStockSaturation: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '10.5px', color: '#64748b', display: 'block', marginTop: '4px' }}>
                      {strategyForm.enableTopSaturation
                        ? 'Buy dip alerts pause once holding reaches its Top Cap.'
                        : 'Disabled: Unlimited buy accumulation — dip alerts always notify regardless of invested capital.'}
                    </span>
                  </div>

                  <div style={{ background: '#ffffff', padding: '10px 12px', borderRadius: '8px', border: strategyForm.enableLowerSaturation ? '1px solid #38bdf8' : '1px dashed #cbd5e1' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '12.5px', color: '#0f172a', cursor: 'pointer', marginBottom: '6px' }}>
                      <input
                        type="checkbox"
                        checked={strategyForm.enableLowerSaturation}
                        onChange={(e) => setStrategyForm({ ...strategyForm, enableLowerSaturation: e.target.checked })}
                      />
                      <span>⬇️ Enable Lower Bottom Limit (Core Hold Floor)</span>
                    </label>
                    <label className="portfolio-form-label">Default Lower Bottom Floor per Stock (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      disabled={!strategyForm.enableLowerSaturation}
                      className="portfolio-form-input"
                      style={!strategyForm.enableLowerSaturation ? { opacity: 0.55, background: '#f1f5f9' } : undefined}
                      value={strategyForm.defaultLowerSaturation}
                      onChange={(e) => setStrategyForm({ ...strategyForm, defaultLowerSaturation: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '10.5px', color: '#64748b', display: 'block', marginTop: '4px' }}>
                      {strategyForm.enableLowerSaturation
                        ? `Holds core up to ₹${Number(strategyForm.defaultLowerSaturation || 20000).toLocaleString('en-IN')}: suppresses profit-booking sells; notifies ONLY if an explicit Sell/Exit alert is raised. Buy alerts notify normally.`
                        : 'Disabled: Standard +profit target sell alerts trigger for all holding sizes.'}
                    </span>
                  </div>
                </div>

                <div className="portfolio-form-row" style={{ marginTop: '10px' }}>
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Rigorous Dip Alert Threshold (%)</label>
                    <input
                      type="number"
                      step="0.5"
                      className="portfolio-form-input"
                      value={strategyForm.rigorousDipPercent}
                      onChange={(e) => setStrategyForm({ ...strategyForm, rigorousDipPercent: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>Triggers buy alert when stock reduces by <strong>{strategyForm.rigorousDipPercent}%</strong></span>
                  </div>
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Rigorous Profit Surge Threshold (%)</label>
                    <input
                      type="number"
                      step="0.5"
                      className="portfolio-form-input"
                      value={strategyForm.rigorousProfitPercent}
                      onChange={(e) => setStrategyForm({ ...strategyForm, rigorousProfitPercent: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>Triggers profit-booking alert when stock gains <strong>+{strategyForm.rigorousProfitPercent}%</strong></span>
                  </div>
                </div>
              </div>

              {/* User-Specific Notification Scope Selector (Priority Favorites vs All Except Muted vs All) */}
              <div style={{ background: '#fffbeb', padding: '14px 16px', borderRadius: '10px', border: '1px solid #fde68a', marginBottom: '14px' }}>
                <div style={{ fontWeight: 700, fontSize: '13px', color: '#92400e', marginBottom: '4px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                  <span>⭐ User-Specific Notification Scope ({currentUserId})</span>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '11px', fontWeight: 600, background: '#fef3c7', color: '#b45309', padding: '2px 8px', borderRadius: '999px', border: '1px solid #fcd34d' }}>
                      {userFavorites.length} Favorite Stock(s)
                    </span>
                    <span style={{ fontSize: '11px', fontWeight: 600, background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: '999px', border: '1px solid #fca5a5' }}>
                      {userExcludedStocks.length} De-Starred / Muted
                    </span>
                  </div>
                </div>
                <div style={{ fontSize: '11px', color: '#78350f', marginBottom: '10px' }}>
                  Customize personal Telegram &amp; WhatsApp alerts for <strong>{currentUserId}</strong>: trigger all alerts, silence a few muted stocks (<strong>All Except Muted</strong>), focus on Holdings + ⭐ Favorites, or strictly ⭐ Favorites. <strong>WhatsApp Entries &amp; Exits</strong> always notify across scopes (except stocks you explicitly Mute).
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' }}>
                  {[
                    {
                      value: 'ALL',
                      title: '📢 All Notifications',
                      desc: 'All Holdings (Dips & Targets), ⭐ Favorites & WhatsApp Entries/Exits.'
                    },
                    {
                      value: 'EXCLUDE_MUTED',
                      title: '🔕 All Except Muted / De-Starred',
                      desc: `Notify for ALL remaining stocks except your ${userExcludedStocks.length} De-Starred/Muted stock(s).`
                    },
                    {
                      value: 'FAVORITES_AND_HOLDINGS',
                      title: '💼 Holdings + ⭐ Favorites',
                      desc: 'Strategy alerts for Holdings & ⭐ Favorites + always sends WhatsApp Entries & Exits.'
                    },
                    {
                      value: 'FAVORITES_ONLY',
                      title: '⭐ Favorites Only (Priority)',
                      desc: 'Strategy alerts strictly for ⭐ Favorites + always sends WhatsApp Entries & Exits.'
                    }
                  ].map((opt) => {
                    const selected = strategyForm.notificationScope === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setStrategyForm({ ...strategyForm, notificationScope: opt.value as 'ALL' | 'EXCLUDE_MUTED' | 'FAVORITES_AND_HOLDINGS' | 'FAVORITES_ONLY' })}
                        style={{
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: selected ? '2px solid #d97706' : '1px solid #e2e8f0',
                          background: selected ? '#fef3c7' : '#ffffff',
                          cursor: 'pointer',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <div style={{ fontWeight: 700, fontSize: '12px', color: selected ? '#92400e' : '#0f172a', marginBottom: '3px' }}>
                          {selected ? '✓ ' : ''}{opt.title}
                        </div>
                        <div style={{ fontSize: '11px', color: '#64748b', lineHeight: '1.35' }}>
                          {opt.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Inline De-Starred / Muted Stock Chips inside Scope Config */}
                <div style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px dashed #fcd34d' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' }}>
                    <span style={{ fontSize: '11px', fontWeight: 700, color: '#991b1b' }}>
                      🔕 De-Starred / Muted Stocks ({userExcludedStocks.length}):
                    </span>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <input
                        type="text"
                        placeholder="Mute NSE ticker (e.g. XYZ)"
                        value={customWatchlistSymbol}
                        onChange={(e) => setCustomWatchlistSymbol(e.target.value.toUpperCase())}
                        className="portfolio-form-input"
                        style={{ width: '160px', padding: '4px 8px', fontSize: '11px' }}
                      />
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ padding: '4px 8px', fontSize: '11px', borderColor: '#fca5a5', color: '#991b1b', fontWeight: 600 }}
                        onClick={() => {
                          const sym = customWatchlistSymbol.toUpperCase().trim().replace(/[^A-Z0-9._-]/g, '');
                          if (sym && !userExcludedStocks.includes(sym)) {
                            handleToggleExcludedStock(sym);
                            setCustomWatchlistSymbol('');
                          }
                        }}
                      >
                        🔕 Mute
                      </button>
                    </div>
                  </div>
                  {userExcludedStocks.length === 0 ? (
                    <div style={{ fontSize: '11px', color: '#78350f' }}>
                      No stocks muted yet. Tap 🔔 on any stock card/row or type a ticker above to silence notifications for specific stocks.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {userExcludedStocks.map(sym => (
                        <span
                          key={`modal-mute-${sym}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            background: '#fef2f2',
                            border: '1px solid #fca5a5',
                            color: '#991b1b',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700
                          }}
                        >
                          <span>🔕 {sym}</span>
                          <button
                            type="button"
                            onClick={() => handleToggleExcludedStock(sym)}
                            title={`Unmute ${sym}`}
                            style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#b91c1c', fontWeight: 700, padding: '0 2px', fontSize: '12px', lineHeight: 1 }}
                          >
                            ✕
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Telegram User Section */}
              <div style={{ background: '#eff6ff', padding: '14px 16px', borderRadius: '10px', border: '1px solid #bfdbfe', marginBottom: '14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                  <div style={{ fontWeight: 700, fontSize: '13px', color: '#1e40af', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>📱 Personalized Telegram Alerts Routing</span>
                  </div>
                  <div>
                    {strategyForm.telegramChatId ? (
                      <span style={{ fontSize: '11px', color: '#15803d', background: '#dcfce7', padding: '3px 8px', borderRadius: '9999px', fontWeight: 700, border: '1px solid #86efac' }}>
                        🟢 Linked (Chat ID: {strategyForm.telegramChatId})
                      </span>
                    ) : (
                      <span style={{ fontSize: '11px', color: '#c2410c', background: '#ffedd5', padding: '3px 8px', borderRadius: '9999px', fontWeight: 600, border: '1px solid #fed7aa' }}>
                        ⚪ Not Linked
                      </span>
                    )}
                  </div>
                </div>

                {/* Direct Telegram Auto-Start Link Action */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '12px', background: '#ffffff', padding: '10px 12px', borderRadius: '8px', border: '1px solid #dbeafe' }}>
                  <a
                    href={`https://t.me/all1appbot?start=${encodeURIComponent(currentUserId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      background: '#0284c7',
                      color: '#ffffff',
                      padding: '8px 14px',
                      borderRadius: '6px',
                      fontWeight: 700,
                      fontSize: '12px',
                      textDecoration: 'none',
                      cursor: 'pointer',
                      boxShadow: '0 1px 3px rgba(2, 132, 199, 0.3)'
                    }}
                    title="Click to open @all1appbot in Telegram and tap 'Start' to automatically link your Chat ID and Username"
                  >
                    <span>🚀 Open Telegram Bot (@all1appbot)</span>
                    <span style={{ background: '#0369a1', padding: '2px 6px', borderRadius: '4px', fontSize: '10px', letterSpacing: '0.5px' }}>TAP START TO LINK</span>
                  </a>

                  {strategyForm.telegramChatId && (
                    <button
                      type="button"
                      onClick={handleTestTelegramAlert}
                      className="btn-outline"
                      style={{
                        fontSize: '11px',
                        padding: '7px 12px',
                        background: '#f8fafc',
                        color: '#0369a1',
                        borderColor: '#93c5fd',
                        fontWeight: 600,
                        cursor: 'pointer'
                      }}
                      title="Send a live test message to your Telegram to confirm alerts are working"
                    >
                      🔔 Send Test Alert
                    </button>
                  )}
                </div>

                <div className="portfolio-form-row">
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Telegram Username</label>
                    <input
                      type="text"
                      className="portfolio-form-input"
                      placeholder="@your_username"
                      value={strategyForm.telegramUsername}
                      onChange={(e) => setStrategyForm({ ...strategyForm, telegramUsername: e.target.value })}
                    />
                  </div>
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Telegram Chat ID (Auto-Detected)</label>
                    <input
                      type="text"
                      className="portfolio-form-input"
                      placeholder="Auto-detected on /start"
                      value={strategyForm.telegramChatId}
                      onChange={(e) => setStrategyForm({ ...strategyForm, telegramChatId: e.target.value })}
                    />
                  </div>
                </div>

                {/* Collapsible Username & Chat ID Guidance */}
                <div style={{ background: '#f8fafc', padding: '8px 12px', borderRadius: '6px', border: '1px solid #e2e8f0', marginTop: '8px', fontSize: '11px', color: '#475569' }}>
                  <details style={{ cursor: 'pointer' }}>
                    <summary style={{ fontWeight: 600, color: '#0369a1' }}>
                      ℹ️ How Telegram Linking &amp; Username works (Click for details)
                    </summary>
                    <div style={{ marginTop: '8px', lineHeight: '1.6' }}>
                      <p style={{ margin: '0 0 6px 0' }}>
                        <strong>1. Auto-Detection:</strong> When you click the <strong>Open Telegram Bot</strong> button above and tap <strong>START</strong> in Telegram, our bot automatically captures both your <strong>Chat ID</strong> and your <strong>@username</strong>!
                      </p>
                      <p style={{ margin: '0 0 6px 0' }}>
                        <strong>2. No Username? No Problem!</strong> Direct 1-to-1 notifications in Telegram work 100% through your unique <strong>Chat ID</strong>. You will receive private alerts even if you haven't created a public @username!
                      </p>
                      <p style={{ margin: 0 }}>
                        <strong>3. How to find or set your Telegram Username:</strong><br />
                        • Open the Telegram app on your phone or desktop.<br />
                        • Go to <strong>Settings ⚙️ &rarr; Edit Profile</strong> (or tap your name/photo).<br />
                        • Tap <strong>Username</strong>. If it says "None", choose your handle (e.g. <code>@my_name</code>) and tap Save.
                      </p>
                    </div>
                  </details>
                </div>
              </div>

              {/* WhatsApp User Section */}
              <div style={{ background: '#f0fdf4', padding: '14px 16px', borderRadius: '10px', border: '1px solid #bbf7d0', marginBottom: '14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                  <div style={{ fontWeight: 700, fontSize: '13px', color: '#166534', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span>💬 Personalized WhatsApp Alerts Routing (Chrome Port 9222 / 9223)</span>
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600, color: '#166534', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={strategyForm.enableWhatsapp}
                      onChange={(e) => setStrategyForm({ ...strategyForm, enableWhatsapp: e.target.checked })}
                    />
                    Enable WhatsApp
                  </label>
                </div>

                <div className="portfolio-form-row">
                  <div className="portfolio-form-group" style={{ flex: 2 }}>
                    <label className="portfolio-form-label">WhatsApp Phone Number *</label>
                    <input
                      type="text"
                      className="portfolio-form-input"
                      placeholder="e.g. 919951797149 (with country code, no + or spaces)"
                      value={strategyForm.whatsappPhone}
                      onChange={(e) => setStrategyForm({ ...strategyForm, whatsappPhone: e.target.value })}
                    />
                    <span style={{ fontSize: '10px', color: '#16a34a' }}>Dispatches direct WhatsApp notifications for Dip Buys, Profit Targets &amp; Exits via Chrome</span>
                  </div>
                  <div className="portfolio-form-group" style={{ flex: 1, display: 'flex', alignItems: 'flex-end' }}>
                    <button
                      type="button"
                      onClick={handleTestWhatsappAlert}
                      disabled={!strategyForm.whatsappPhone}
                      className="btn-outline"
                      style={{
                        fontSize: '11px',
                        padding: '8px 12px',
                        background: '#ffffff',
                        color: strategyForm.whatsappPhone ? '#15803d' : '#94a3b8',
                        borderColor: strategyForm.whatsappPhone ? '#86efac' : '#cbd5e1',
                        cursor: strategyForm.whatsappPhone ? 'pointer' : 'not-allowed',
                        width: '100%',
                        fontWeight: 600
                      }}
                      title="Send a live test message to your WhatsApp number via Chrome 9222/9223"
                    >
                      💬 Test WhatsApp
                    </button>
                  </div>
                </div>

                {/* Anti-Spam & Rate-Limiting Guarantees */}
                <div style={{ background: '#dcfce7', padding: '8px 12px', borderRadius: '6px', marginTop: '8px', fontSize: '11px', color: '#14532d' }}>
                  <div style={{ fontWeight: 700, marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <span>🛡️ Active Anti-Spam &amp; Rate-Limiting Protections:</span>
                  </div>
                  <ul style={{ margin: '2px 0 0 16px', padding: 0, lineHeight: '1.5' }}>
                    <li><strong>6-Hour Cooldown per Stock:</strong> Alerts for the same stock ticker won't repeat within 6 hours unless price drops or surges by an additional &ge; 2%.</li>
                    <li><strong>Max 5 Alerts per Day:</strong> Strictly capped to prevent notification spam or cluttering your chats.</li>
                    <li><strong>Smart Multi-Stock Digest:</strong> If multiple holdings qualify simultaneously, they are batched into a single summary digest instead of sending multiple pings.</li>
                    <li><strong>Actionable Only:</strong> Alerts trigger strictly for valid Buy Dips (under cap headroom), Profit Targets, and Advisory Exits. Never for normal hold fluctuations.</li>
                  </ul>
                </div>
              </div>

              {/* Star-Rating Capital Allocation Caps */}
              <div>
                <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a', marginBottom: '4px' }}>
                  ⭐ Conviction Allocation Capping (Budget per Stock)
                </div>
                <div style={{ fontSize: '12px', color: '#64748b', marginBottom: '10px' }}>
                  Star ratings are parsed automatically from WhatsApp &amp; Sheets scraping across all users. Configure your maximum capital ceiling per stock conviction rating:
                </div>

                <div className="portfolio-form-row" style={{ marginBottom: '10px' }}>
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">5★ Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      className="portfolio-form-input"
                      value={strategyForm.star5}
                      onChange={(e) => setStrategyForm({ ...strategyForm, star5: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹1,00,000 (1 Lakh)</span>
                  </div>

                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">4★ Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      className="portfolio-form-input"
                      value={strategyForm.star4}
                      onChange={(e) => setStrategyForm({ ...strategyForm, star4: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹80,000 (80k)</span>
                  </div>
                </div>

                <div className="portfolio-form-row" style={{ marginBottom: '10px' }}>
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">3★ Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      className="portfolio-form-input"
                      value={strategyForm.star3}
                      onChange={(e) => setStrategyForm({ ...strategyForm, star3: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹50,000 (50k)</span>
                  </div>

                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">2★ Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      className="portfolio-form-input"
                      value={strategyForm.star2}
                      onChange={(e) => setStrategyForm({ ...strategyForm, star2: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹30,000</span>
                  </div>
                </div>

                <div className="portfolio-form-row">
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">1★ Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="2000"
                      className="portfolio-form-input"
                      value={strategyForm.star1}
                      onChange={(e) => setStrategyForm({ ...strategyForm, star1: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹10,000</span>
                  </div>

                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Unrated Stocks Max Cap (₹)</label>
                    <input
                      type="number"
                      step="5000"
                      className="portfolio-form-input"
                      value={strategyForm.unrated}
                      onChange={(e) => setStrategyForm({ ...strategyForm, unrated: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>e.g. ₹25,000</span>
                  </div>
                </div>
              </div>

              {/* Thresholds */}
              <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '14px' }}>
                <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a', marginBottom: '8px' }}>
                  🎯 Buy Dip &amp; Sell Profit Thresholds
                </div>

                <div className="portfolio-form-row">
                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Buy Dip Threshold (%)</label>
                    <input
                      type="number"
                      step="1"
                      className="portfolio-form-input"
                      value={strategyForm.buyDipThresholdPercent}
                      onChange={(e) => setStrategyForm({ ...strategyForm, buyDipThresholdPercent: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>
                      Alert if price drops <strong>{strategyForm.buyDipThresholdPercent}%</strong> below your avg buy price &amp; cap has room
                    </span>
                  </div>

                  <div className="portfolio-form-group">
                    <label className="portfolio-form-label">Sell Profit Booking Threshold (%)</label>
                    <input
                      type="number"
                      step="1"
                      className="portfolio-form-input"
                      value={strategyForm.sellProfitThresholdPercent}
                      onChange={(e) => setStrategyForm({ ...strategyForm, sellProfitThresholdPercent: Number(e.target.value) })}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b' }}>
                      Alert to book profit when price rises <strong>+{strategyForm.sellProfitThresholdPercent}%</strong> above your avg buy price
                    </span>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="checkbox"
                      id="sellAdvisory"
                      checked={strategyForm.sellOnAdvisoryExit}
                      onChange={(e) => setStrategyForm({ ...strategyForm, sellOnAdvisoryExit: e.target.checked })}
                    />
                    <label htmlFor="sellAdvisory" style={{ fontSize: '13px', color: '#334155', cursor: 'pointer' }}>
                      Also alert sell when WhatsApp/Advisory issues SELL / EXIT for stocks in your portfolio
                    </label>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="checkbox"
                      id="enableTg"
                      checked={strategyForm.enableTelegram}
                      onChange={(e) => setStrategyForm({ ...strategyForm, enableTelegram: e.target.checked })}
                    />
                    <label htmlFor="enableTg" style={{ fontSize: '13px', color: '#334155', cursor: 'pointer' }}>
                      Enable automated Telegram notifications
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button className="btn-secondary" onClick={() => setShowStrategyModal(false)}>
                Cancel
              </button>
              <button className="btn-primary" style={{ background: '#4f46e5' }} onClick={handleSaveStrategySettings}>
                Save Strategy Settings
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3b: Per-Stock Top Cap & Lower Core Floor Editor */}
      {editingStockSaturationModal && (
        <div className="modal-overlay" onClick={() => setEditingStockSaturationModal(null)}>
          <div className="portfolio-modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '460px', width: '94%' }}>
            <div className="modal-header" style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '16px', color: '#0f172a' }}>
                  🎯 {editingStockSaturationModal.symbol} — Top &amp; Lower Saturation Caps
                </h3>
                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                  Current Invested: <strong>₹{editingStockSaturationModal.totalInvested.toLocaleString('en-IN')}</strong> ({currentUserId})
                </div>
              </div>
              <button className="modal-close-btn" onClick={() => setEditingStockSaturationModal(null)}>✕</button>
            </div>
            <div className="portfolio-modal-body" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Top Saturation Cap */}
              <div style={{ padding: '10px 12px', borderRadius: '8px', border: editingStockSaturationModal.topEnabled ? '1px solid #93c5fd' : '1px dashed #cbd5e1', background: '#f8fafc' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '13px', color: '#0f172a', cursor: 'pointer', marginBottom: '6px' }}>
                  <input
                    type="checkbox"
                    checked={editingStockSaturationModal.topEnabled}
                    onChange={(e) => setEditingStockSaturationModal({ ...editingStockSaturationModal, topEnabled: e.target.checked })}
                  />
                  <span>⬆️ Top Saturation Limit (Max Buy Cap)</span>
                </label>
                <input
                  type="number"
                  step="5000"
                  disabled={!editingStockSaturationModal.topEnabled}
                  className="portfolio-form-input"
                  value={editingStockSaturationModal.topCap}
                  onChange={(e) => setEditingStockSaturationModal({ ...editingStockSaturationModal, topCap: Number(e.target.value) })}
                />
                <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                  {editingStockSaturationModal.topEnabled
                    ? 'Buy dip alerts pause once invested capital reaches this ceiling.'
                    : 'Unlimited: Buy dip alerts stay active no matter how much you accumulate.'}
                </div>
              </div>

              {/* Lower Bottom Floor */}
              <div style={{ padding: '10px 12px', borderRadius: '8px', border: editingStockSaturationModal.lowerEnabled ? '1px solid #38bdf8' : '1px dashed #cbd5e1', background: '#f0f9ff' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '13px', color: '#0f172a', cursor: 'pointer', marginBottom: '6px' }}>
                  <input
                    type="checkbox"
                    checked={editingStockSaturationModal.lowerEnabled}
                    onChange={(e) => setEditingStockSaturationModal({ ...editingStockSaturationModal, lowerEnabled: e.target.checked })}
                  />
                  <span>⬇️ Lower Bottom Saturation Limit (Core Hold Floor)</span>
                </label>
                <input
                  type="number"
                  step="5000"
                  disabled={!editingStockSaturationModal.lowerEnabled}
                  className="portfolio-form-input"
                  value={editingStockSaturationModal.lowerCap}
                  onChange={(e) => setEditingStockSaturationModal({ ...editingStockSaturationModal, lowerCap: Number(e.target.value) })}
                />
                <div style={{ fontSize: '11px', color: '#0369a1', marginTop: '4px', lineHeight: 1.4 }}>
                  {editingStockSaturationModal.lowerEnabled
                    ? `Keeps existing holding up to ₹${Number(editingStockSaturationModal.lowerCap || 20000).toLocaleString('en-IN')}: suppresses automatic profit-booking sells; notifies ONLY on explicit Sell/Exit alerts. Buy alerts fire as usual.`
                    : 'Disabled: Standard profit target sell notifications remain active.'}
                </div>
              </div>
            </div>
            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button className="btn-secondary" onClick={() => setEditingStockSaturationModal(null)}>
                Cancel
              </button>
              <button className="btn-primary" style={{ background: '#2563eb' }} onClick={handleSaveStockSaturationModal}>
                Save {editingStockSaturationModal.symbol} Caps
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 4: Extracted Holdings Preview (Excel / Broker) */}
      {showExcelPreviewModal && excelExtractionResult && (
        <div className="modal-overlay" onClick={() => setShowExcelPreviewModal(false)}>
          <div className="portfolio-modal-content excel-preview-modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '900px', width: '95%' }}>
            <div className="modal-header" style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', padding: '14px 20px' }}>
              <div>
                <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '8px', fontSize: '16px', color: '#0f172a' }}>
                  <span>📊</span> Extracted Holdings Preview
                  <span style={{ fontSize: '11px', background: '#e0f2fe', color: '#0369a1', padding: '2px 8px', borderRadius: '12px', fontWeight: 700, border: '1px solid #bae6fd' }}>
                    {excelExtractionResult.brokerDetected || 'Zerodha'}
                  </span>
                </h3>
                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                  {excelExtractionResult.fileName ? `File: "${excelExtractionResult.fileName}" • ` : ''}
                  Extracted <strong>{excelExtractionResult.totalHoldings || 0}</strong> holdings
                </div>
              </div>
              <button className="modal-close-btn" onClick={() => setShowExcelPreviewModal(false)}>✕</button>
            </div>

            <div className="portfolio-modal-body" style={{ maxHeight: '70vh', overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {/* Summary KPI Cards */}
              <div className="excel-summary-grid">
                <div className="excel-summary-card">
                  <span className="excel-summary-label">Total Stocks</span>
                  <span className="excel-summary-value">{excelExtractionResult.totalHoldings || 0}</span>
                </div>
                <div className="excel-summary-card">
                  <span className="excel-summary-label">Total Invested</span>
                  <span className="excel-summary-value">₹{(excelExtractionResult.totalInvested || 0).toLocaleString('en-IN')}</span>
                </div>
                <div className="excel-summary-card">
                  <span className="excel-summary-label">Current Valuation</span>
                  <span className="excel-summary-value">₹{(excelExtractionResult.totalCurrentValue || 0).toLocaleString('en-IN')}</span>
                </div>
                <div className="excel-summary-card" style={{
                  background: (excelExtractionResult.totalPnl || 0) >= 0 ? '#f0fdf4' : '#fef2f2',
                  borderColor: (excelExtractionResult.totalPnl || 0) >= 0 ? '#bbf7d0' : '#fecaca'
                }}>
                  <span className="excel-summary-label">Total P&amp;L</span>
                  <span className="excel-summary-value" style={{
                    color: (excelExtractionResult.totalPnl || 0) >= 0 ? '#16a34a' : '#dc2626'
                  }}>
                    {(excelExtractionResult.totalPnl || 0) >= 0 ? '+' : ''}₹{(excelExtractionResult.totalPnl || 0).toLocaleString('en-IN')}
                    <span style={{ fontSize: '11px', fontWeight: 600, marginLeft: '4px' }}>
                      ({(excelExtractionResult.totalPnlPercent || 0) >= 0 ? '+' : ''}{excelExtractionResult.totalPnlPercent || 0}%)
                    </span>
                  </span>
                </div>
              </div>

              {/* Import Options Toolbar */}
              <div className="excel-import-options-bar" style={{
                background: '#f8fafc',
                padding: '10px 14px',
                borderRadius: '8px',
                border: '1px solid #e2e8f0',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <label style={{ fontSize: '13px', fontWeight: 600, color: '#334155' }}>Demat Account:</label>
                  <select
                    className="portfolio-form-input"
                    style={{ width: '160px', padding: '4px 8px', fontSize: '13px', height: '32px' }}
                    value={excelTargetDemat}
                    onChange={(e) => setExcelTargetDemat(e.target.value)}
                  >
                    <option value="Zerodha">Zerodha</option>
                    <option value="Groww">Groww</option>
                    <option value="Angel One">Angel One</option>
                    <option value="Upstox">Upstox</option>
                    <option value="Demat 1">Demat 1</option>
                    <option value="Demat 2">Demat 2</option>
                  </select>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input
                    type="checkbox"
                    id="excelReplaceExisting"
                    checked={excelReplaceExisting}
                    onChange={(e) => setExcelReplaceExisting(e.target.checked)}
                  />
                  <label htmlFor="excelReplaceExisting" style={{ fontSize: '13px', color: '#334155', cursor: 'pointer' }}>
                    Replace existing holdings in portfolio
                  </label>
                </div>
              </div>

              {/* Extracted Holdings Table */}
              <div className="excel-table-scroll-container" style={{ border: '1px solid #e2e8f0', borderRadius: '8px', overflowX: 'auto', maxHeight: '340px' }}>
                <table className="excel-preview-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', textAlign: 'left' }}>
                  <thead>
                    <tr style={{ background: '#f1f5f9', borderBottom: '2px solid #e2e8f0', color: '#475569', fontWeight: 700, position: 'sticky', top: 0, zIndex: 2 }}>
                      <th style={{ padding: '8px 10px' }}>#</th>
                      <th style={{ padding: '8px 10px' }}>Symbol</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>Qty</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>Avg Price (₹)</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>CMP (₹)</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>Invested (₹)</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>Current (₹)</th>
                      <th style={{ padding: '8px 10px', textAlign: 'right' }}>P&amp;L (₹ / %)</th>
                      <th style={{ padding: '8px 10px', textAlign: 'center' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {excelExtractionResult.holdings.map((h: any, idx: number) => {
                      const pnlVal = h.pnl != null ? h.pnl : ((h.currentValue || 0) - (h.invested || 0));
                      const isPositive = pnlVal >= 0;
                      return (
                        <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9', background: idx % 2 === 0 ? '#fff' : '#fafafa' }}>
                          <td style={{ padding: '8px 10px', color: '#94a3b8', fontSize: '11px' }}>{idx + 1}</td>
                          <td style={{ padding: '8px 10px' }}>
                            <div style={{ fontWeight: 700, color: '#0f172a' }}>{h.symbol}</div>
                            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '2px' }}>
                              {h.isin && <span style={{ fontSize: '10px', color: '#94a3b8', fontFamily: 'monospace' }}>{h.isin}</span>}
                              {h.sector && <span style={{ fontSize: '10px', background: '#f1f5f9', color: '#475569', padding: '1px 5px', borderRadius: '4px' }}>{h.sector}</span>}
                            </div>
                          </td>
                          <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 600 }}>{h.quantity}</td>
                          <td style={{ padding: '8px 10px', textAlign: 'right' }}>₹{Number(h.buyPrice || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                          <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0369a1', fontWeight: 600 }}>
                            ₹{Number(h.cmp || h.buyPrice || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                          </td>
                          <td style={{ padding: '8px 10px', textAlign: 'right' }}>₹{Number(h.invested || 0).toLocaleString('en-IN')}</td>
                          <td style={{ padding: '8px 10px', textAlign: 'right' }}>₹{Number(h.currentValue || 0).toLocaleString('en-IN')}</td>
                          <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, color: isPositive ? '#16a34a' : '#dc2626' }}>
                            {isPositive ? '+' : ''}₹{Number(pnlVal || 0).toLocaleString('en-IN')}
                            <div style={{ fontSize: '10px', fontWeight: 600 }}>
                              {isPositive ? '+' : ''}{Number(h.pnlPercent || 0).toFixed(2)}%
                            </div>
                          </td>
                          <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                            <button
                              type="button"
                              onClick={() => handleRemoveExcelPreviewRow(idx)}
                              title="Remove from import"
                              style={{
                                background: 'transparent',
                                border: 'none',
                                color: '#94a3b8',
                                cursor: 'pointer',
                                fontSize: '14px',
                                padding: '2px 6px',
                                borderRadius: '4px'
                              }}
                              onMouseEnter={(e) => (e.currentTarget.style.color = '#dc2626')}
                              onMouseLeave={(e) => (e.currentTarget.style.color = '#94a3b8')}
                            >
                              ✕
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="modal-footer" style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 20px',
              borderTop: '1px solid #e2e8f0',
              background: '#f8fafc',
              flexWrap: 'wrap',
              gap: '10px'
            }}>
              <div style={{ fontSize: '12px', color: '#64748b' }}>
                💡 Click <strong>Confirm &amp; Import</strong> to save to your personal portfolio and activate live monitoring.
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setShowExcelPreviewModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  style={{
                    background: 'linear-gradient(135deg, #059669 0%, #047857 100%)',
                    color: '#fff',
                    fontWeight: 700,
                    padding: '8px 18px',
                    boxShadow: '0 2px 6px rgba(5, 150, 105, 0.3)'
                  }}
                  onClick={handleConfirmExcelImport}
                  disabled={isImportingDump || (excelExtractionResult.holdings?.length === 0)}
                >
                  {isImportingDump ? '⏳ Importing Holdings...' : `✅ Confirm & Import (${excelExtractionResult.totalHoldings || 0} Stocks)`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal 5: Stock Research, Progress & Acquisitions/Transitions Details */}
      {selectedIntelSymbol && (
        <div className="modal-overlay" onClick={closeStockIntel}>
          <div
            className="portfolio-modal-content popup-swipe-container"
            style={{
              maxWidth: '860px',
              width: '95%',
              transform: swipeOffsetX !== 0 ? `translateX(${swipeOffsetX}px)` : undefined,
              transition: swipeOffsetX !== 0 ? 'none' : 'transform 0.18s ease-out'
            }}
            onClick={(e) => e.stopPropagation()}
            onTouchStart={handleModalTouchStart}
            onTouchMove={handleModalTouchMove}
            onTouchEnd={handleModalTouchEnd}
          >
            {(() => {
              const intel = stockIntelMap[selectedIntelSymbol] || null;
              const f = intel?.fundamentals || {};
              const qp = intel?.quarterlyProgress || null;
              const sh = intel?.shareholding || null;
              const pd = intel?.promotersDetail || null;
              const mf = intel?.mutualFundActivity || null;
              const bs = intel?.balanceSheetMetrics || null;
              const dvm = intel?.dvmScores || null;
              const decisionChecks = Array.isArray(intel?.decisionChecks) ? intel.decisionChecks : [];
              const prog = intel?.progressSummary || {};
              const sites = Array.isArray(intel?.websiteSnapshots) ? intel.websiteSnapshots : [];

              // Live CMP fallback & Card details from active signals + user's portfolio holdings
              const matchingSig = signals.find(s => (s.symbol || '').toUpperCase() === selectedIntelSymbol) || null;
              const matchingPos = (portfolioInsights?.aggregatedPositions || []).find((p: any) => (p.symbol || '').toUpperCase() === selectedIntelSymbol) || null;
              const matchingHoldings = (portfolioData?.holdings || []).filter((h: any) => (h.symbol || '').toUpperCase() === selectedIntelSymbol);
              const metrics = getStockMetricsSummary(selectedIntelSymbol);
              const displayPrice = f.currentPrice || matchingPos?.cmp || matchingSig?.currentCMP || null;
              const promoterPct = pd?.holdingPercent ?? sh?.promoters ?? null;
              const promoterDelta = pd?.qoqDelta ?? sh?.promoterDelta ?? null;
              const isFavModal = userFavorites.includes(selectedIntelSymbol);
              const isMutedModal = userExcludedStocks.includes(selectedIntelSymbol);
              const grwTone = getScoreColorTone(metrics.growthScore, 65, 40);
              const durTone = getScoreColorTone(dvm?.durability);
              const valTone = getScoreColorTone(dvm?.valuation);
              const momTone = getScoreColorTone(dvm?.momentum);

              const heldQty = matchingHoldings.reduce((acc: number, h: any) => acc + Number(h.quantity || 0), 0);
              const heldInvested = matchingHoldings.reduce((acc: number, h: any) => acc + Number(h.investedAmount || 0), 0);
              const heldAvg = heldQty > 0 ? heldInvested / heldQty : (matchingPos?.avgBuyPrice || 0);
              const heldCmp = matchingPos?.cmp || displayPrice || 0;
              const heldCurVal = heldCmp > 0 && heldQty > 0 ? heldCmp * heldQty : (matchingPos?.currentValue || 0);
              const heldPnlAmt = heldCurVal > 0 && heldInvested > 0 ? (heldCurVal - heldInvested) : 0;
              const heldPnlPct = heldInvested > 0 && heldCurVal > 0 ? ((heldPnlAmt / heldInvested) * 100) : 0;
              const callCeiling = matchingSig?.entryMax || matchingSig?.entryPrice || matchingSig?.entryMin || null;
              const vsCapPct = callCeiling && displayPrice ? (((displayPrice - callCeiling) / callCeiling) * 100) : null;

              return (
                <>
                  <div className="modal-header" style={{ background: 'linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%)', borderBottom: '1px solid #e2e8f0' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <h3 style={{ margin: 0 }}>📊 {selectedIntelSymbol} — Buy / Hold / Sell Research</h3>
                        <button
                          type="button"
                          className={`star-favorite-btn ${isFavModal ? 'is-favorited' : ''}`}
                          onClick={(e) => handleToggleFavorite(selectedIntelSymbol, e)}
                          title={isFavModal ? `Remove ${selectedIntelSymbol} from Favorites` : `Star ${selectedIntelSymbol} as Favorite`}
                          style={{ fontSize: '18px', padding: '0 4px' }}
                        >
                          {isFavModal ? '★' : '☆'}
                        </button>
                        <button
                          type="button"
                          className={`mute-stock-btn ${isMutedModal ? 'is-muted' : ''}`}
                          onClick={(e) => handleToggleExcludedStock(selectedIntelSymbol, e)}
                          title={isMutedModal ? `Unmute ${selectedIntelSymbol}` : `Mute ${selectedIntelSymbol}`}
                        >
                          {isMutedModal ? '🔕' : '🔔'}
                        </button>
                        {metrics.growthScore !== null && (
                          <span style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: '12px',
                            background: grwTone.bg,
                            color: grwTone.color,
                            border: `1px solid ${grwTone.border}`
                          }}>
                            {metrics.growthFullLabel}
                          </span>
                        )}
                        {metrics.lastSyncedIso && (
                          <span
                            style={{ fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '12px', background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1' }}
                            title={`Last synced: ${new Date(metrics.lastSyncedIso).toLocaleString('en-IN')}`}
                          >
                            🕒 Synced {metrics.lastSyncedText}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '12px', color: '#475569', marginTop: '3px' }}>
                        {intel?.companyName || matchingPos?.companyName || matchingSig?.companyName || selectedIntelCompany}
                        {intel?.sector ? ` • ${intel.sector}` : ''}
                        {intel?.industry ? ` (${intel.industry})` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ fontSize: '12px', padding: '5px 10px' }}
                        onClick={handleRefreshSingleStockIntel}
                        disabled={isScrapingIntelSymbol}
                      >
                        {isScrapingIntelSymbol ? '⏳ Fetching...' : '🔄 Refresh Data'}
                      </button>
                      <button className="modal-close-btn" onClick={closeStockIntel}>✕</button>
                    </div>
                  </div>

                  {/* Filter/Sort-Aware Prev / Swipe / Next Navigation Strip */}
                  {intelNavList.length > 1 && (
                    <div className="popup-swipe-nav-bar">
                      <button
                        type="button"
                        className="popup-swipe-btn"
                        disabled={!prevIntelItem}
                        onClick={() => navigateToIntelItem(prevIntelItem)}
                        title={prevIntelItem ? `Previous: ${prevIntelItem.symbol} (or swipe right / press ←)` : 'First stock in current view'}
                      >
                        ‹ {prevIntelItem ? prevIntelItem.symbol : 'Start'}
                      </button>
                      <div className="popup-swipe-status">
                        <strong>{currentIntelIndex >= 0 ? `${currentIntelIndex + 1} / ${intelNavList.length}` : `• / ${intelNavList.length}`}</strong>
                        <span className="popup-swipe-hint"> • Swipe ⇄ or ← / → ({activeTab === 'portfolio' ? 'Portfolio order' : 'Filtered order'})</span>
                      </div>
                      <button
                        type="button"
                        className="popup-swipe-btn"
                        disabled={!nextIntelItem}
                        onClick={() => navigateToIntelItem(nextIntelItem)}
                        title={nextIntelItem ? `Next: ${nextIntelItem.symbol} (or swipe left / press →)` : 'Last stock in current view'}
                      >
                        {nextIntelItem ? nextIntelItem.symbol : 'End'} ›
                      </button>
                    </div>
                  )}

                  <div ref={modalBodyRef} className="portfolio-modal-body" style={{ maxHeight: '76vh', overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    {/* Card Trade Signal & Portfolio Position Basic Details */}
                    {(matchingSig || matchingHoldings.length > 0 || matchingPos) && (
                      <div className="popup-card-summary-box">
                        {matchingSig && (
                          <div className="popup-card-summary-section">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                <span style={{ fontWeight: 700, fontSize: '12px', color: '#1e293b' }}>📌 Advisory Card Details</span>
                                <span className={`badge-action ${matchingSig.isExpired ? 'expired' : (matchingSig.action?.toLowerCase() || 'watch')}`}>
                                  {matchingSig.action}
                                </span>
                                {Number(matchingSig.rating || 0) > 0 && (
                                  <span style={{ fontSize: '11px', fontWeight: 700, color: '#b45309', background: '#fef3c7', padding: '1px 6px', borderRadius: '4px', border: '1px solid #fcd34d' }}>
                                    {'⭐'.repeat(Number(matchingSig.rating))} ({matchingSig.rating}★)
                                  </span>
                                )}
                                <span style={{ fontSize: '11px', fontWeight: 600, color: '#334155', background: '#e2e8f0', padding: '1px 6px', borderRadius: '4px' }}>
                                  {matchingSig.whatsappGroup === 'SOIC' ? '⚡ SOIC' : matchingSig.whatsappGroup === 'Watchlist' ? '📋 Watchlist' : ((matchingSig as any).sourceLabel || matchingSig.source || 'Advisory')}
                                </span>
                              </div>
                              <span style={{ fontSize: '11px', fontWeight: 700, color: matchingSig.isExpired ? '#be123c' : matchingSig.status === 'IN_BUY_RANGE' ? '#15803d' : '#475569' }}>
                                {matchingSig.isExpired ? '⛔ EXPIRED' : (matchingSig.statusReason || matchingSig.status)}
                              </span>
                            </div>
                            <div className="popup-card-summary-grid">
                              <div className="popup-summary-cell">
                                <span className="popup-summary-lbl">{matchingSig.action === 'BUY' ? 'Buy / Entry Range' : 'Exit Level'}</span>
                                <strong className="popup-summary-val">
                                  {matchingSig.entryMin && matchingSig.entryMax && matchingSig.entryMin !== matchingSig.entryMax
                                    ? `₹${matchingSig.entryMin} – ₹${matchingSig.entryMax}`
                                    : `₹${matchingSig.entryPrice || matchingSig.entryMax || matchingSig.entryMin || '-'}`}
                                </strong>
                              </div>
                              <div className="popup-summary-cell">
                                <span className="popup-summary-lbl">Live CMP &amp; Gap</span>
                                <strong className="popup-summary-val">
                                  {displayPrice ? `₹${displayPrice}` : '-'}
                                  {vsCapPct !== null && (
                                    <span style={{ fontSize: '11px', marginLeft: '4px', color: vsCapPct <= 0 ? '#16a34a' : vsCapPct <= 4 ? '#d97706' : '#dc2626' }}>
                                      ({vsCapPct > 0 ? `+${vsCapPct.toFixed(1)}% above` : `${vsCapPct.toFixed(1)}% below`})
                                    </span>
                                  )}
                                </strong>
                              </div>
                              {matchingSig.target1 && (
                                <div className="popup-summary-cell">
                                  <span className="popup-summary-lbl">Target</span>
                                  <strong className="popup-summary-val" style={{ color: '#15803d' }}>₹{matchingSig.target1}</strong>
                                </div>
                              )}
                              {matchingSig.stopLoss && (
                                <div className="popup-summary-cell">
                                  <span className="popup-summary-lbl">Stop Loss</span>
                                  <strong className="popup-summary-val" style={{ color: '#dc2626' }}>₹{matchingSig.stopLoss}</strong>
                                </div>
                              )}
                              {matchingSig.cmpUpdatedAt && (
                                <div className="popup-summary-cell">
                                  <span className="popup-summary-lbl">CMP Synced</span>
                                  <strong className="popup-summary-val">{formatRelativeSyncTime(matchingSig.cmpUpdatedAt)}</strong>
                                </div>
                              )}
                            </div>
                          </div>
                        )}

                        {(matchingHoldings.length > 0 || matchingPos) && (
                          <div className="popup-card-summary-section" style={matchingSig ? { marginTop: '8px', paddingTop: '8px', borderTop: '1px dashed #cbd5e1' } : undefined}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
                              <span style={{ fontWeight: 700, fontSize: '12px', color: '#1e293b' }}>
                                💼 My Portfolio Position ({matchingHoldings.map((h: any) => h.dematAccount).filter((v: string, i: number, a: string[]) => v && a.indexOf(v) === i).join(', ') || currentUserId})
                              </span>
                              {matchingPos?.starRating > 0 && (
                                <span style={{ fontSize: '11px', fontWeight: 700, color: '#4338ca', background: '#e0e7ff', padding: '1px 6px', borderRadius: '4px' }}>
                                  ⭐ {matchingPos.starRating}★ • {matchingPos.strategyStatus?.replace(/_/g, ' ') || 'HOLDING'}
                                </span>
                              )}
                            </div>
                            <div className="popup-card-summary-grid">
                              <div className="popup-summary-cell">
                                <span className="popup-summary-lbl">Qty &amp; Avg Buy</span>
                                <strong className="popup-summary-val">{heldQty || matchingPos?.totalQuantity || 0} sh @ ₹{Math.round(heldAvg).toLocaleString('en-IN')}</strong>
                              </div>
                              <div className="popup-summary-cell">
                                <span className="popup-summary-lbl">Invested / Current</span>
                                <strong className="popup-summary-val">₹{Math.round(heldInvested).toLocaleString('en-IN')} / ₹{Math.round(heldCurVal).toLocaleString('en-IN')}</strong>
                              </div>
                              <div className="popup-summary-cell">
                                <span className="popup-summary-lbl">Unrealized P&amp;L</span>
                                <strong className="popup-summary-val" style={{ color: heldPnlPct >= 0 ? '#16a34a' : '#dc2626' }}>
                                  {heldPnlPct >= 0 ? '+' : ''}{heldPnlPct.toFixed(1)}% ({heldPnlAmt >= 0 ? '+' : ''}₹{Math.round(heldPnlAmt).toLocaleString('en-IN')})
                                </strong>
                              </div>
                              {(() => {
                                const popupCap = getStockCapMetrics(selectedIntelSymbol, heldInvested, matchingPos);
                                return (
                                  <div className="popup-summary-cell">
                                    <span className="popup-summary-lbl">Saturation Limits</span>
                                    <strong className="popup-summary-val">
                                      {popupCap.topSatEnabled ? `${popupCap.capFillPercent}% of ₹${(popupCap.effectiveCap / 1000).toFixed(0)}k` : '♾️ Top Cap Off'}
                                      {popupCap.lowerSatEnabled ? ` | Floor ₹${(popupCap.effectiveLowerCap / 1000).toFixed(0)}k` : ''}
                                    </strong>
                                  </div>
                                );
                              })()}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {isScrapingIntelSymbol && (!intel || (!f.stockPE && !mf)) ? (
                      <div style={{ textAlign: 'center', padding: '32px', color: '#475569' }}>
                        ⏳ Collecting Mutual Funds, Promoters, Fundamentals &amp; DVM scores directly for <strong>{selectedIntelSymbol}</strong>...
                      </div>
                    ) : !intel ? (
                      <div style={{ textAlign: 'center', padding: '24px', color: '#64748b' }}>
                        No cached data yet. Click <strong>🔄 Refresh Data</strong> above to populate details directly.
                      </div>
                    ) : (
                      <>
                        {/* Progress Summary & Strong Growth / DVM Scores */}
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '12px 14px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <div style={{ fontWeight: 700, fontSize: '13px', color: '#0f172a' }}>
                              📈 {prog.headline || 'Synced'}
                            </div>
                            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                              {metrics.growthScore !== null && (
                                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '6px', background: grwTone.bg, color: grwTone.color, border: `1px solid ${grwTone.border}` }}>
                                  {metrics.growthFullLabel}: {metrics.growthScore}/100
                                </span>
                              )}
                              {dvm && dvm.durability !== null && dvm.durability !== undefined && (
                                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '6px', background: durTone.bg, color: durTone.color, border: `1px solid ${durTone.border}` }}>
                                  Durability: {dvm.durability}/100
                                </span>
                              )}
                              {dvm && dvm.valuation !== null && dvm.valuation !== undefined && (
                                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '6px', background: valTone.bg, color: valTone.color, border: `1px solid ${valTone.border}` }}>
                                  Valuation: {dvm.valuation}/100
                                </span>
                              )}
                              {dvm && dvm.momentum !== null && dvm.momentum !== undefined && (
                                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '6px', background: momTone.bg, color: momTone.color, border: `1px solid ${momTone.border}` }}>
                                  Momentum: {dvm.momentum}/100
                                </span>
                              )}
                            </div>
                          </div>
                          {intel.about && (
                            <div style={{ fontSize: '12px', color: '#475569', lineHeight: 1.45, marginTop: '6px' }}>{intel.about}</div>
                          )}
                        </div>

                        {/* Key Fundamentals Grid */}
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))', gap: '8px' }}>
                          {[
                            { label: 'Market Cap', value: f.marketCap || '-' },
                            { label: 'Live Price', value: displayPrice ? `₹${displayPrice}` : '-' },
                            { label: '52W High / Low', value: f.highLow ? `${f.highLow}${f.pctBelow52WHigh !== undefined ? ` (-${f.pctBelow52WHigh}%)` : ''}` : '-' },
                            { label: 'P/E Ratio', value: f.stockPE ?? '-' },
                            { label: 'P/B Ratio', value: f.priceToBook ?? '-' },
                            { label: 'ROCE %', value: f.roce !== undefined && f.roce !== null ? `${f.roce}%` : '-' },
                            { label: 'ROE %', value: f.roe !== undefined && f.roe !== null ? `${f.roe}%` : '-' },
                            { label: 'Debt / Equity', value: bs?.debtToEquity !== null && bs?.debtToEquity !== undefined ? `${bs.debtToEquity}x` : '-' },
                            { label: 'Op Cash Flow', value: bs?.operatingCashFlowCr !== null && bs?.operatingCashFlowCr !== undefined ? `₹${bs.operatingCashFlowCr} Cr` : '-' }
                          ].map((m, idx) => (
                            <div key={idx} style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '8px 10px' }}>
                              <div style={{ fontSize: '10px', color: '#64748b', textTransform: 'uppercase', fontWeight: 600 }}>{m.label}</div>
                              <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>{m.value}</div>
                            </div>
                          ))}
                        </div>

                        {/* Buy / Hold / Sell Decision Readiness Checklist */}
                        {decisionChecks.length > 0 && (
                          <div style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '12px 14px' }}>
                            <h4 style={{ margin: '0 0 8px 0', fontSize: '14px', color: '#0f172a' }}>
                              🧭 Buy / Hold / Sell Decision Checklist
                            </h4>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' }}>
                              {decisionChecks.map((chk: any, idx: number) => (
                                <div key={idx} style={{
                                  padding: '8px 10px',
                                  borderRadius: '6px',
                                  fontSize: '12px',
                                  border: chk.status === 'POSITIVE' ? '1px solid #bbf7d0' : chk.status === 'CAUTION' ? '1px solid #fecaca' : '1px solid #e2e8f0',
                                  background: chk.status === 'POSITIVE' ? '#f0fdf4' : chk.status === 'CAUTION' ? '#fef2f2' : '#f8fafc'
                                }}>
                                  <div style={{ fontWeight: 700, color: chk.status === 'POSITIVE' ? '#166534' : chk.status === 'CAUTION' ? '#991b1b' : '#334155', marginBottom: '2px' }}>
                                    {chk.status === 'POSITIVE' ? '✅' : chk.status === 'CAUTION' ? '⚠️' : 'ℹ️'} {chk.area}
                                  </div>
                                  <div style={{ color: '#334155', lineHeight: 1.35 }}>{chk.text}</div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Mutual Funds Purchasing Level */}
                        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '12px 14px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                            <h4 style={{ margin: 0, fontSize: '14px', color: '#0f172a' }}>
                              🏦 Mutual Funds Purchasing Level {mf?.period ? `(${mf.period})` : ''}
                            </h4>
                            {mf?.flowVerdict && (
                              <span style={{
                                fontSize: '11px',
                                fontWeight: 700,
                                padding: '2px 8px',
                                borderRadius: '10px',
                                background: mf.flowVerdict === 'NET_BUYING' ? '#dcfce7' : mf.flowVerdict === 'NET_SELLING' ? '#fee2e2' : '#fef3c7',
                                color: mf.flowVerdict === 'NET_BUYING' ? '#166534' : mf.flowVerdict === 'NET_SELLING' ? '#991b1b' : '#92400e'
                              }}>
                                {mf.flowVerdict.replace('_', ' ')}
                              </span>
                            )}
                          </div>

                          {mf && mf.schemesCount > 0 ? (
                            <>
                              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px', marginBottom: '10px' }}>
                                <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                                  <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>TOTAL MF SCHEMES</div>
                                  <div style={{ fontSize: '13px', fontWeight: 700 }}>{mf.schemesCount}</div>
                                </div>
                                <div style={{ background: '#f0fdf4', padding: '6px 10px', borderRadius: '6px' }}>
                                  <div style={{ fontSize: '10px', color: '#166534', fontWeight: 600 }}>BUYING / ADDING</div>
                                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#166534' }}>{mf.buyingSchemesCount} schemes</div>
                                </div>
                                <div style={{ background: '#fef2f2', padding: '6px 10px', borderRadius: '6px' }}>
                                  <div style={{ fontSize: '10px', color: '#991b1b', fontWeight: 600 }}>TRIMMING / SELLING</div>
                                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#991b1b' }}>{mf.sellingSchemesCount} schemes</div>
                                </div>
                                <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                                  <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>NET SHARES CHANGE</div>
                                  <div style={{ fontSize: '13px', fontWeight: 700, color: mf.netSharesChange >= 0 ? '#16a34a' : '#dc2626' }}>
                                    {mf.netSharesChange >= 0 ? '+' : ''}{Number(mf.netSharesChange || 0).toLocaleString('en-IN')}
                                  </div>
                                </div>
                                <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                                  <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>TRACKED MF AUM</div>
                                  <div style={{ fontSize: '13px', fontWeight: 700 }}>₹{Number(mf.totalAumCr || 0).toLocaleString('en-IN')} Cr</div>
                                </div>
                              </div>

                              {Array.isArray(mf.topSchemes) && mf.topSchemes.length > 0 && (
                                <div style={{ overflowX: 'auto' }}>
                                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                                    <thead>
                                      <tr style={{ background: '#f1f5f9', textAlign: 'left' }}>
                                        <th style={{ padding: '5px 8px', borderBottom: '1px solid #cbd5e1' }}>Mutual Fund Scheme</th>
                                        <th style={{ padding: '5px 8px', borderBottom: '1px solid #cbd5e1' }}>AUM (Cr)</th>
                                        <th style={{ padding: '5px 8px', borderBottom: '1px solid #cbd5e1' }}>Shares Held</th>
                                        <th style={{ padding: '5px 8px', borderBottom: '1px solid #cbd5e1' }}>Month Change</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {mf.topSchemes.slice(0, 8).map((sc: any, i: number) => (
                                        <tr key={i}>
                                          <td style={{ padding: '5px 8px', borderBottom: '1px solid #e2e8f0', fontWeight: 600 }}>{sc.schemeName}</td>
                                          <td style={{ padding: '5px 8px', borderBottom: '1px solid #e2e8f0' }}>{sc.aumCr ? `₹${sc.aumCr}` : '-'}</td>
                                          <td style={{ padding: '5px 8px', borderBottom: '1px solid #e2e8f0' }}>{sc.sharesHeld ? Number(sc.sharesHeld).toLocaleString('en-IN') : '-'}</td>
                                          <td style={{
                                            padding: '5px 8px',
                                            borderBottom: '1px solid #e2e8f0',
                                            fontWeight: 700,
                                            color: (sc.monthChange || 0) > 0 ? '#16a34a' : (sc.monthChange || 0) < 0 ? '#dc2626' : '#64748b'
                                          }}>
                                            {sc.monthChange !== null && sc.monthChange !== undefined
                                              ? `${sc.monthChange > 0 ? '+' : ''}${Number(sc.monthChange).toLocaleString('en-IN')}${sc.monthChangePct !== null ? ` (${sc.monthChangePct > 0 ? '+' : ''}${sc.monthChangePct}%)` : ''}`
                                              : '-'}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </>
                          ) : (
                            <div style={{ fontSize: '12px', color: '#64748b' }}>
                              DII Shareholding: {sh?.dii ?? '-'}% {sh?.diiDelta !== null && sh?.diiDelta !== undefined ? `(${sh.diiDelta >= 0 ? '+' : ''}${sh.diiDelta}% QoQ)` : ''} • FII: {sh?.fii ?? '-'}%
                            </div>
                          )}
                        </div>

                        {/* Promoters & Ownership Details */}
                        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '12px 14px' }}>
                          <h4 style={{ margin: '0 0 8px 0', fontSize: '14px', color: '#0f172a' }}>
                            🏛️ Promoters &amp; Institutional Ownership {sh?.period ? `(${sh.period})` : ''}
                          </h4>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px', marginBottom: '10px' }}>
                            <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                              <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>PROMOTERS %</div>
                              <div style={{ fontSize: '13px', fontWeight: 700 }}>
                                {promoterPct !== null ? `${promoterPct}%` : '-'}
                                {promoterDelta !== null && promoterDelta !== 0 && (
                                  <span style={{ fontSize: '11px', marginLeft: '4px', color: promoterDelta > 0 ? '#16a34a' : '#dc2626' }}>
                                    ({promoterDelta > 0 ? '+' : ''}{promoterDelta}%)
                                  </span>
                                )}
                              </div>
                            </div>
                            <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                              <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>FII HOLDING %</div>
                              <div style={{ fontSize: '13px', fontWeight: 700 }}>
                                {sh?.fii !== null && sh?.fii !== undefined ? `${sh.fii}%` : '-'}
                                {sh?.fiiDelta ? <span style={{ fontSize: '11px', marginLeft: '4px', color: sh.fiiDelta > 0 ? '#16a34a' : '#dc2626' }}>({sh.fiiDelta > 0 ? '+' : ''}{sh.fiiDelta}%)</span> : null}
                              </div>
                            </div>
                            <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                              <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>DII / MF HOLDING %</div>
                              <div style={{ fontSize: '13px', fontWeight: 700 }}>
                                {sh?.dii !== null && sh?.dii !== undefined ? `${sh.dii}%` : '-'}
                                {sh?.diiDelta ? <span style={{ fontSize: '11px', marginLeft: '4px', color: sh.diiDelta > 0 ? '#16a34a' : '#dc2626' }}>({sh.diiDelta > 0 ? '+' : ''}{sh.diiDelta}%)</span> : null}
                              </div>
                            </div>
                            <div style={{ background: '#f8fafc', padding: '6px 10px', borderRadius: '6px' }}>
                              <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>PUBLIC / SHAREHOLDERS</div>
                              <div style={{ fontSize: '13px', fontWeight: 700 }}>
                                {sh?.public !== null && sh?.public !== undefined ? `${sh.public}%` : '-'}
                                {sh?.shareholdersCount ? ` (${Number(sh.shareholdersCount).toLocaleString('en-IN')})` : ''}
                              </div>
                            </div>
                          </div>

                          {(pd?.pledgeNote || pd?.promoterActivityNote || pd?.retailActivityNote) && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '10px', fontSize: '12px' }}>
                              {pd.pledgeNote && <div>🔒 <strong>Pledge:</strong> {pd.pledgeNote}</div>}
                              {pd.promoterActivityNote && <div>👤 <strong>Promoter Activity:</strong> {pd.promoterActivityNote}</div>}
                              {pd.retailActivityNote && <div>👥 <strong>Retail Activity:</strong> {pd.retailActivityNote}</div>}
                            </div>
                          )}

                          {pd?.topPromoters && pd.topPromoters.length > 0 && (
                            <div style={{ marginBottom: '10px', overflowX: 'auto' }}>
                              <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>Top Named Promoters</div>
                              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                                <thead>
                                  <tr style={{ background: '#f1f5f9', textAlign: 'left' }}>
                                    <th style={{ padding: '4px 8px', borderBottom: '1px solid #cbd5e1' }}>Promoter Entity</th>
                                    <th style={{ padding: '4px 8px', borderBottom: '1px solid #cbd5e1' }}>Shares</th>
                                    <th style={{ padding: '4px 8px', borderBottom: '1px solid #cbd5e1' }}>Stake %</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {pd.topPromoters.map((tp: any, i: number) => (
                                    <tr key={i}>
                                      <td style={{ padding: '4px 8px', borderBottom: '1px solid #e2e8f0', fontWeight: 600 }}>{tp.name}</td>
                                      <td style={{ padding: '4px 8px', borderBottom: '1px solid #e2e8f0' }}>{tp.shares}</td>
                                      <td style={{ padding: '4px 8px', borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>{tp.percent}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}

                          {sh?.history?.periods?.length > 0 && (
                            <div style={{ overflowX: 'auto' }}>
                              <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>Quarterly Ownership Trend (%)</div>
                              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                                <thead>
                                  <tr style={{ background: '#f1f5f9', textAlign: 'left' }}>
                                    <th style={{ padding: '4px 8px', borderBottom: '1px solid #cbd5e1' }}>Category</th>
                                    {sh.history.periods.map((p: string, i: number) => (
                                      <th key={i} style={{ padding: '4px 8px', borderBottom: '1px solid #cbd5e1' }}>{p}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {[
                                    { label: 'Promoters', arr: sh.history.promoters },
                                    { label: 'DIIs / MFs', arr: sh.history.dii },
                                    { label: 'FIIs', arr: sh.history.fii },
                                    { label: 'Public', arr: sh.history.public }
                                  ].map((row, idx) => (
                                    <tr key={idx}>
                                      <td style={{ padding: '4px 8px', fontWeight: 600, borderBottom: '1px solid #e2e8f0' }}>{row.label}</td>
                                      {(row.arr || []).map((v: number, i: number) => (
                                        <td key={i} style={{ padding: '4px 8px', borderBottom: '1px solid #e2e8f0' }}>{v !== null && v !== undefined ? `${v}%` : '-'}</td>
                                      ))}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>

                        {/* Quarterly Trajectory */}
                        {qp && Array.isArray(qp.periods) && qp.periods.length > 0 && (
                          <div>
                            <h4 style={{ margin: '0 0 8px 0', fontSize: '14px', color: '#0f172a' }}>
                              📅 Quarterly Progress (₹ Cr)
                            </h4>
                            <div style={{ overflowX: 'auto' }}>
                              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', background: '#fff' }}>
                                <thead>
                                  <tr style={{ background: '#f1f5f9', textAlign: 'left' }}>
                                    <th style={{ padding: '6px 8px', borderBottom: '1px solid #cbd5e1' }}>Metric</th>
                                    {qp.periods.map((p: string, i: number) => (
                                      <th key={i} style={{ padding: '6px 8px', borderBottom: '1px solid #cbd5e1' }}>{p}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  <tr>
                                    <td style={{ padding: '6px 8px', fontWeight: 600, borderBottom: '1px solid #e2e8f0' }}>Sales</td>
                                    {qp.sales.map((v: number, i: number) => (
                                      <td key={i} style={{ padding: '6px 8px', borderBottom: '1px solid #e2e8f0' }}>{v ?? '-'}</td>
                                    ))}
                                  </tr>
                                  <tr>
                                    <td style={{ padding: '6px 8px', fontWeight: 600, borderBottom: '1px solid #e2e8f0' }}>OPM %</td>
                                    {(qp.opmPercent || []).map((v: number, i: number) => (
                                      <td key={i} style={{ padding: '6px 8px', borderBottom: '1px solid #e2e8f0' }}>{v !== null && v !== undefined ? `${v}%` : '-'}</td>
                                    ))}
                                  </tr>
                                  <tr>
                                    <td style={{ padding: '6px 8px', fontWeight: 600 }}>Net Profit</td>
                                    {qp.netProfit.map((v: number, i: number) => (
                                      <td key={i} style={{ padding: '6px 8px' }}>{v ?? '-'}</td>
                                    ))}
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}

                        {/* Pros & Cons */}
                        {((intel.pros && intel.pros.length > 0) || (intel.cons && intel.cons.length > 0)) && (
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
                            {intel.pros?.length > 0 && (
                              <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '6px', padding: '10px 12px' }}>
                                <div style={{ fontWeight: 700, fontSize: '12px', color: '#166534', marginBottom: '4px' }}>✅ Key Strengths</div>
                                <ul style={{ margin: 0, paddingLeft: '16px', fontSize: '11px', color: '#14532d' }}>
                                  {intel.pros.map((p: string, i: number) => <li key={i}>{p}</li>)}
                                </ul>
                              </div>
                            )}
                            {intel.cons?.length > 0 && (
                              <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '6px', padding: '10px 12px' }}>
                                <div style={{ fontWeight: 700, fontSize: '12px', color: '#991b1b', marginBottom: '4px' }}>⚠️ Key Watchouts</div>
                                <ul style={{ margin: 0, paddingLeft: '16px', fontSize: '11px', color: '#7f1d1d' }}>
                                  {intel.cons.map((c: string, i: number) => <li key={i}>{c}</li>)}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Compact Data Source Sync Status Bar (All data already extracted above) */}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', paddingTop: '8px', borderTop: '1px solid #e2e8f0', fontSize: '11px', color: '#64748b' }}>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                            <span>Sources Synced:</span>
                            {sites.map((ws: any, idx: number) => (
                              <span key={idx} style={{
                                padding: '2px 7px',
                                borderRadius: '10px',
                                background: ws.status === 'ok' ? '#dcfce7' : '#f1f5f9',
                                color: ws.status === 'ok' ? '#166534' : '#475569',
                                fontWeight: 600
                              }}>
                                {ws.siteName}
                              </span>
                            ))}
                            {metrics.lastSyncedIso && (
                              <span style={{ marginLeft: '4px', fontWeight: 600, color: '#475569' }}>
                                • 🕒 {metrics.lastSyncedText} ({new Date(metrics.lastSyncedIso).toLocaleString('en-IN')})
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="btn-outline"
                            style={{ fontSize: '11px', padding: '3px 10px' }}
                            onClick={() => { closeStockIntel(); setShowWebsitesModal(true); }}
                          >
                            🌐 Manage / Add Websites
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* Modal 6: Research Websites Configuration & Batch Scraper */}
      {showWebsitesModal && (
        <div className="modal-overlay" onClick={() => setShowWebsitesModal(false)}>
          <div className="portfolio-modal-content" style={{ maxWidth: '780px', width: '95%' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header" style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
              <div>
                <h3 style={{ margin: 0 }}>🌐 Configured Stock Research Websites</h3>
                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                  Existing built-in sources (Screener, Tijori, Trendlyne, Tickertape, Filings) &amp; custom sites scraped into DB.
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn-success"
                  style={{ fontSize: '12px', padding: '6px 12px', backgroundColor: '#4f46e5' }}
                  onClick={handleScrapeAllStocksIntel}
                  disabled={isScrapingAllIntel}
                >
                  {isScrapingAllIntel ? '⏳ Scraping Batch...' : '⚡ Scrape Tracked Stocks'}
                </button>
                <button className="modal-close-btn" onClick={() => setShowWebsitesModal(false)}>✕</button>
              </div>
            </div>

            <div className="portfolio-modal-body" style={{ maxHeight: '72vh', overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Existing Websites List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {researchWebsites.map((site) => (
                  <div key={site.id} style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '12px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: '1px solid #e2e8f0',
                    background: site.enabled !== false ? '#fff' : '#f8fafc',
                    opacity: site.enabled !== false ? 1 : 0.7
                  }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '13px', color: '#0f172a' }}>{site.name}</strong>
                        <span style={{ fontSize: '10px', background: site.builtIn ? '#e0e7ff' : '#dcfce7', color: site.builtIn ? '#3730a3' : '#166534', padding: '1px 6px', borderRadius: '10px', fontWeight: 700 }}>
                          {site.builtIn ? 'Built-in' : 'Custom'}
                        </span>
                        <span style={{ fontSize: '10px', color: '#64748b' }}>{site.category}</span>
                      </div>
                      <div style={{ fontSize: '11px', color: '#2563eb', wordBreak: 'break-all', marginTop: '2px' }}>{site.urlTemplate}</div>
                      {site.description && <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{site.description}</div>}
                      {site.lastScrapedAt && (
                        <div style={{ fontSize: '10px', color: '#059669', marginTop: '2px' }}>
                          Last synced: {new Date(site.lastScrapedAt).toLocaleString('en-IN')}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn-outline"
                        style={{
                          fontSize: '11px',
                          padding: '4px 10px',
                          borderColor: site.enabled !== false ? '#16a34a' : '#94a3b8',
                          color: site.enabled !== false ? '#166534' : '#475569'
                        }}
                        onClick={() => handleToggleResearchWebsite(site.id)}
                      >
                        {site.enabled !== false ? '✅ Active' : '⏸ Paused'}
                      </button>
                      {!site.builtIn && (
                        <button
                          type="button"
                          className="btn-outline"
                          style={{ fontSize: '11px', padding: '4px 8px', borderColor: '#ef4444', color: '#dc2626' }}
                          onClick={() => handleDeleteResearchWebsite(site.id)}
                        >
                          🗑️
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Add New Website Form */}
              <form onSubmit={handleSaveResearchWebsite} style={{ background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '12px 14px' }}>
                <h4 style={{ margin: '0 0 8px 0', fontSize: '13px', color: '#0f172a' }}>➕ Add New Research Website</h4>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' }}>
                  <input
                    type="text"
                    required
                    placeholder="Website Name (e.g. Moneycontrol / Tijori)"
                    value={websiteForm.name}
                    onChange={(e) => setWebsiteForm(prev => ({ ...prev, name: e.target.value }))}
                    style={{ padding: '7px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                  />
                  <input
                    type="text"
                    placeholder="Category (e.g. Filings, Ratios, News)"
                    value={websiteForm.category}
                    onChange={(e) => setWebsiteForm(prev => ({ ...prev, category: e.target.value }))}
                    style={{ padding: '7px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                  />
                </div>
                <input
                  type="url"
                  required
                  placeholder="URL Template — supports {SYMBOL}, {SLUG}, {NAME}, {QUERY}"
                  value={websiteForm.urlTemplate}
                  onChange={(e) => setWebsiteForm(prev => ({ ...prev, urlTemplate: e.target.value }))}
                  style={{ width: '100%', boxSizing: 'border-box', marginTop: '8px', padding: '7px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '8px', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '11px', color: '#64748b' }}>
                    Placeholders: <code>{'{SYMBOL}'}</code>, <code>{'{SLUG}'}</code>, <code>{'{NAME}'}</code>, <code>{'{QUERY}'}</code>
                  </span>
                  <button type="submit" className="btn-primary" style={{ padding: '6px 14px', fontSize: '12px' }}>
                    ➕ Save Website
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default EquityPage;
