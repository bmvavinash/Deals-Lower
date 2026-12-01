import { EQUITY_STATIC_BACKUP, EquityStaticBackupData } from '../data/equityStaticBackup';

const STORAGE_KEY_DASHBOARD = 'equity_cached_dashboard_v2';
const STORAGE_KEY_PORTFOLIO_PREFIX = 'equity_cached_portfolio_v2_';
const STORAGE_KEY_LAST_LIVE_SYNC = 'equity_last_live_sync_time_v2';

// Clean legacy v1 cache keys on initial import to purge stale historical CMPs
if (typeof window !== 'undefined' && window.localStorage) {
  try {
    Object.keys(localStorage).forEach(k => {
      if (k.startsWith('equity_cached_dashboard_v1') || k.startsWith('equity_cached_portfolio_v1_')) {
        localStorage.removeItem(k);
      }
    });
  } catch (_) {}
}

export interface CachedDashboardResult {
  signals: any[];
  insights: any[];
  notifications: any[];
  waFeed: any[];
  sheetSnapshots: Record<string, any>;
  whatsappGroupsStatus: Record<string, any>;
  schedulerState: any;
  cachedAt: string;
  isOldData: boolean;
  cacheSource: 'static_backup' | 'browser_cache' | 'live';
}

export interface CachedPortfolioResult {
  portfolioData: any;
  portfolioInsights: any;
  cachedAt: string;
  isOldData: boolean;
  cacheSource: 'static_backup' | 'browser_cache' | 'live';
}

/**
 * Helper to format ISO timestamp into user-friendly IST string
 */
export function formatCacheTimestamp(isoDateStr?: string | null): string {
  if (!isoDateStr) return 'Pre-bundled Static Snapshot';
  try {
    const d = new Date(isoDateStr);
    if (isNaN(d.getTime())) return isoDateStr;
    return d.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }) + ' IST';
  } catch {
    return isoDateStr;
  }
}

export const equityCache = {
  /**
   * Retrieves the initial dashboard data synchronously on mount.
   * Checks localStorage first, then immediately falls back to the pre-bundled static snapshot.
   */
  getInitialDashboardData(): CachedDashboardResult {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const stored = localStorage.getItem(STORAGE_KEY_DASHBOARD);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && Array.isArray(parsed.signals) && parsed.signals.length > 0) {
            return {
              signals: parsed.signals,
              insights: parsed.insights || EQUITY_STATIC_BACKUP.insights,
              notifications: parsed.notifications || EQUITY_STATIC_BACKUP.notifications,
              waFeed: parsed.waFeed || [],
              sheetSnapshots: parsed.sheetSnapshots || EQUITY_STATIC_BACKUP.sheetSnapshots,
              whatsappGroupsStatus: parsed.whatsappGroupsStatus || EQUITY_STATIC_BACKUP.whatsappGroupsStatus,
              schedulerState: parsed.schedulerState || EQUITY_STATIC_BACKUP.schedulerState,
              cachedAt: parsed.cachedAt || EQUITY_STATIC_BACKUP.cachedAt,
              isOldData: true,
              cacheSource: 'browser_cache'
            };
          }
        }
      }
    } catch (e) {
      console.warn('[equityCache] Error reading dashboard cache:', e);
    }

    // Default to the pre-bundled static backup (0ms instant render)
    return {
      signals: EQUITY_STATIC_BACKUP.signals || [],
      insights: EQUITY_STATIC_BACKUP.insights || [],
      notifications: EQUITY_STATIC_BACKUP.notifications || [],
      waFeed: [],
      sheetSnapshots: EQUITY_STATIC_BACKUP.sheetSnapshots || {},
      whatsappGroupsStatus: EQUITY_STATIC_BACKUP.whatsappGroupsStatus || {},
      schedulerState: EQUITY_STATIC_BACKUP.schedulerState || { isMasterActive: true },
      cachedAt: EQUITY_STATIC_BACKUP.cachedAt,
      isOldData: true,
      cacheSource: 'static_backup'
    };
  },

  /**
   * Retrieves the initial portfolio data synchronously on mount.
   */
  getInitialPortfolioData(userId: string): CachedPortfolioResult {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const key = `${STORAGE_KEY_PORTFOLIO_PREFIX}${userId || 'default_user'}`;
        const stored = localStorage.getItem(key);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && parsed.portfolioData) {
            return {
              portfolioData: parsed.portfolioData,
              portfolioInsights: parsed.portfolioInsights || null,
              cachedAt: parsed.cachedAt || EQUITY_STATIC_BACKUP.cachedAt,
              isOldData: true,
              cacheSource: 'browser_cache'
            };
          }
        }
      }
    } catch (e) {
      console.warn('[equityCache] Error reading portfolio cache:', e);
    }

    return {
      portfolioData: EQUITY_STATIC_BACKUP.portfolioData || null,
      portfolioInsights: EQUITY_STATIC_BACKUP.portfolioInsights || null,
      cachedAt: EQUITY_STATIC_BACKUP.cachedAt,
      isOldData: true,
      cacheSource: 'static_backup'
    };
  },

  /**
   * Persists fresh live dashboard data to browser storage.
   */
  saveDashboardData(data: {
    signals: any[];
    insights: any[];
    notifications?: any[];
    waFeed?: any[];
    sheetSnapshots?: any;
    whatsappGroupsStatus?: any;
    schedulerState?: any;
  }) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const timestamp = new Date().toISOString();
        const payload = {
          ...data,
          cachedAt: timestamp
        };
        localStorage.setItem(STORAGE_KEY_DASHBOARD, JSON.stringify(payload));
        localStorage.setItem(STORAGE_KEY_LAST_LIVE_SYNC, timestamp);
      }
    } catch (e) {
      console.warn('[equityCache] Error saving dashboard to localStorage:', e);
    }
  },

  /**
   * Persists fresh live portfolio data to browser storage.
   */
  savePortfolioData(userId: string, portfolioData: any, portfolioInsights: any) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const timestamp = new Date().toISOString();
        const key = `${STORAGE_KEY_PORTFOLIO_PREFIX}${userId || 'default_user'}`;
        const payload = {
          portfolioData,
          portfolioInsights,
          cachedAt: timestamp
        };
        localStorage.setItem(key, JSON.stringify(payload));
      }
    } catch (e) {
      console.warn('[equityCache] Error saving portfolio to localStorage:', e);
    }
  },

  /**
   * Returns the last recorded live sync timestamp (if any)
   */
  getLastLiveSyncTime(): string | null {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return localStorage.getItem(STORAGE_KEY_LAST_LIVE_SYNC);
      }
    } catch {
      // ignore
    }
    return null;
  }
};
