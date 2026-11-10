'use strict';

const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const {
  getDealNotificationChannelsConfig,
  sendTelegramGeneralTopicAlert,
  dispatchDealNotifications
} = require('./dealNotificationDispatcher');
const {
  getISTDateString,
  slugifyDealKey
} = require('../utils/dealSlotUtils');

const logger = getModuleLogger('sale-live-notification-service');

/**
 * Sends a Telegram notification using the configurable General topic dispatcher.
 * Preserved for backwards compatibility; stays gated while telegramGeneralTopic.enabled === false.
 */
async function sendTelegramAlert(text, photoUrl = '', overrides = {}) {
  const cfg = await getDealNotificationChannelsConfig(getPrimaryDb());
  const mergedConfig = { ...cfg.telegramGeneralTopic, ...(overrides || {}) };
  return await sendTelegramGeneralTopicAlert({
    text,
    photoUrl,
    config: mergedConfig
  });
}

/**
 * Helper to get the primary Realtime Database (lowerdealhub)
 */
function getPrimaryDb() {
  try {
    const defaultApp = admin.apps.find(a => a.name === '[DEFAULT]');
    if (defaultApp) {
      return defaultApp.database();
    }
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
 * Determines whether a promotional card represents a timed slot, live sale, or deal event
 * eligible to trigger a web notification.
 */
function isNotifiablePromoDealCard(card) {
  if (!card || card.isActive === false || card.isExpired === true || card.isCompleted === true) {
    return false;
  }

  if (card.slot || card.dealSlot || card.isSlotDeal === true || card.isLiveSale === true || card.isDeal === true) {
    return true;
  }
  if (card.dealType === 'live_sale' || card.dealType === 'slot_deal') {
    return true;
  }

  const titleAndId = [card.id, card.title, card.badge]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const fullText = [titleAndId, card.category, card.clickRedirectUrl]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return (
    /\b(?:1[0-2]|[1-9])\s*(?:am|pm)\b/.test(fullText) ||
    titleAndId.includes('handpicked') ||
    fullText.includes('wp3pmdeals') ||
    fullText.includes('wd8pm') ||
    /\blive\s*(?:now|deals|sale)\b|\b(?:deals|sale)\s*live\b/.test(titleAndId) ||
    /\b(?:great indian festival|big billion|big saving|prime day|lightning deals|flash deals|rush deals)\b/.test(fullText)
  );
}

/**
 * Triggers notifications (Web Push & In-App active now; Telegram General topic & WhatsApp Channel
 * gated via config until enabled later) for a promotional sale/deal card.
 *
 * @param {Object} card - Promotional card object
 * @param {Object} options - { force: boolean, cooldownHours: number, channelOverrides: Object }
 */
async function triggerSaleLiveNotifications(card, options = {}) {
  const force = options.force === true || options.force === 'true';
  const cooldownHours = options.cooldownHours || 12;
  const cooldownMs = cooldownHours * 60 * 60 * 1000;

  if (!card || !card.title) {
    logger.warn('No valid card provided for sale live notification.');
    return { success: false, reason: 'invalid_card' };
  }

  const todayIST = getISTDateString();
  const safeCardKey = slugifyDealKey(String(card.id || card.title)) || 'promo_live';
  const dailyCardKey = `${todayIST}_${safeCardKey}`;

  logger.info(`🔔 Processing sale live notification for "${card.title}" (key=${dailyCardKey}, force=${force})...`);

  const primaryDb = getPrimaryDb();

  // 1. Check per-card daily deduplication & cooldown against Firebase RTDB
  if (primaryDb && !force) {
    try {
      const [cardSnap, lastSnap] = await Promise.all([
        primaryDb.ref(`amazon_promo_cards_meta/lastAlertsByCard/${dailyCardKey}`).once('value'),
        primaryDb.ref('amazon_promo_cards_meta/lastSaleAlert').once('value')
      ]);

      const prevCardAlert = cardSnap.val();
      if (prevCardAlert && prevCardAlert.timestampMs && (Date.now() - prevCardAlert.timestampMs) < cooldownMs) {
        const hoursLeft = ((cooldownMs - (Date.now() - prevCardAlert.timestampMs)) / (60 * 60 * 1000)).toFixed(1);
        logger.info(`⏳ Cooldown active for "${card.title}" (${dailyCardKey}). Next window in ${hoursLeft}h. Skipping duplicate broadcast.`);
        return {
          success: true,
          skipped: true,
          reason: 'cooldown_active',
          lastAlert: prevCardAlert
        };
      }

      const lastAlert = lastSnap.val();
      const lastAlertDate = lastAlert?.date || (lastAlert?.timestamp ? getISTDateString(new Date(lastAlert.timestamp)) : '');
      if (lastAlert && lastAlert.timestampMs && lastAlertDate === todayIST) {
        const sameCard = (card.id && lastAlert.cardId === card.id) || lastAlert.title === card.title;
        if (sameCard && (Date.now() - lastAlert.timestampMs) < cooldownMs) {
          logger.info(`⏳ Cooldown active via lastSaleAlert for "${card.title}". Skipping duplicate broadcast.`);
          return {
            success: true,
            skipped: true,
            reason: 'cooldown_active',
            lastAlert
          };
        }
      }
    } catch (err) {
      logger.warn('Failed to check promo card alert cooldown from Firebase:', err.message);
    }
  }

  let cleanTitle = (card.title || '').trim();
  if (!cleanTitle || cleanTitle.toLowerCase() === 'sponsored') {
    cleanTitle = (card.priceBadge || card.badge || 'Live Deal Drop').trim();
  }
  let cleanBadge = (card.priceBadge || card.badge || card.tagline || 'Limited-time live deals').trim();
  if (cleanBadge.toLowerCase() === cleanTitle.toLowerCase()) {
    cleanBadge = 'Exclusive Live Deals on LowerDeal';
  }
  const platformName = (card.platform || 'Amazon').toUpperCase();
  const slotLink = card.slot
    ? `https://lowerdeal.com/sale/${encodeURIComponent(String(card.slot).toLowerCase())}`
    : 'https://lowerdeal.com';

  const tgMessage = [
    `🔥 *NEW DEAL LIVE ON LOWERDEAL!* 🔥`,
    ``,
    `🛍️ *Deal:* ${cleanTitle}`,
    `🏷️ *Offer:* ${cleanBadge}`,
    `📦 *Platform:* ${platformName}`,
    ``,
    `👉 *Check out all live deals on LowerDeal now:*`,
    slotLink
  ].join('\n');

  const tgPhotoUrl = (card.imageUrl && card.imageUrl.startsWith('http')) ? card.imageUrl : '';

  // 2. Dispatch across enabled channels (Web Push & In-App active now; Telegram General & WhatsApp Channel gated)
  const dispatchResult = await dispatchDealNotifications({
    webPush: {
      title: `🔥 ${cleanTitle} is LIVE! | LowerDeal`,
      body: `${cleanBadge} is now live on lowerdeal.com. Check out exclusive deals!`,
      link: slotLink,
      icon: tgPhotoUrl || 'https://lowerdeal.com/logo192.png',
      badge: 'https://lowerdeal.com/logo192.png',
      extraData: {
        saleName: cleanTitle,
        badge: cleanBadge,
        platform: platformName,
        cardId: card.id || safeCardKey
      }
    },
    inApp: {
      title: `🔥 ${cleanTitle} is LIVE!`,
      message: `${cleanBadge} is now live on LowerDeal. Tap to view exclusive deals!`,
      channel: 'Global Broadcast',
      link: card.slot ? `/sale/${encodeURIComponent(String(card.slot).toLowerCase())}` : '/'
    },
    telegram: {
      text: tgMessage,
      photoUrl: tgPhotoUrl
    },
    whatsapp: {
      title: `${cleanTitle} is LIVE!`,
      body: `${cleanBadge} (${platformName}) is live now on LowerDeal.`,
      link: slotLink,
      label: cleanTitle,
      imageUrl: tgPhotoUrl,
      domain: 'deals',
      platform: (card.platform || 'amazon').toLowerCase(),
      category: card.category || '',
      slot: card.slot || card.dealSlot || '',
      date: todayIST
    },
    channelOverrides: options.channelOverrides || {}
  }, primaryDb);

  // 3. Persist per-card and latest alert metadata cleanly via .update()
  if (primaryDb) {
    try {
      const alertMeta = {
        cardId: card.id || safeCardKey,
        title: cleanTitle,
        date: todayIST,
        timestamp: new Date().toISOString(),
        timestampMs: Date.now(),
        webpushSent: dispatchResult.webPush?.sent || 0,
        inAppSuccess: dispatchResult.inAppSuccess || false,
        telegramSuccess: dispatchResult.telegram?.success || false,
        whatsappSuccess: dispatchResult.whatsapp?.success || false
      };

      await primaryDb.ref('amazon_promo_cards_meta').update({
        lastSaleAlert: alertMeta,
        [`lastAlertsByCard/${dailyCardKey}`]: alertMeta
      });
      logger.info(`💾 Saved promo alert metadata for "${dailyCardKey}" in Firebase RTDB.`);
    } catch (saveErr) {
      logger.warn('Failed to save promo alert metadata in Firebase:', saveErr.message);
    }
  }

  return {
    success: true,
    card: { id: card.id, title: cleanTitle, badge: cleanBadge },
    webPush: dispatchResult.webPush,
    inAppSuccess: dispatchResult.inAppSuccess,
    telegram: dispatchResult.telegram,
    whatsapp: dispatchResult.whatsapp,
    activeChannels: dispatchResult.activeChannels
  };
}

/**
 * Checks all active promotional cards and triggers web notifications for every qualifying
 * live sale, timed slot (3pm, 5pm, 8pm, 9pm, etc.), or deal card (once per card per IST day).
 */
async function triggerNotificationsForActivePromoCards(cards = [], options = {}) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return { success: true, totalCards: 0, notifiedCount: 0, skippedCount: 0, results: [] };
  }

  const eligibleCards = cards.filter(isNotifiablePromoDealCard);
  const results = [];
  let notifiedCount = 0;
  let skippedCount = 0;

  for (const card of eligibleCards) {
    try {
      const res = await triggerSaleLiveNotifications(card, options);
      results.push({ id: card.id, title: card.title, ...res });
      if (res.skipped) skippedCount++;
      else if (res.success) notifiedCount++;
    } catch (err) {
      logger.warn(`Promo notification failed for card "${card.title}":`, err.message);
      results.push({ id: card.id, title: card.title, success: false, error: err.message });
    }
  }

  return {
    success: true,
    totalCards: cards.length,
    eligibleCount: eligibleCards.length,
    notifiedCount,
    skippedCount,
    results
  };
}

module.exports = {
  isNotifiablePromoDealCard,
  triggerSaleLiveNotifications,
  triggerNotificationsForActivePromoCards,
  sendTelegramAlert
};
