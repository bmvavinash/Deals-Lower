'use strict';

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');
const cacheService = require('./cacheService');
const { dispatchDealNotifications } = require('./dealNotificationDispatcher');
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

/**
 * Auto-curates top high-discount deals extracted today and tags them with the active slot
 * (e.g. 3 PM Handpicked Picks, 5 PM Deals, 12 PM Loot, 8 PM Deals, or other clock slots).
 */
async function autoTagTodayDealsForSlot(normSlot, targetDate = getISTDateString(), count = 20) {
  try {
    logger.info(`⚡ [AUTO-TAG] Checking today's deals to curate for ${normSlot} on ${targetDate}...`);
    const snap = await safeQuery(productDealsDB.dealsRef.orderByChild('datetime').limitToLast(180), 8000);
    if (!snap || !snap.exists()) return [];

    const rawDeals = Object.values(snap.val() || {}).filter(p => matchesTargetDateIST(p, targetDate));
    const validDeals = rawDeals.filter(isValidDealForDisplay);

    validDeals.sort((a, b) => {
      const discA = parseFloat(String(a.discount || a.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
      const discB = parseFloat(String(b.discount || b.discountPercentage || 0).replace(/[^0-9.]/g, '')) || 0;
      return discB - discA;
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
      logger.info(`✅ [AUTO-TAG] Curated and tagged ${topPicks.length} top deals for ${normSlot} on ${targetDate}`);
    }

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
  const cached = cacheService.get(cacheKey);
  if (cached && Array.isArray(cached) && cached.length > 0) {
    logger.debug(`Returning ${cached.length} cached slot deals for ${normSlot}`);
    return cached;
  }

  const slotKey = `${targetDate}_${normSlot}`;
  logger.info(`🔍 Fetching slot deals for slotKey="${slotKey}" (date="${targetDate}")...`);

  const dealsMap = new Map();
  const primaryDb = getPrimaryDb();
  const slotMeta = getSlotDisplayMeta(normSlot);
  const isClockSlot = VALID_SLOTS.includes(normSlot) || /^\d{1,2}(am|pm)$/i.test(normSlot);

  const addValidProduct = (p) => {
    if (!p || !isValidDealForDisplay(p)) return;
    if (!isSlotDealValidForToday(p, normSlot, targetDate)) return;

    const code = p.productCode || p.id || p.asin || p.title;
    if (code && !dealsMap.has(code)) {
      dealsMap.set(code, p);
    }
  };

  try {
    // 0. Fast path: Check pre-cached slot deals snapshot populated during notification trigger
    if (primaryDb) {
      const slotCacheSnap = await safeQuery(primaryDb.ref(`slot_deals_cache/${slotKey}`), 3500);
      if (slotCacheSnap && slotCacheSnap.exists()) {
        const cachedData = slotCacheSnap.val();
        const items = Array.isArray(cachedData?.deals) ? cachedData.deals : (Array.isArray(cachedData) ? cachedData : Object.values(cachedData || {}));
        items.forEach(addValidProduct);
      }
    }

    // 1. Query indexed dealSlotKey & dealDate in parallel (<1s once RTDB indexes exist)
    if (dealsMap.size === 0 && productDealsDB.dealsRef) {
      const [slotDealsSnap, dateDealsSnap] = await Promise.all([
        safeQuery(productDealsDB.dealsRef.orderByChild('dealSlotKey').equalTo(slotKey).limitToLast(100), 6000),
        safeQuery(productDealsDB.dealsRef.orderByChild('dealDate').equalTo(targetDate).limitToLast(250), 6000)
      ]);
      if (slotDealsSnap && slotDealsSnap.exists()) {
        Object.values(slotDealsSnap.val() || {}).forEach(addValidProduct);
      }
      if (dateDealsSnap && dateDealsSnap.exists()) {
        Object.values(dateDealsSnap.val() || {}).forEach(addValidProduct);
      }
    }

    // 2. Fallback: Query recent items by indexed datetime or named dealName
    if (dealsMap.size === 0 && productDealsDB.dealsRef) {
      const queries = [
        safeQuery(productDealsDB.dealsRef.orderByChild('datetime').limitToLast(180), 6000)
      ];
      if (!isClockSlot && slotMeta?.label) {
        queries.push(safeQuery(productDealsDB.dealsRef.orderByChild('dealName').equalTo(slotMeta.label).limitToLast(100), 6000));
      }
      const fallbackSnaps = await Promise.all(queries);
      for (const snap of fallbackSnaps) {
        if (snap && snap.exists()) {
          Object.values(snap.val() || {}).forEach(addValidProduct);
        }
      }
    }

    // 3. Fallback: Check static deals
    if (dealsMap.size === 0 && productDealsDB.staticRef) {
      const staticSnap = await safeQuery(productDealsDB.staticRef.orderByChild('datetime').limitToLast(100), 4000);
      if (staticSnap && staticSnap.exists()) {
        Object.values(staticSnap.val() || {}).forEach(addValidProduct);
      }
    }

    // 4. Auto-curate and tag top deals only for clock slots when explicitly enabled
    if (dealsMap.size === 0 && allowAutoCurate && isClockSlot) {
      const curated = await autoTagTodayDealsForSlot(normSlot, targetDate, 20);
      curated.forEach(addValidProduct);
    }
  } catch (err) {
    logger.error('Error fetching slot deals from Firebase:', { error: err.message });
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
    cacheService.set(cacheKey, products, 2 * 60 * 1000);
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

  logger.info(`⚡ Processing deal notification for slot="${normSlot}" ("${slotInfo.label}"), date="${targetDate}", force=${force}...`);

  const primaryDb = getPrimaryDb();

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
        })
      ]);
      logger.info(`💾 Recorded slot notification metadata & deals cache at slot_notifications/${targetDate}_${normSlot}`);
    } catch (saveErr) {
      logger.warn('Failed to record slot notification metadata in Firebase:', saveErr.message);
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
  const targetDate = options.date || getISTDateString();
  const force = options.force === true || options.force === 'true';
  const currentHourIST = getISTHour();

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

  // 2. Include the current due time-slot window (e.g. 3pm at 15-17 IST, 5pm at 17-18 IST, etc.)
  const currentSlot = getCurrentOrClosestSlot();
  const currentSlotHour = SLOT_CONFIG[currentSlot]?.hour ?? 0;
  if (currentHourIST >= currentSlotHour) {
    checkedDeals.set(currentSlot, {
      slot: currentSlot,
      label: SLOT_CONFIG[currentSlot]?.label || '',
      allowAutoCurate: true
    });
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
        promoResult = await triggerNotificationsForActivePromoCards(activeCards, {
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
  isValidDealForDisplay
};
