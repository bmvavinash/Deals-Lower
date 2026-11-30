'use strict';

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');
const cacheService = require('./cacheService');
const { dispatchDealNotifications } = require('./dealNotificationDispatcher');
const { notifySlotAmbiguityAlert } = require('./slotAmbiguityAlertService');
const {
  VALID_SLOTS,
  SLOT_CONFIG,
  getISTDateString,
  getISTHour,
  normalizeSlotName,
  getSlotDisplayMeta,
  getCurrentOrClosestSlot,
  isSlotDealValidForToday,
  matchesTargetDateIST,
  extractDealKeyFromProduct
} = require('../utils/dealSlotUtils');

const logger = getModuleLogger('slot-deals-notification-service');

/**
 * Validates that a deal has a valid, non-placeholder image
 */
function hasValidDealImage(deal) {
  if (!deal) return false;
  let photo = deal.photo || deal.image || deal.img || '';
  if (Array.isArray(photo) && photo.length > 0) photo = photo[0] || '';
  if (!photo && Array.isArray(deal.images) && deal.images.length > 0) photo = deal.images[0] || '';
  if (typeof photo !== 'string') return false;
  photo = photo.trim();
  return /^(https?:)?\/\//i.test(photo) &&
         !photo.includes('no-image') &&
         !photo.includes('placeholder') &&
         !photo.startsWith('data:image');
}

/**
 * Validates that a deal is eligible to be displayed
 */
function isValidDealForDisplay(deal) {
  if (!deal) return false;
  const title = (deal.title || deal.shortText || deal.productText || '').trim();
  if (!title || title.length < 3) return false;
  if (/^(access denied|oops!|something went wrong|robot check|page not found|blocked|challenge|403 forbidden|404 not found|amazon\.in)/i.test(title)) return false;
  if (!hasValidDealImage(deal)) return false;
  if (!deal.price && !deal.outOfStock && !deal.isOutOfStock) return false;
  return true;
}

/**
 * Helper to get the primary Realtime Database
 */
function getPrimaryDb() {
  try {
    const defaultApp = admin.apps.find(a => a.name === '[DEFAULT]');
    if (defaultApp) return defaultApp.database();

    try {
      require('../database/firebaseDB/bannerDB');
      const app = admin.apps.find(a => a.name === '[DEFAULT]');
      if (app) return app.database();
    } catch (e) {}

    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (serviceAccountJson) {
      const serviceAccount = JSON.parse(serviceAccountJson);
      const app = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
      });
      return app.database();
    }
  } catch (err) {
    logger.warn('Failed to obtain primary Firebase DB:', err.message);
  }
  return null;
}

/**
 * Safe query with timeout
 */
async function safeQuery(queryRef, timeoutMs = 6000) {
  try {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Firebase query timeout')), timeoutMs);
    });
    const result = await Promise.race([queryRef.once('value'), timeoutPromise]);
    clearTimeout(timer);
    return result;
  } catch (e) {
    logger.debug('Firebase query timeout or error (continuing):', { error: e.message });
    return null;
  }
}

const SLOT_CACHE_DIR = path.resolve(__dirname, '../database/slot_deals_cache');

function getDiskSlotCache(slotKey) {
  try {
    if (!fs.existsSync(SLOT_CACHE_DIR)) {
      fs.mkdirSync(SLOT_CACHE_DIR, { recursive: true });
    }
    const filePath = path.join(SLOT_CACHE_DIR, `${slotKey}.json`);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(data?.deals) && data.deals.length > 0) {
        return data.deals;
      }
    }
  } catch (e) {
    logger.debug('Disk slot cache read failed:', e.message);
  }
  return null;
}

function saveDiskSlotCache(slotKey, deals, slotMeta = {}) {
  try {
    if (!fs.existsSync(SLOT_CACHE_DIR)) {
      fs.mkdirSync(SLOT_CACHE_DIR, { recursive: true });
    }
    const filePath = path.join(SLOT_CACHE_DIR, `${slotKey}.json`);
    fs.writeFileSync(filePath, JSON.stringify({
      slotKey,
      slot: slotMeta.slot || '',
      label: slotMeta.label || '',
      updatedAt: new Date().toISOString(),
      deals: deals.slice(0, 60)
    }, null, 2), 'utf8');
  } catch (e) {
    logger.debug('Disk slot cache write failed:', e.message);
  }
}

