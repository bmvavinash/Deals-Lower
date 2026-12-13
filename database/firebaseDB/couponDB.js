'use strict';

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const constants = require('../../config/constants.js');
const config = require('../../config/config.js');
const { getModuleLogger } = require('../../logger/logger.js');

const logger = getModuleLogger('couponDB');
const LOCAL_COUPONS_JSON = path.join(__dirname, '../coupons.json');

function initFirebaseIfNeeded() {
  try {
    const defaultApp = admin.apps.find((app) => app.name === '[DEFAULT]');
    if (defaultApp) return defaultApp.database();
    if (admin.apps.length > 0) return admin.database();

    const dbname = constants.postingTypesConfig[constants.type].DB;
    const dbName = config.DATABASE_CONFIG[`${dbname}_NAME`];
    const filePath = config.DATABASE_CONFIG[`${dbname}_TOKEN_FILE`];

    let serviceAccount = null;
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } else {
      serviceAccount = require(`${constants.pathToFile}/${filePath}.json`);
    }

    if (serviceAccount) {
      const databaseURL = dbName === 'lowerdealhub'
        ? `https://${dbName}-default-rtdb.asia-southeast1.firebasedatabase.app`
        : `https://${dbName}-default-rtdb.firebaseio.com`;
      const app = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL
      });
      return app.database();
    }
  } catch (err) {
    logger.warn('Firebase initialization skipped in couponDB:', { error: err.message });
  }
  return null;
}

function sanitizeCouponKey(rawKey) {
  return String(rawKey || '')
    .trim()
    .replace(/[.#$\[\]/\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

function isCouponExpired(coupon) {
  if (!coupon || !coupon.endDate) return false;
  const endMs = Date.parse(coupon.endDate);
  if (Number.isNaN(endMs)) return false;
  // End date is inclusive of that calendar day (add 24h buffer)
  return Date.now() > endMs + 24 * 60 * 60 * 1000;
}

function readLocalSnapshot() {
  try {
    if (fs.existsSync(LOCAL_COUPONS_JSON)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_COUPONS_JSON, 'utf8'));
      if (parsed && Array.isArray(parsed.coupons)) {
        return parsed;
      }
    }
  } catch (err) {
    logger.warn('Failed to read local coupons.json snapshot:', { error: err.message });
  }
  return { meta: {}, coupons: [] };
}

function writeLocalSnapshot(coupons, meta) {
  try {
    const dir = path.dirname(LOCAL_COUPONS_JSON);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      LOCAL_COUPONS_JSON,
      JSON.stringify({ meta, coupons }, null, 2),
      'utf8'
    );
  } catch (err) {
    logger.warn('Failed to write local coupons.json snapshot:', { error: err.message });
  }
}

