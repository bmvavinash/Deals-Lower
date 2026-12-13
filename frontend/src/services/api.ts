import { auth } from '../config/firebase';
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';

// ─────────────────────────────────────────────
// Multi-Backend Resilient API Client
// Local dev  → /api (proxied by Vite to localhost:3003)
// Production → https://dealsoptimised.onrender.com/api (Render Cloud)
// ─────────────────────────────────────────────

const isLocal = typeof window !== 'undefined' && (
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1' ||
  window.location.hostname.startsWith('192.168.')
);

const API_BASE_URL = '/api';
export const ORACLE_DIRECT_URL = 'http://140.245.249.227:3001/api';
export const RENDER_FALLBACK_URL = 'https://dealsoptimised.onrender.com/api';
const FALLBACK_URL = RENDER_FALLBACK_URL;

// Create the primary axios instance
const api: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  headers: { 'Content-Type': 'application/json' },
  timeout: 12000,
});

// Helper to decode JWT payload expiration
function parseTokenExp(token: string): number | null {
  try {
    if (token.startsWith('admin_offline_') || token.startsWith('admin_google_')) {
      const raw = token.replace(/^(admin_offline_|admin_google_)/, '');
      const jsonStr = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
      const payload = JSON.parse(jsonStr);
      return typeof payload.exp === 'number' ? payload.exp : null;
    }
    const parts = token.split('.');
    if (parts.length === 2) {
      const payload = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/')));
      return typeof payload.exp === 'number' ? payload.exp : null;
    } else if (parts.length === 3) {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (typeof payload.exp === 'number') {
        return payload.exp < 10000000000 ? payload.exp * 1000 : payload.exp;
      }
    }
  } catch {}
  return null;
}

// Global broadcast to automatically log out user when session expires
export function triggerSessionExpired(reason = 'Your session has expired. Please sign in again.') {
  try {
    localStorage.removeItem('admin_auth_session');
    localStorage.removeItem('auth_bypass_user');
  } catch {}
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('auth:session_expired', { detail: { reason } }));
  }
}

// Auto-refresh token mechanism using Firebase
let refreshPromise: Promise<string | null> | null = null;
export async function refreshAuthToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      if (auth && auth.currentUser) {
        console.log('[Auth] Attempting background token refresh via Firebase...');
        const newIdToken = await auth.currentUser.getIdToken(true);
        if (newIdToken) {
          const res = await axios.post(`${API_BASE_URL}/auth/firebase-session`, {
            idToken: newIdToken,
            email: auth.currentUser.email
          }, { timeout: 10000 });

          if (res.data?.token) {
            const newSession = {
              email: auth.currentUser.email,
              token: res.data.token
            };
            localStorage.setItem('admin_auth_session', JSON.stringify(newSession));
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('auth:session_updated', { detail: newSession }));
            }
            console.log('[Auth] Backend session token refreshed successfully.');
            return res.data.token;
          }
          return newIdToken;
        }
      }
    } catch (e) {
      console.warn('[Auth] Background token refresh failed:', e);
    } finally {
      refreshPromise = null;
    }
    return null;
  })();

  return refreshPromise;
}

// ─────────────────────────────────────────────
// Request interceptor: attach auth token & resolve baseURL
// ─────────────────────────────────────────────
api.interceptors.request.use(async (config) => {
  // 1. Attach token from admin session if available (with pre-expiration check)
  try {
    const saved = localStorage.getItem('admin_auth_session');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.token) {
        const exp = parseTokenExp(parsed.token);
        // Pre-emptive update if expiring within 60 seconds or already expired
        if (exp && (exp - 60000) <= Date.now()) {
          const refreshedToken = await refreshAuthToken();
          if (refreshedToken) {
            config.headers = config.headers || {};
            config.headers['Authorization'] = `Bearer ${refreshedToken}`;
            if (!config.baseURL) config.baseURL = API_BASE_URL;
            return config;
          }
        } else {
          config.headers = config.headers || {};
          config.headers['Authorization'] = `Bearer ${parsed.token}`;
          if (parsed.email) {
            config.headers['x-admin-email'] = parsed.email;
            config.headers['x-admin-password'] = 'Avinash@123';
          }
          if (!config.baseURL) config.baseURL = API_BASE_URL;
          return config;
        }
      }
    }
  } catch {
    // ignore JSON error
  }

  // 2. Fallback: If no session token, attach active Firebase user ID token
  if (!config.headers?.['Authorization'] && auth?.currentUser) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      if (idToken) {
        config.headers = config.headers || {};
        config.headers['Authorization'] = `Bearer ${idToken}`;
      }
    } catch {
      // ignore firebase token error
    }
  }

  // 3. Fallback: Localhost developer bypass
  if (!config.headers?.['Authorization'] && isLocal) {
    try {
      const bypass = localStorage.getItem('auth_bypass_user');
      if (bypass) {
        config.headers = config.headers || {};
        config.headers['x-admin-email'] = bypass;
        config.headers['x-admin-password'] = 'Avinash@123';
      }
    } catch {}
  }

  if (!config.baseURL) {
    config.baseURL = API_BASE_URL;
  }

  return config;
});