/**
 * Auto-curates top high-discount deals extracted today and tags them with the active slot
 * (e.g. 3 PM Handpicked Picks, 5 PM Deals, 12 PM Loot, 8 PM Deals, or other clock slots).
 */
async function autoTagTodayDealsForSlot(normSlot, targetDate = getISTDateString(), count = 20) {
  try {
    logger.info(`⚡ [AUTO-TAG] Checking today's deals to curate for ${normSlot} on ${targetDate}...`);
    // Query both productdealsRef (primary website catalog with 151k+ products) and dealsRef (Telegram)
    let rawDeals = [];

    // 1. Primary website catalog: productdealsRef
    if (productDealsDB.productdealsRef) {
      const pSnap = await safeQuery(productDealsDB.productdealsRef.limitToLast(120), 6000);
      if (pSnap && pSnap.exists()) {
        rawDeals.push(...Object.values(pSnap.val() || {}));
      }
    }

    // 2. Secondary static website catalog: productdeals_static
    if (rawDeals.length < 30 && productDealsDB.productdealsStaticRef) {
      const pStaticSnap = await safeQuery(productDealsDB.productdealsStaticRef.limitToLast(60), 4000);
      if (pStaticSnap && pStaticSnap.exists()) {
        rawDeals.push(...Object.values(pStaticSnap.val() || {}));
      }
    }

    // 3. Telegram dealsRef
    if (productDealsDB.dealsRef) {
      const snap = await safeQuery(productDealsDB.dealsRef.limitToLast(80), 5000);
      if (snap && snap.exists()) {
        rawDeals.push(...Object.values(snap.val() || {}));
      }
    }

    // 4. Telegram staticRef
    if (rawDeals.length < 20 && productDealsDB.staticRef) {
      const staticSnap = await safeQuery(productDealsDB.staticRef.limitToLast(40), 4000);
      if (staticSnap && staticSnap.exists()) {
        rawDeals.push(...Object.values(staticSnap.val() || {}));
      }
    }

    let todayMatching = rawDeals.filter(p => matchesTargetDateIST(p, targetDate));
    // If fewer than 8 deals matched today's strict date, enrich with recent valid deals
    let pool = todayMatching.length >= 8 ? todayMatching : rawDeals;
    let validDeals = pool.filter(isValidDealForDisplay);

    if (validDeals.length === 0) {
      validDeals = rawDeals.filter(isValidDealForDisplay);
    }

    validDeals.sort((a, b) => {
      const discA = parseFloat(String(a.discount || a.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
      const discB = parseFloat(String(b.discount || b.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
      if (discB !== discA) return discB - discA;
      const timeA = a.datetime ? new Date(a.datetime).getTime() : 0;
      const timeB = b.datetime ? new Date(b.datetime).getTime() : 0;
      return timeB - timeA;
    });

    const topPicks = validDeals.slice(0, count);
    if (topPicks.length === 0) return [];

    const slotMeta = getSlotDisplayMeta(normSlot);
    const slotKey = `${targetDate}_${normSlot}`;
    const updates = {};
    const dbRoot = productDealsDB.dealsRef ? productDealsDB.dealsRef.root : null;

    topPicks.forEach(p => {
      p.dealSlot = normSlot;
      p.dealDate = targetDate;
      p.dealSlotKey = slotKey;
      p.isSlotDeal = true;
      p.dealLabel = slotMeta.defaultBadge || `${normSlot.toUpperCase()} Picks`;
      p.dealName = slotMeta.label || `${normSlot.toUpperCase()} Flash Deals`;

      const key = p.productCode || p.id || p.asin;
      if (key && dbRoot) {
        const safeKey = String(key).replace(/[.#$/\[\]]/g, '_');
        updates[`deals/${safeKey}/dealSlot`] = normSlot;
        updates[`deals/${safeKey}/dealDate`] = targetDate;
        updates[`deals/${safeKey}/dealSlotKey`] = slotKey;
        updates[`deals/${safeKey}/isSlotDeal`] = true;
        updates[`deals/${safeKey}/dealLabel`] = p.dealLabel;
        updates[`deals/${safeKey}/dealName`] = p.dealName;
      }
    });

    if (dbRoot && Object.keys(updates).length > 0) {
      dbRoot.update(updates).catch(err => {
        logger.warn('Failed to update slot attributes in Firebase deals node:', err.message);
      });
      dbRoot.child(`slot_deals_cache/${slotKey}`).set({
        slot: normSlot,
        label: slotMeta.label,
        date: targetDate,
        updatedAt: new Date().toISOString(),
        deals: topPicks
      }).catch(err => logger.warn('Failed to save slot_deals_cache to Firebase:', err.message));
    }

    saveDiskSlotCache(slotKey, topPicks, slotMeta);
    logger.info(`✅ [AUTO-TAG] Curated and tagged ${topPicks.length} top deals for ${normSlot} on ${targetDate}`);

    return topPicks;
  } catch (err) {
    logger.warn('Error in autoTagTodayDealsForSlot:', err.message);
    return [];
  }
}

/**
 * Fetches products for a specific slot or named deal on a specific date (strictly today's date in IST).
 * Past days' deals are filtered out.
 *
 * @param {string} slotName - e.g. '12pm', '3pm', '5pm', or named deal like 'lightning-deals'
 * @param {string} [targetDate] - YYYY-MM-DD (defaults to today's date in IST)
 * @param {Object} [options] - { allowAutoCurate: boolean }
 * @returns {Promise<Array>} Array of valid deal objects
 */
async function fetchSlotDeals(slotName, targetDate = getISTDateString(), options = {}) {
  const normSlot = normalizeSlotName(slotName, { allowOther: true });
  if (!normSlot) {
    logger.warn(`Invalid slot or deal name requested: ${slotName}`);
    return [];
  }

  const allowAutoCurate = options.allowAutoCurate !== false;
  const cacheKey = `slot_deals_${targetDate}_${normSlot}`;
  const slotKey = `${targetDate}_${normSlot}`;
  const slotMeta = getSlotDisplayMeta(normSlot);
  const isClockSlot = VALID_SLOTS.includes(normSlot) || /^\d{1,2}(am|pm)$/i.test(normSlot);

  // 1. Memory Cache (<1ms) - 12 hour TTL for daily slot deals
  const cached = cacheService.get(cacheKey);
  if (cached && Array.isArray(cached) && cached.length > 0) {
    logger.debug(`Returning ${cached.length} memory-cached slot deals for ${normSlot}`);
    return cached;
  }

  // 2. Local Disk Cache (<2ms)
  const diskCached = getDiskSlotCache(slotKey);
  if (diskCached && diskCached.length > 0) {
    logger.info(`⚡ Returning ${diskCached.length} disk-cached slot deals for ${normSlot}`);
    cacheService.set(cacheKey, diskCached, 12 * 60 * 60 * 1000);
    return diskCached;
  }

  logger.info(`🔍 Fetching slot deals for slotKey="${slotKey}" (date="${targetDate}")...`);

  const dealsMap = new Map();
  const primaryDb = getPrimaryDb();

  const addValidProduct = (p) => {
    if (!p || !isValidDealForDisplay(p)) return;
    if (!isSlotDealValidForToday(p, normSlot, targetDate)) return;

    const code = p.productCode || p.id || p.asin || p.title;
    if (code && !dealsMap.has(code)) {
      dealsMap.set(code, p);
    }
  };

  try {
    // 3. Fast path: Check pre-cached slot deals snapshot in Firebase RTDB (<1s)
    if (primaryDb) {
      const slotCacheSnap = await safeQuery(primaryDb.ref(`slot_deals_cache/${slotKey}`), 4000);
      if (slotCacheSnap && slotCacheSnap.exists()) {
        const cachedData = slotCacheSnap.val();
        const items = Array.isArray(cachedData?.deals) ? cachedData.deals : (Array.isArray(cachedData) ? cachedData : Object.values(cachedData || {}));
        items.forEach(addValidProduct);
      }
    }

    // 4. Query indexed dealSlotKey & dealDate in parallel across productdealsRef and dealsRef
    if (dealsMap.size === 0) {
      const queries = [];
      if (productDealsDB.productdealsRef) {
        queries.push(
          safeQuery(productDealsDB.productdealsRef.orderByChild('dealSlotKey').equalTo(slotKey).limitToLast(100), 5000),
          safeQuery(productDealsDB.productdealsRef.orderByChild('dealDate').equalTo(targetDate).limitToLast(200), 5000)
        );
      }
      if (productDealsDB.dealsRef) {
        queries.push(
          safeQuery(productDealsDB.dealsRef.orderByChild('dealSlotKey').equalTo(slotKey).limitToLast(100), 5000),
          safeQuery(productDealsDB.dealsRef.orderByChild('dealDate').equalTo(targetDate).limitToLast(200), 5000)
        );
      }
      const snaps = await Promise.all(queries);
      for (const snap of snaps) {
        if (snap && snap.exists()) {
          Object.values(snap.val() || {}).forEach(addValidProduct);
        }
      }
    }

    // 5. Fallback: Query recent items by named dealName
    if (dealsMap.size === 0 && !isClockSlot && slotMeta?.label) {
      if (productDealsDB.productdealsRef) {
        const pNameSnap = await safeQuery(productDealsDB.productdealsRef.orderByChild('dealName').equalTo(slotMeta.label).limitToLast(100), 5000);
        if (pNameSnap && pNameSnap.exists()) {
          Object.values(pNameSnap.val() || {}).forEach(addValidProduct);
        }
      }
      if (dealsMap.size === 0 && productDealsDB.dealsRef) {
        const nameSnap = await safeQuery(productDealsDB.dealsRef.orderByChild('dealName').equalTo(slotMeta.label).limitToLast(100), 5000);
        if (nameSnap && nameSnap.exists()) {
          Object.values(nameSnap.val() || {}).forEach(addValidProduct);
        }
      }
    }

    // 6. Auto-curate and tag top deals for clock slots
    if (dealsMap.size === 0 && allowAutoCurate && isClockSlot) {
      const curated = await autoTagTodayDealsForSlot(normSlot, targetDate, 20);
      curated.forEach(addValidProduct);
    }

    // 7. Emergency Live Fallback: Never leave user with zero products!
    if (dealsMap.size === 0) {
      logger.warn(`⚠️ Zero deals found for ${normSlot} on ${targetDate}. Activating emergency live fallback...`);
      let fallbackRaw = [];
      if (productDealsDB.productdealsRef) {
        const pFallbackSnap = await safeQuery(productDealsDB.productdealsRef.limitToLast(80), 4000);
        if (pFallbackSnap && pFallbackSnap.exists()) {
          fallbackRaw = Object.values(pFallbackSnap.val() || {});
        }
      }
      if (fallbackRaw.length === 0 && productDealsDB.dealsRef) {
        const fallbackSnap = await safeQuery(productDealsDB.dealsRef.limitToLast(60), 4000);
        if (fallbackSnap && fallbackSnap.exists()) {
          fallbackRaw = Object.values(fallbackSnap.val() || {});
        }
      }
      if (fallbackRaw.length === 0 && productDealsDB.staticRef) {
        const staticSnap = await safeQuery(productDealsDB.staticRef.limitToLast(40), 3000);
        if (staticSnap && staticSnap.exists()) {
          fallbackRaw = Object.values(staticSnap.val() || {});
        }
      }

      const validFallback = fallbackRaw.filter(isValidDealForDisplay).slice(0, 20);
      validFallback.forEach(p => {
        const enriched = {
          ...p,
          dealSlot: normSlot,
          dealDate: targetDate,
          dealSlotKey: slotKey,
          isSlotDeal: true,
          dealLabel: slotMeta.defaultBadge || `${normSlot.toUpperCase()} Picks`,
          dealName: slotMeta.label || `${normSlot.toUpperCase()} Deals`
        };
        const code = enriched.productCode || enriched.id || enriched.asin || enriched.title;
        if (code && !dealsMap.has(code)) {
          dealsMap.set(code, enriched);
        }
      });

      // Dispatch Ambiguity Alert to Telegram @notifyavi
      notifySlotAmbiguityAlert({
        slot: normSlot,
        date: targetDate,
        ambiguityType: 'ZERO_SLOT_DEALS_FALLBACK_ENGAGED',
        details: `Slot ${normSlot.toUpperCase()} had zero tagged deals. Emergency live deals were curated and served.`,
        dealCount: dealsMap.size,
        resolvedWithFallback: true
      }).catch(err => logger.warn('Ambiguity alert dispatch error:', err.message));
    }
  } catch (err) {
    logger.error('Error fetching slot deals:', { error: err.message });
    notifySlotAmbiguityAlert({
      slot: normSlot,
      date: targetDate,
      ambiguityType: 'FETCH_SLOT_DEALS_EXCEPTION',
      details: `Exception while fetching deals for ${normSlot.toUpperCase()}: ${err.message}`,
      dealCount: 0,
      resolvedWithFallback: false
    }).catch(() => {});
  }

  const products = Array.from(dealsMap.values());

  // Sort descending by discount percentage or datetime
  products.sort((a, b) => {
    const discA = parseFloat(String(a.discount || a.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
    const discB = parseFloat(String(b.discount || b.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
    if (discB !== discA) return discB - discA;
    const timeA = a.datetime ? new Date(a.datetime).getTime() : 0;
    const timeB = b.datetime ? new Date(b.datetime).getTime() : 0;
    return timeB - timeA;
  });

  logger.info(`✅ Found ${products.length} valid slot deals for ${normSlot} on ${targetDate}`);
  if (products.length > 0) {
    // 12-hour memory cache TTL
    cacheService.set(cacheKey, products, 12 * 60 * 60 * 1000);
    saveDiskSlotCache(slotKey, products, slotMeta);
  }
  return products;
}

/**
 * Checks for deals in the specified slot/deal and dispatches notifications via configured channels:
 * - Now: Web Push + Global In-App Web Notification
 * - Future configurable: Telegram General Topic + WhatsApp Channel
 *
 * @param {Object} options
 * @param {string} [options.slot] - Slot or deal name ('12pm', '3pm', '5pm', '6pm', '8pm', '9pm', any custom name, or 'auto')
 * @param {string} [options.label] - Optional custom display label
 * @param {string} [options.date] - Target date string (defaults to today in IST)
 * @param {boolean} [options.force] - Force sending even if already sent today
 * @param {boolean} [options.allowAutoCurate] - Whether to auto-tag top deals if slot has none tagged
 * @param {Object} [options.channelOverrides] - Optional per-call channel enablement overrides
 */
async function checkAndNotifySlotDeals(options = {}) {
  const inputSlot = options.slot || 'auto';
  const normSlot = (!inputSlot || inputSlot === 'auto')
    ? getCurrentOrClosestSlot()
    : (normalizeSlotName(inputSlot, { allowOther: true }) || getCurrentOrClosestSlot());
  const targetDate = options.date || getISTDateString();
  const force = options.force === true || options.force === 'true';

  const slotInfo = getSlotDisplayMeta(normSlot, options.label || '');

  // 0. Hour & Date Guard: Prevent clock slots (12pm, 3pm, 5pm, 6pm, 8pm, 9pm) from firing prematurely before their start hour
  const todayIST = getISTDateString();
  const currentHourIST = getISTHour();
  if (!force && slotInfo.hour !== null) {
    if (targetDate > todayIST) {
      logger.info(`⏳ Notification for slot "${normSlot}" on future date "${targetDate}" skipped (today is ${todayIST}).`);
      return {
        success: true,
        skipped: true,
        reason: 'future_date_not_reached',
        slot: normSlot,
        date: targetDate
      };
    }
    if (targetDate === todayIST && currentHourIST < slotInfo.hour) {
      logger.info(`⏳ Notification for slot "${normSlot}" skipped: current IST hour (${currentHourIST}:00) is before slot start hour (${slotInfo.hour}:00).`);
      return {
        success: true,
        skipped: true,
        reason: 'slot_hour_not_reached',
        slot: normSlot,
        slotHour: slotInfo.hour,
        currentHour: currentHourIST,
        date: targetDate
      };
    }
  }

  logger.info(`⚡ Processing deal notification for slot="${normSlot}" ("${slotInfo.label}"), date="${targetDate}", force=${force}...`);

  const primaryDb = getPrimaryDb();
  const lockKey = `slot_notification_locks/${targetDate}_${normSlot}`;

  // 1. Idempotency Check: Don't spam users if already sent today
  if (primaryDb && !force) {
    try {
      const snap = await primaryDb.ref(`slot_notifications/${targetDate}_${normSlot}`).once('value');
      const lastAlert = snap.val();
      if (lastAlert && lastAlert.sentAt) {
        logger.info(`⏳ Notification for deal "${normSlot}" on "${targetDate}" was already sent at ${lastAlert.sentAt}. Skipping duplicate broadcast.`);
        return {
          success: true,
          skipped: true,
          reason: 'already_sent_today',
          slot: normSlot,
          date: targetDate,
          lastAlert
        };
      }

      // Concurrency Lock: Prevent simultaneous GitHub Actions & localDaemon race conditions
      const lockSnap = await safeQuery(primaryDb.ref(lockKey), 2500);
      const lockData = lockSnap ? lockSnap.val() : null;
      const nowMs = Date.now();
      if (lockData && lockData.lockedAt && (nowMs - lockData.lockedAt < 4 * 60 * 1000)) {
        logger.info(`⏳ Notification for "${normSlot}" is currently being processed by runner "${lockData.runnerId || 'concurrent'}". Skipping race duplicate.`);
        return {
          success: true,
          skipped: true,
          reason: 'locked_by_concurrent_runner',
          slot: normSlot,
          date: targetDate
        };
      }

      // Reserve lock for 4 minutes
      await primaryDb.ref(lockKey).set({
        lockedAt: nowMs,
        runnerId: process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : (process.env.HOSTNAME || 'localDaemon')
      });
    } catch (checkErr) {
      logger.warn('Failed to check slot alert idempotency from Firebase:', checkErr.message);
    }
  }

  // 2. Fetch today's matching deals (optionally seeded explicitly if caller provided deals)
  const deals = Array.isArray(options.deals) && options.deals.length > 0
    ? options.deals.filter(isValidDealForDisplay)
    : await fetchSlotDeals(normSlot, targetDate, { allowAutoCurate: options.allowAutoCurate !== false });

  if (!deals || deals.length === 0) {
    logger.info(`ℹ️ No valid deals found for "${normSlot}" on "${targetDate}". Notification skipped (deals required to trigger).`);
    if (primaryDb) {
      primaryDb.ref(lockKey).remove().catch(() => {});
    }
    return {
      success: true,
      skipped: true,
      reason: 'no_deals_for_slot',
      slot: normSlot,
      date: targetDate,
      count: 0
    };
  }

  const topDeal = deals[0];
  const dealUrl = `https://lowerdeal.com/sale/${encodeURIComponent(normSlot)}`;
  const displayLabel = slotInfo.label;

  const topTitle = topDeal.title ? (topDeal.title.length > 55 ? topDeal.title.slice(0, 52) + '...' : topDeal.title) : 'Flash Deals';
  const topPrice = topDeal.price ? ` at ₹${topDeal.price}` : '';
  const extraCount = deals.length > 1 ? ` and ${deals.length - 1} more deals` : '';

  // Build formatted Telegram text for General topic when enabled later
  const topPicks = deals.slice(0, 4);
  const tgLines = [
    `🔥 *${displayLabel.toUpperCase()} ARE LIVE!* 🔥`,
    `📅 *Date:* ${targetDate}`,
    `⚡ *Live Drops:* ${deals.length} handpicked deals available now!`,
    ``,
    `*Top Picks from this drop:*`
  ];

  topPicks.forEach((d, idx) => {
    const cleanTitle = (d.title || 'Product').slice(0, 48).trim();
    const priceStr = d.price ? `₹${d.price}` : '';
    const mrpStr = d.mrp || d.originalPrice ? ` ~₹${d.mrp || d.originalPrice}~` : '';
    const discStr = d.discount || d.discountPercentage ? ` (${d.discount || d.discountPercentage}% OFF)` : '';
    tgLines.push(`${idx + 1}. *${cleanTitle}*`);
    tgLines.push(`   💰 ${priceStr}${mrpStr}${discStr}`);
  });

  tgLines.push(``);
  tgLines.push(`👉 *Click below to view all ${normSlot.toUpperCase()} deals on LowerDeal:*`);
  tgLines.push(dealUrl);

  const tgMessage = tgLines.join('\n');
  const photoUrl = (topDeal.photo && topDeal.photo.startsWith('http')) ? topDeal.photo : '';

  // 3-6. Dispatch across enabled channels (Web Push & In-App active now; Telegram General & WhatsApp Channel gated)
  const dispatchResult = await dispatchDealNotifications({
    webPush: {
      title: `🔥 ${displayLabel} are LIVE! | LowerDeal`,
      body: `${topTitle}${topPrice}${extraCount} live right now. Tap to claim!`,
      link: dealUrl,
      icon: photoUrl || 'https://lowerdeal.com/logo192.png',
      badge: 'https://lowerdeal.com/logo192.png',
      extraData: {
        slot: normSlot,
        date: targetDate,
        dealCount: deals.length,
        saleName: normSlot
      }
    },
    inApp: {
      title: `🔥 ${displayLabel} are LIVE!`,
      message: `${deals.length} deals just dropped for ${displayLabel} on LowerDeal. Tap to browse!`,
      channel: 'Slot Drop Broadcast',
      link: `/sale/${encodeURIComponent(normSlot)}`
    },
    telegram: {
      text: tgMessage,
      photoUrl
    },
    whatsapp: {
      title: `${displayLabel} are LIVE!`,
      body: `${deals.length} live deals available now for ${displayLabel}.`,
      link: dealUrl,
      label: displayLabel,
      deals: topPicks,
      date: targetDate,
      domain: 'deals',
      platform: topDeal.platform || '',
      category: topDeal.category || '',
      slot: normSlot,
      imageUrl: photoUrl
    },
    channelOverrides: options.channelOverrides || {}
  }, primaryDb);

  // Record Sent Metadata in Firebase RTDB (idempotency guard)
  if (primaryDb) {
    try {
      const alertMeta = {
        slot: normSlot,
        label: displayLabel,
        date: targetDate,
        dealCount: deals.length,
        sentAt: new Date().toISOString(),
        timestampMs: Date.now(),
        webPushSent: dispatchResult.webPush?.sent || 0,
        telegramSuccess: dispatchResult.telegram?.success || false,
        whatsappSuccess: dispatchResult.whatsapp?.success || false,
        inAppSuccess: !!dispatchResult.inAppSuccess,
        topDealTitle: topDeal.title || '',
        redirectUrl: dealUrl
      };
      await Promise.all([
        primaryDb.ref(`slot_notifications/${targetDate}_${normSlot}`).set(alertMeta),
        primaryDb.ref(`slot_deals_cache/${targetDate}_${normSlot}`).set({
          slot: normSlot,
          label: displayLabel,
          date: targetDate,
          updatedAt: new Date().toISOString(),
          deals: deals.slice(0, 60)
        }),
        primaryDb.ref(lockKey).remove()
      ]);
      logger.info(`💾 Recorded slot notification metadata & deals cache at slot_notifications/${targetDate}_${normSlot}`);
    } catch (saveErr) {
      logger.warn('Failed to record slot notification metadata in Firebase:', saveErr.message);
      if (primaryDb) {
        primaryDb.ref(lockKey).remove().catch(() => {});
      }
    }
  }

  return {
    success: true,
    slot: normSlot,
    label: displayLabel,
    date: targetDate,
    count: deals.length,
    webPush: dispatchResult.webPush,
    telegram: dispatchResult.telegram,
    whatsapp: dispatchResult.whatsapp,
    inAppSuccess: dispatchResult.inAppSuccess,
    activeChannels: dispatchResult.activeChannels,
    redirectUrl: dealUrl
  };
}

/**
 * Discovers EVERY active deal for today (time-slots like 3pm, 5pm, 8pm, 9pm AND any other
 * explicitly tagged deals or live promo cards) and ensures each triggers its Web Notification
 * once per IST day.
 *
 * - Curates the active current time-slot window automatically (only when within/after slot start hour).
 * - Triggers notifications for every distinct explicitly-tagged dealSlot/dealName created today.
 * - Checks active promo cards (e.g. Amazon 3PM Picks, Flipkart 5PM Deals, 8PM Deals, etc.).
 */
async function checkAndNotifyAllTodayDeals(options = {}) {
  const todayIST = getISTDateString();
  const targetDate = options.date || todayIST;
  const force = options.force === true || options.force === 'true';
  const currentHourIST = getISTHour();

  // Guard: If targetDate is in the future, don't sweep or prematurely fire
  if (!force && targetDate > todayIST) {
    logger.info(`⏳ All-deals sweep for future date "${targetDate}" skipped (today is ${todayIST}).`);
    return {
      success: true,
      skipped: true,
      reason: 'future_date_not_reached',
      date: targetDate,
      results: []
    };
  }

  const checkedDeals = new Map(); // slug -> { slot, label, allowAutoCurate }

  // 1. Discover any deals created/updated today that carry a slot or named deal
  try {
    const recentSnap = await safeQuery(productDealsDB.dealsRef.orderByChild('datetime').limitToLast(180), 6000);
    if (recentSnap && recentSnap.exists()) {
      for (const product of Object.values(recentSnap.val() || {})) {
        if (!isValidDealForDisplay(product)) continue;
        if (!matchesTargetDateIST(product, targetDate)) continue;
        const key = extractDealKeyFromProduct(product);
        if (!key) continue;

        // Hour Guard: If this deal belongs to a clock slot, do NOT prematurely queue it before the slot's scheduled hour
        const keyMeta = getSlotDisplayMeta(key);
        if (!force && keyMeta.hour !== null) {
          if (targetDate > todayIST || (targetDate === todayIST && currentHourIST < keyMeta.hour)) {
            logger.debug(`Skipping upcoming clock slot "${key}" in deal scan (starts at ${keyMeta.hour}:00 IST, current is ${currentHourIST}:00 IST)`);
            continue;
          }
        }

        if (!checkedDeals.has(key)) {
          checkedDeals.set(key, {
            slot: key,
            label: product.dealName || product.dealLabel || '',
            allowAutoCurate: false
          });
        }
      }
    }
  } catch (err) {
    logger.warn('Error scanning today deals for notification discovery:', err.message);
  }

  // 2. Include all due time-slot windows for today up to the current IST hour
  // Ensures past due slots (e.g. 12pm) are not missed if runners were delayed, while upcoming slots wait for their hour
  if (targetDate === todayIST) {
    for (const [slotKey, cfg] of Object.entries(SLOT_CONFIG)) {
      if (currentHourIST >= cfg.hour) {
        if (!checkedDeals.has(slotKey)) {
          checkedDeals.set(slotKey, {
            slot: slotKey,
            label: cfg.label || '',
            allowAutoCurate: true
          });
        }
      }
    }
  }

  const slotResults = [];
  for (const entry of checkedDeals.values()) {
    try {
      const res = await checkAndNotifySlotDeals({
        slot: entry.slot,
        label: entry.label,
        date: targetDate,
        force,
        allowAutoCurate: entry.allowAutoCurate,
        channelOverrides: options.channelOverrides
      });
      slotResults.push(res);
    } catch (err) {
      logger.warn(`Failed checking slot/deal "${entry.slot}":`, err.message);
      slotResults.push({ success: false, slot: entry.slot, error: err.message });
    }
  }

  // 3. Also evaluate active promo cards (e.g. 3PM Picks, 5PM Deals, 8PM Deals, 9PM Deals, other live deal banners)
  let promoResult = { totalCards: 0, notifiedCount: 0, skippedCount: 0, results: [] };
  if (options.includePromoCards !== false) {
    try {
      const primaryDb = getPrimaryDb();
      let cards = [];
      if (primaryDb) {
        const snap = await safeQuery(primaryDb.ref('amazon_promo_cards'), 4000);
        if (snap && snap.exists()) {
          const val = snap.val();
          cards = Array.isArray(val) ? val : Object.values(val || {});
        }
      }
      if (cards.length === 0) {
        const localPromoPath = path.join(__dirname, '../database/amazon_promo_cards.json');
        if (fs.existsSync(localPromoPath)) {
          cards = JSON.parse(fs.readFileSync(localPromoPath, 'utf8'));
        }
      }
      if (cards.length > 0) {
        const { applyPlatformTimedSlotRules } = require('./promoCardManager');
        const { triggerNotificationsForActivePromoCards } = require('./saleLiveNotificationService');
        const activeCards = applyPlatformTimedSlotRules(cards, { filterForDisplay: true });
        // Deduplication Guard: Exclude promo cards that match clock slots (e.g. 3pm, 5pm, 8pm, 9pm, etc.)
        // because checkAndNotifySlotDeals already dispatched the dedicated notification for those slots!
        const nonDuplicateCards = activeCards.filter(c => {
          const cardSlot = normalizeSlotName(c.slot || c.dealSlot || '');
          if (cardSlot && (VALID_SLOTS.includes(cardSlot) || checkedDeals.has(cardSlot))) {
            logger.info(`ℹ️ Skipping duplicate promo card alert for clock slot "${cardSlot}" (already handled by slot notifier)`);
            return false;
          }
          return true;
        });
        promoResult = await triggerNotificationsForActivePromoCards(nonDuplicateCards, {
          force,
          channelOverrides: options.channelOverrides
        });
      }
    } catch (promoErr) {
      logger.warn('Promo card notification sweep warning:', promoErr.message);
    }
  }

  return {
    success: true,
    date: targetDate,
    currentHourIST,
    slotsChecked: slotResults.length,
    slotResults,
    promoCards: promoResult
  };
}

module.exports = {
  fetchSlotDeals,
  checkAndNotifySlotDeals,
  checkAndNotifyAllTodayDeals,
  isValidDealForDisplay,
  autoTagTodayDealsForSlot,
  notifySlotAmbiguityAlert
};