async function withTimeout(promise, ms = 12000, fallback = null) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class CouponDB {
  constructor() {
    this._cache = null;
    this._cacheTime = 0;
    this._cacheTtlMs = 60 * 1000;
  }

  getDb() {
    return initFirebaseIfNeeded();
  }

  invalidateCache() {
    this._cache = null;
    this._cacheTime = 0;
  }

  async getAllCouponsRaw() {
    if (this._cache && (Date.now() - this._cacheTime < this._cacheTtlMs)) {
      return this._cache;
    }

    const db = this.getDb();
    if (db) {
      try {
        const snap = await withTimeout(db.ref('coupons').once('value'), 10000, null);
        if (snap) {
          const val = snap.val() || {};
          const list = Object.values(val).filter(Boolean);
          this._cache = list;
          this._cacheTime = Date.now();
          return list;
        }
      } catch (err) {
        logger.warn('Failed to read coupons from Firebase RTDB, falling back to local snapshot:', { error: err.message });
      }
    }

    const local = readLocalSnapshot();
    this._cache = local.coupons || [];
    this._cacheTime = Date.now();
    return this._cache;
  }

  async getCoupons({
    activeOnly = true,
    store = '',
    platform = '',
    category = '',
    type = '',
    search = '',
    limit = 200,
    page = 1
  } = {}) {
    const all = await this.getAllCouponsRaw();
    const storeFilter = (store || platform || '').trim().toLowerCase();
    const catFilter = (category || '').trim().toLowerCase();
    const typeFilter = (type || '').trim().toLowerCase();
    const searchFilter = (search || '').trim().toLowerCase();

    const filtered = all.filter((c) => {
      if (!c) return false;
      if (activeOnly && (c.isActive === false || isCouponExpired(c))) return false;

      if (storeFilter && storeFilter !== 'all') {
        const cStore = (c.store || '').toLowerCase();
        const cPlat = (c.platformKey || '').toLowerCase();
        if (!cStore.includes(storeFilter) && cPlat !== storeFilter) return false;
      }

      if (catFilter && catFilter !== 'all') {
        const cCat = (c.category || '').toLowerCase();
        const cCats = Array.isArray(c.categories) ? c.categories.map((x) => String(x).toLowerCase()) : [];
        if (!cCat.includes(catFilter) && !cCats.some((x) => x.includes(catFilter))) return false;
      }

      if (typeFilter && typeFilter !== 'all') {
        if ((c.couponType || '').toLowerCase() !== typeFilter) return false;
      }

      if (searchFilter) {
        const hay = [
          c.title,
          c.description,
          c.store,
          c.couponCode,
          c.discountText,
          c.category
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(searchFilter)) return false;
      }

      return true;
    });

    // Sort: active coupon codes & major platforms first, then newest updatedAt
    const priorityPlatforms = new Set(['amazon', 'flipkart', 'myntra', 'ajio']);
    filtered.sort((a, b) => {
      const aCode = a.couponCode ? 1 : 0;
      const bCode = b.couponCode ? 1 : 0;
      if (aCode !== bCode) return bCode - aCode;

      const aPri = priorityPlatforms.has((a.platformKey || '').toLowerCase()) ? 1 : 0;
      const bPri = priorityPlatforms.has((b.platformKey || '').toLowerCase()) ? 1 : 0;
      if (aPri !== bPri) return bPri - aPri;

      const aTime = Date.parse(a.updatedAt || a.extractedAt || 0) || 0;
      const bTime = Date.parse(b.updatedAt || b.extractedAt || 0) || 0;
      return bTime - aTime;
    });

    const parsedLimit = Math.max(1, Math.min(1000, parseInt(limit, 10) || 200));
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const start = (parsedPage - 1) * parsedLimit;
    const sliced = filtered.slice(start, start + parsedLimit);

    return {
      total: filtered.length,
      page: parsedPage,
      limit: parsedLimit,
      coupons: sliced
    };
  }

  async getMeta() {
    const db = this.getDb();
    if (db) {
      try {
        const snap = await withTimeout(db.ref('couponsMeta').once('value'), 6000, null);
        if (snap && snap.val()) {
          return snap.val();
        }
      } catch (err) {
        logger.warn('Failed to fetch couponsMeta:', { error: err.message });
      }
    }
    return readLocalSnapshot().meta || {};
  }

  /**
   * Syncs extracted coupons into Firebase RTDB (/coupons & /couponsMeta) and local snapshot.
   * Only deactivates missing coupons belonging to sources listed in `succeededSources`.
   */
  async syncCoupons(extractedCoupons = [], { succeededSources = [], sourceCounts = {}, errors = {} } = {}) {
    const nowIso = new Date().toISOString();
    const db = this.getDb();

    let existingMap = {};
    if (db) {
      try {
        const snap = await withTimeout(db.ref('coupons').once('value'), 12000, null);
        if (snap && snap.val()) existingMap = snap.val();
      } catch (err) {
        logger.warn('Could not read existing coupons from Firebase:', { error: err.message });
      }
    } else {
      const snap = readLocalSnapshot();
      for (const c of snap.coupons || []) {
        if (c && c.id) existingMap[c.id] = c;
      }
    }

    const seenIds = new Set();
    const newlyAddedCoupons = [];
    const updates = {};
    const finalMap = { ...existingMap };

    for (const raw of extractedCoupons) {
      if (!raw || !raw.title) continue;
      const id = sanitizeCouponKey(raw.id || `${raw.source || 'coupon'}_${raw.store || 'store'}_${raw.couponCode || raw.productCode || raw.title}`);
      if (!id) continue;
      seenIds.add(id);

      const prev = existingMap[id];
      const expired = isCouponExpired(raw);
      const record = {
        ...raw,
        id,
        isActive: expired ? false : (prev && prev.manuallyDisabled ? false : raw.isActive !== false),
        isNew: !prev,
        createdAt: (prev && prev.createdAt) || raw.createdAt || nowIso,
        notifiedAt: (prev && prev.notifiedAt) || raw.notifiedAt || null,
        manuallyDisabled: (prev && prev.manuallyDisabled) || false,
        updatedAt: nowIso
      };

      if (!prev && record.isActive) {
        newlyAddedCoupons.push(record);
      }

      updates[id] = record;
      finalMap[id] = record;
    }

    // Mark expired coupons and deactivate coupons from succeeded sources that vanished
    const succeededSet = new Set(succeededSources);
    const staleThresholdMs = 3 * 24 * 60 * 60 * 1000;
    for (const [id, prev] of Object.entries(existingMap)) {
      if (!prev || seenIds.has(id)) continue;

      const expired = isCouponExpired(prev);
      const fromSucceededSource = prev.source && succeededSet.has(prev.source);
      const lastSeenMs = Date.parse(prev.updatedAt || prev.extractedAt || 0) || 0;
      const tooOld = lastSeenMs > 0 && (Date.now() - lastSeenMs > staleThresholdMs);

      if (expired || (fromSucceededSource && tooOld)) {
        const deactivated = {
          ...prev,
          isActive: false,
          expiredReason: expired ? 'end_date_passed' : 'not_seen_recently',
          updatedAt: nowIso
        };
        updates[id] = deactivated;
        finalMap[id] = deactivated;
      }
    }

    const allFinalList = Object.values(finalMap).filter(Boolean);
    const activeList = allFinalList.filter((c) => c.isActive !== false && !isCouponExpired(c));

    const bySource = {};
    const byStore = {};
    const byCategory = {};
    const safeSourceCounts = {};
    for (const [sk, sv] of Object.entries(sourceCounts || {})) {
      const safeK = sanitizeCouponKey(sk) || 'other';
      safeSourceCounts[safeK] = sv;
    }
    for (const c of activeList) {
      const srcKey = sanitizeCouponKey(c.source || 'other') || 'other';
      const storeKey = sanitizeCouponKey(c.store || 'Other') || 'Other';
      const catKey = sanitizeCouponKey(c.category || 'General') || 'General';
      bySource[srcKey] = (bySource[srcKey] || 0) + 1;
      byStore[storeKey] = (byStore[storeKey] || 0) + 1;
      byCategory[catKey] = (byCategory[catKey] || 0) + 1;
    }

    const meta = {
      totalStored: allFinalList.length,
      activeCount: activeList.length,
      codeCouponsCount: activeList.filter((c) => Boolean(c.couponCode)).length,
      clipCouponsCount: activeList.filter((c) => c.couponType === 'clip').length,
      newlyAddedCount: newlyAddedCoupons.length,
      sourceCounts: safeSourceCounts,
      succeededSources,
      errors,
      bySource,
      byStore,
      byCategory,
      lastUpdated: nowIso
    };

    if (db) {
      try {
        // Chunk updates so large payloads never hit RTDB single-write timeouts
        const keys = Object.keys(updates);
        const CHUNK_SIZE = 150;
        for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
          const chunk = {};
          for (const k of keys.slice(i, i + CHUNK_SIZE)) {
            chunk[k] = updates[k];
          }
          await withTimeout(db.ref('coupons').update(chunk), 15000, null);
        }
        await withTimeout(db.ref('couponsMeta').set(meta), 8000, null);
        logger.info(`Synced ${keys.length} coupon records to Firebase RTDB (active=${activeList.length}, new=${newlyAddedCoupons.length}).`);
      } catch (err) {
        logger.error('Failed to sync coupons to Firebase RTDB:', { error: err.message });
      }
    }

    writeLocalSnapshot(activeList, meta);
    this.invalidateCache();

    return {
      success: true,
      meta,
      newlyAddedCoupons,
      activeCoupons: activeList
    };
  }

  async updateCoupon(id, patch = {}) {
    const safeId = sanitizeCouponKey(id);
    if (!safeId) return { success: false, error: 'Invalid coupon id' };

    const db = this.getDb();
    const updatePayload = {
      ...patch,
      updatedAt: new Date().toISOString()
    };
    if (patch.isActive === false) {
      updatePayload.manuallyDisabled = true;
    } else if (patch.isActive === true) {
      updatePayload.manuallyDisabled = false;
    }

    if (db) {
      await withTimeout(db.ref(`coupons/${safeId}`).update(updatePayload), 8000, null);
    }

    // Update local snapshot if present
    const snap = readLocalSnapshot();
    const updatedList = (snap.coupons || []).map((c) => (c.id === safeId ? { ...c, ...updatePayload } : c));
    writeLocalSnapshot(updatedList, snap.meta || {});
    this.invalidateCache();
    return { success: true, id: safeId, patch: updatePayload };
  }

  async deleteCoupon(id) {
    const safeId = sanitizeCouponKey(id);
    if (!safeId) return { success: false, error: 'Invalid coupon id' };

    const db = this.getDb();
    if (db) {
      await withTimeout(db.ref(`coupons/${safeId}`).remove(), 8000, null);
    }

    const snap = readLocalSnapshot();
    const filtered = (snap.coupons || []).filter((c) => c.id !== safeId);
    writeLocalSnapshot(filtered, snap.meta || {});
    this.invalidateCache();
    return { success: true, id: safeId };
  }

  async markCouponsNotified(ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const db = this.getDb();
    if (!db) return;

    const nowIso = new Date().toISOString();
    const updates = {};
    for (const id of ids) {
      const safeId = sanitizeCouponKey(id);
      if (safeId) updates[`${safeId}/notifiedAt`] = nowIso;
    }
    if (Object.keys(updates).length > 0) {
      await withTimeout(db.ref('coupons').update(updates), 8000, null);
      this.invalidateCache();
    }
  }
}

const couponDB = new CouponDB();

module.exports = {
  CouponDB,
  couponDB,
  sanitizeCouponKey,
  isCouponExpired
};