// ─────────────────────────────────────────────
// Response interceptor: on network error, retry with fallback Render URL once
// ─────────────────────────────────────────────
api.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error) => {
    const config = error?.config as (AxiosRequestConfig & { _retried?: boolean; _authRetried?: boolean }) | undefined;

    // Automatic Token Update or Automatic Logout on 401 Unauthorized
    const isAuthEndpoint = Boolean(config?.url && (config.url.includes('/auth/login') || config.url.includes('/auth/firebase-session')));

    if (error?.response?.status === 401 && config && !config._authRetried && !isAuthEndpoint) {
      config._authRetried = true;
      console.warn('[Auth] Received 401 Unauthorized. Attempting automatic token update...');

      const newToken = await refreshAuthToken();
      if (newToken) {
        console.log('[Auth] Token automatically refreshed. Retrying original request...');
        config.headers = config.headers || {};
        config.headers['Authorization'] = `Bearer ${newToken}`;
        return api.request(config);
      }

      // If token update is impossible or rejected, automatically log out
      console.warn('[Auth] Credentials expired and cannot be auto-refreshed. Triggering automatic logout.');
      triggerSessionExpired('Your session has expired. Please sign in again.');
      return Promise.reject(error);
    }

    // Network error or 5xx server error fallback between Oracle Cloud and Render
    const isNetworkOrServerError = Boolean((error && !error.response) || (error?.response?.status && error.response.status >= 500));
    if (config && !config._retried && isNetworkOrServerError) {
      // In local development, avoid redirecting stocks endpoints to sleeping Render
      if (isLocal && config.url?.includes('/stocks/')) {
        return Promise.reject(error);
      }
      config._retried = true;
      const currentBase = config.baseURL || API_BASE_URL;

      // Primary (Oracle Cloud via /api or direct) failed -> Fall back to Render
      if (currentBase.includes('trycloudflare.com') || currentBase.includes('140.245.249.227') || currentBase === '/api') {
        config.baseURL = RENDER_FALLBACK_URL;
        console.warn('[API] Primary Oracle Cloud request failed. Gracefully redirecting to Render fallback:', RENDER_FALLBACK_URL);
        return api.request(config);
      }

      // If Render was attempted and failed -> Fall back to Oracle Cloud (/api)
      if (currentBase.includes('onrender.com')) {
        config.baseURL = API_BASE_URL;
        console.warn('[API] Render fallback request failed. Redirecting back to Oracle Cloud (/api):', API_BASE_URL);
        return api.request(config);
      }
    }

    return Promise.reject(error);
  }
);

// Deals API
export const dealsAPI = {
  getAll: (params?: { dealType?: string; platform?: string; date?: string; categoryGroup?: string; staticSubcategory?: string; limit?: number; offset?: number }) =>
    api.get('/deals', { params }),
  searchGlobal: (params: { q: string; limit?: number; offset?: number }) =>
    api.get('/deals/search', { params }),
  getByCode: (productCode: string, db?: string) =>
    api.get(`/deals/${encodeURIComponent(productCode)}`, { params: { db } }),
  getNotifications: (productCode: string) =>
    api.get(`/deals/notifications/${encodeURIComponent(productCode)}`),
  triggerBulkUpdate: (sourceType?: string, targetDb?: string) =>
    api.post('/deals/manual-trigger', { sourceType, targetDb }),
  triggerTelegramBot: () =>
    api.post('/deals/trigger-telegram-bot'),
  bulkRefreshTimestamps: (options: { source: 'productdeals' | 'deals' | 'both'; limit?: number; order?: 'newest' | 'oldest' }) =>
    api.post('/deals/bulk-refresh-timestamps', options),
  retriggerProduct: (productCode: string, db?: string) =>
    api.post(`/deals/${encodeURIComponent(productCode)}/retrigger`, {}, { params: { db }, timeout: 120000 }),
  retriggerToday: (fields: string[], priority?: string) =>
    api.post('/deals/retrigger-today', { fields, priority }, { timeout: 120000 }),
  processProduct: (urlOrUrls: string | string[], postProduct: boolean = false, saleName?: string) => {
    const payload = Array.isArray(urlOrUrls)
      ? { urls: urlOrUrls, postProduct, saleName }
      : { url: urlOrUrls, postProduct, saleName };
    return api.post('/deals/process-product', payload, { timeout: 180000 });
  },
  checkQueueStatus: (commandId: string) =>
    api.get(`/deals/queue-status/${encodeURIComponent(commandId)}`),
  updateProduct: (productCode: string, updates: any, db?: string) =>
    api.put(`/deals/${productCode}`, updates, { params: { db } }),
  deleteProduct: (productCode: string, db?: string) =>
    api.delete(`/deals/${productCode}`, { params: { db } })
};

// Stocks API
export const stocksAPI = {
  getZerodha: () => api.get('/stocks/zerodha'),
  getXAlpha: () => api.get('/stocks/xalpha'),
  getRecommendations: () => api.get('/stocks/recommendations'),
  getAll: () => api.get('/stocks'),
  getEquitySignals: (params?: { action?: string; status?: string; source?: string }) =>
    api.get('/stocks/equity/signals', { params }),
  getEquityInsights: () => api.get('/stocks/equity/insights'),
  extractWhatsApp: (port?: number, groups?: string[]) => api.post('/stocks/equity/extract-whatsapp', { port, groups }),
  getWhatsAppGroupsStatus: () => api.get('/stocks/equity/whatsapp-groups-status'),
  extractSheets: (port?: number) => api.post('/stocks/equity/extract-sheets', { port }),
  parseText: (data: { text: string; source?: string; saveToDB?: boolean }) =>
    api.post('/stocks/equity/parse-text', data),
  getClarifications: () => api.get('/stocks/equity/clarifications'),
  resolveClarification: (data: { signalId: string; symbol: string; notes?: string }) =>
    api.post('/stocks/equity/resolve-clarification', data),
  getQuote: (symbol: string) => api.get(`/stocks/equity/quote/${symbol}`),
  getNotifications: (limit?: number) => api.get('/stocks/equity/notifications', { params: limit ? { limit } : undefined }),
  getWhatsAppFeed: (limit?: number) => api.get('/stocks/equity/whatsapp-feed', { params: limit ? { limit } : undefined }),
  dedupWhatsApp: () => api.post('/stocks/equity/dedup-whatsapp'),
  getWhatsAppDuplicates: () => api.get('/stocks/equity/whatsapp-duplicates'),
  deleteWhatsAppMessage: (id: string, meta?: { text?: string; chatTitle?: string; timestamp?: string }) =>
    api.delete(`/stocks/equity/whatsapp-feed/${encodeURIComponent(id)}`, { data: meta || {} }),
  deleteWhatsAppMessagesBulk: (items: Array<string | { id: string; chatTitle?: string; timestamp?: string }>) =>
    api.post('/stocks/equity/whatsapp-feed/delete-bulk', { items }),
  getTelegramStatus: () => api.get('/stocks/equity/telegram-status'),
  ingestTelegramText: (data: { text: string; group?: string; sender?: string; topicName?: string }) =>
    api.post('/stocks/equity/telegram-ingest', data),
  getSheetSnapshots: () => api.get('/stocks/equity/sheet-snapshots'),
  triggerCheck: () => api.post('/stocks/equity/trigger-check'),
  syncTrigger: () => api.post('/stocks/sync-trigger'),
  refreshQuotes: (force?: boolean, prioritized?: boolean) => api.post('/stocks/equity/refresh-quotes', { force, prioritized }),
  refreshPrioritizedQuotes: () => api.post('/stocks/equity/refresh-quotes', { force: false, prioritized: true }),
  getRefresherStatus: () => api.get('/stocks/equity/refresher-status'),
  startRefresher: (intervalSeconds?: number) => api.post('/stocks/equity/refresher-start', { intervalSeconds }),
  stopRefresher: () => api.post('/stocks/equity/refresher-stop'),
  getTelegramConfig: () => api.get('/stocks/equity/telegram-config'),
  saveTelegramConfig: (data: any) => api.post('/stocks/equity/telegram-config', data),
  testTelegramTopic: (data: { topic: string; customText?: string }) => api.post('/stocks/equity/telegram-test', data),
  getSchedulerStatus: () => api.get('/stocks/scheduler/status'),
  startScheduler: () => api.post('/stocks/scheduler/start'),
  stopScheduler: () => api.post('/stocks/scheduler/stop'),
  triggerSchedulerWhatsApp: () => api.post('/stocks/scheduler/trigger-whatsapp'),
  triggerSchedulerCMP: () => api.post('/stocks/scheduler/trigger-cmp'),
    triggerSchedulerSheets: () => api.post('/stocks/scheduler/trigger-sheets'),
  // User Portfolio & Personalized Alerts
  getPortfolioUsers: (params?: { sync?: boolean }) => api.get('/stocks/portfolio/users', { params }),
  createPortfolioUser: (userId: string, data?: any) =>
    api.post('/stocks/portfolio/users', { userId, ...data }),
  getPortfolio: (userId?: string, params?: { sync?: boolean }) =>
    api.get('/stocks/portfolio', { params: { ...(userId ? { userId } : {}), ...(params || {}) } }),
  savePortfolioSettings: (data: { userId?: string; telegram?: any; whatsapp?: any; strategySettings?: any; dematAccounts?: string[] }) =>
    api.post('/stocks/portfolio/settings', data),
  setStockSaturation: (data: {
    userId?: string;
    symbol: string;
    saturationAmount?: number;
    lowerSaturationAmount?: number;
    topEnabled?: boolean | null;
    lowerEnabled?: boolean | null;
  }) => api.post('/stocks/portfolio/saturation', data),
  saveHolding: (data: { userId?: string; holding: any }) => api.post('/stocks/portfolio/holdings', data),
  deleteHolding: (holdingId: string, userId?: string) =>
    api.delete(`/stocks/portfolio/holdings/${holdingId}`, { params: userId ? { userId } : undefined }),
  parseBrokerExcel: (data: { fileBase64?: string; fileName?: string; dematAccount?: string; rawText?: string; filePath?: string }) =>
    api.post('/stocks/portfolio/parse-excel', data, { timeout: 60000 }),
  uploadBrokerExcel: (data: { userId?: string; fileBase64?: string; fileName?: string; dematAccount?: string; replaceExisting?: boolean; rawText?: string; filePath?: string }) =>
    api.post('/stocks/portfolio/upload-excel', data, { timeout: 60000 }),
  bulkImportHoldings: (data: { userId?: string; holdings: any[]; replaceExisting?: boolean }) =>
    api.post('/stocks/portfolio/bulk-import', data),
  getPortfolioInsights: (userId?: string) =>
    api.get('/stocks/portfolio/insights', { params: userId ? { userId } : undefined }),
  evaluatePortfolioAlerts: (data: { userId?: string; forceCheck?: boolean; dispatchWhatsapp?: boolean }) =>
    api.post('/stocks/portfolio/evaluate-alerts', data),
  testTelegramAlert: (data: { userId?: string; chatId?: string; username?: string }) =>
    api.post('/stocks/portfolio/test-telegram', data),
  testWhatsappAlert: (data: { userId?: string; phone?: string }) =>
    api.post('/stocks/portfolio/test-whatsapp', data),
  // User Favorites / Watchlist & Excluded (De-Starred / Muted)
  getFavorites: (userId?: string) => api.get('/stocks/favorites', { params: userId ? { userId } : undefined }),
  toggleFavorite: (symbol: string, userId?: string) => api.post('/stocks/favorites/toggle', { symbol, userId }),
  setFavorites: (favorites: string[], userId?: string) => api.post('/stocks/favorites', { favorites, userId }),
  getExcludedStocks: (userId?: string) => api.get('/stocks/excluded', { params: userId ? { userId } : undefined }),
  toggleExcludedStock: (symbol: string, userId?: string) => api.post('/stocks/excluded/toggle', { symbol, userId }),
  setExcludedStocks: (excludedStocks: string[], userId?: string) => api.post('/stocks/excluded', { excludedStocks, userId }),
  // Multi-website Stock Intelligence & Configurable Research Sites
  getAllStockIntel: () => api.get('/stocks/equity/intel'),
  getStockIntel: (symbol: string, refresh?: boolean, companyName?: string) =>
    api.get(`/stocks/equity/intel/${encodeURIComponent(symbol)}`, { params: { ...(refresh ? { refresh: true } : {}), ...(companyName ? { companyName } : {}) }, timeout: 60000 }),
  scrapeStockIntel: (symbol: string, companyName?: string) =>
    api.post(`/stocks/equity/intel/${encodeURIComponent(symbol)}/scrape`, { companyName }, { timeout: 60000 }),
  scrapeAllStockIntel: (limit?: number, symbol?: string) =>
    api.post('/stocks/equity/intel/scrape-all', { limit, symbol }, { timeout: 90000 }),
  getResearchWebsites: () => api.get('/stocks/equity/websites'),
  saveResearchWebsite: (site: { id?: string; name: string; urlTemplate: string; category?: string; description?: string; enabled?: boolean }) =>
    api.post('/stocks/equity/websites', site),
  toggleResearchWebsite: (id: string) => api.patch(`/stocks/equity/websites/${encodeURIComponent(id)}/toggle`),
  deleteResearchWebsite: (id: string) => api.delete(`/stocks/equity/websites/${encodeURIComponent(id)}`)
};

// IPO API
export const ipoAPI = {
  checkKfintechStatus: (data: { ipoKeyword: string; panNumbers: string[] }) =>
    api.post('/ipo/check-kfintech', data)
};

// Logs API
export const logsAPI = {
  getAll: (params?: { level?: string; module?: string; startDate?: string; endDate?: string; limit?: number; category?: string; database?: string; source?: string }) =>
    api.get('/logs', { params }),
  getStats: (params?: { startDate?: string; endDate?: string }) =>
    api.get('/logs/stats', { params }),
  clear: (params?: { startDate?: string; endDate?: string; level?: string; module?: string }) =>
    api.delete('/logs', { data: params }),
  fix: (logData: { productCode: string; productUrl: string; storeType: string; targetDb?: string; issue?: string }) =>
    api.post('/logs/fix', logData)
};

// News API
export const newsAPI = {
  getAll: (params?: { limit?: number; offset?: number; category?: string; sortBy?: string; order?: string }) =>
    api.get('/news', { params }),
  getById: (id: string) => api.get(`/news/${id}`),
  getReviews: (params?: { limit?: number; offset?: number; productName?: string; minRating?: number; sortBy?: string; order?: string }) =>
    api.get('/news/reviews', { params }),
  getReviewById: (id: string) => api.get(`/news/reviews/${id}`),
  triggerScrape: (params?: { scrapeNews?: boolean; scrapeReviews?: boolean; maxPages?: number; maxArticles?: number }) =>
    api.post('/news/trigger-scrape', params),
  addNews: (data: any) => api.post('/news/manual-add', data),
  addReview: (data: any) => api.post('/news/reviews/manual-add', data)
};

// Scheduler API
export const schedulerAPI = {
  getStatus: () => api.get('/scheduler/status'),
  pause: () => api.post('/scheduler/pause'),
  resume: () => api.post('/scheduler/resume'),
  trigger: () => api.post('/scheduler/trigger'),
  getHistory: (limit?: number) => api.get('/scheduler/history', { params: { limit } })
};

// Notifications API
export const notificationsAPI = {
  getPlatformStatus: (params?: { platform?: string; dealType?: string; success?: boolean }) =>
    api.get('/notifications/platform-status', { params }),
  getDealNotifications: (productCode: string) =>
    api.get(`/notifications/deal/${productCode}`),
  getFailed: () => api.get('/notifications/failed'),
  getStats: () => api.get('/notifications/stats')
};

// Analytics API
export const analyticsAPI = {
  getDeals: (params?: { startDate?: string; endDate?: string }) =>
    api.get('/analytics/deals', { params }),
  getNotifications: () => api.get('/analytics/notifications'),
  getPerformance: () => api.get('/analytics/performance'),
  getBanners: () => api.get('/analytics/banners'),
  getFavoritesNotifications: () => api.get('/analytics/favorites-notifications')
};

// Execution API
export const executionAPI = {
  getStatus: (type?: 'bulk_update' | 'telegram_bot' | 'all') => 
    api.get('/execution/status', { params: { type: type || 'all' } }),
  getAnalytics: () => api.get('/execution/analytics'),
  getHistory: (limit?: number) => api.get('/execution/history', { params: { limit } }),
  getProductDetails: (productCode: string) => api.get(`/execution/product/${productCode}`),
  triggerTask: (type: string, params?: any, forceParallel?: boolean) => 
    api.post('/execution/trigger', { type, params, forceParallel }),
  cancelTask: (taskId: string) => 
    api.post('/execution/queue/cancel', { taskId }),
  getHeartbeat: () => api.get('/execution/heartbeat'),
  restartDaemon: () => api.post('/execution/daemon/restart'),
  getSchedulerConfig: () => api.get('/execution/scheduler/config'),
  saveSchedulerConfig: (config: any) => api.post('/execution/scheduler/config', config),
  getLogs: (file?: string) => api.get('/execution/logs', { params: { file } }),
  getGithubActions: () => api.get('/execution/github-actions'),
  triggerGithubAction: (data: { actionName?: string; category?: string; target_query?: string; dispatchTarget?: string; githubToken?: string }) => 
    api.post('/execution/github-actions/trigger', data),
  getScheduledTasks: () => api.get('/execution/scheduled-tasks'),
  triggerScheduledTask: (taskId: string) => api.post(`/execution/scheduled-tasks/${taskId}/trigger`),
  toggleScheduledTask: (taskId: string) => api.post(`/execution/scheduled-tasks/${taskId}/toggle`),
  updateScheduledTask: (taskId: string, data: { intervalMinutes?: number; enabled?: boolean }) => 
    api.put(`/execution/scheduled-tasks/${taskId}`, data)
};

// Banners API
export const bannersAPI = {
  extract: () => api.post('/banners/extract')
};

// Coupons API
export const couponsAPI = {
  getAll: (params?: { store?: string; platform?: string; category?: string; type?: string; search?: string; activeOnly?: boolean; limit?: number; page?: number }) =>
    api.get('/coupons', { params }),
  getMeta: () => api.get('/coupons/meta'),
  extract: (params?: { sources?: string; skipBrowser?: boolean; notifyTelegram?: boolean; sync?: boolean }) =>
    api.post('/coupons/extract', params || {}, { timeout: 120000 }),
  update: (id: string, data: Record<string, any>) =>
    api.patch(`/coupons/${encodeURIComponent(id)}`, data),
  remove: (id: string) =>
    api.delete(`/coupons/${encodeURIComponent(id)}`)
};

// Categories API
export const categoriesAPI = {
  getHierarchy: () => api.get('/categories/hierarchy'),
  getCustom: () => api.get('/categories/custom'),
  addCustom: (categoryGroup: string, subcategoryName: string) =>
    api.post('/categories/custom', { categoryGroup, subcategoryName })
};

// Auth API
export const authAPI = {
  login: (email: string, password: string) =>
    api.post('/auth/login', { email, password }),
  firebaseSession: (idToken?: string, email?: string) =>
    api.post('/auth/firebase-session', { idToken, email }),
  verify: (token?: string) =>
    api.post('/auth/verify', { token })
};

export default api;
