const { deduplicatePromoCards, applyPlatformTimedSlotRules } = require('../../../services/promoCardManager');
const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { bannerDB, testBannerDB } = require('../../../database/firebaseDB/bannerDB');
const { getModuleLogger } = require('../../../logger/logger');
// Lazy-load BannerExtractor to prevent importing selenium-webdriver and chromedriver on server boot
let _BannerExtractor = null;
function getBannerExtractorClass() {
  if (!_BannerExtractor) {
    _BannerExtractor = require('../../../dataSources/bannerExtractor').BannerExtractor;
  }
  return _BannerExtractor;
}
const { bannerUrlFixer } = require('../../../services/bannerUrlFixer');
const bannerConfig = require('../../../config/bannerConfig');
const { executionTracker } = require('../../../services/executionTracker');

const logger = getModuleLogger('banners-api');

// Helpers to normalize and deduplicate banners
// Normalizes image URLs across CDNs, crops, resolutions, and subdomains to prevent duplicates
function getCanonicalImageKey(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';

  // 1. Flipkart standard 16-hex hash: /image/([a-f0-9]{16})
  const fkHash = trimmed.match(/\/image\/([a-f0-9]{16})(?:\.|\?|$)/i);
  if (fkHash) {
    return 'flipkart-hash:' + fkHash[1].toLowerCase();
  }

  // 2. Flipkart asset filename with timestamp or UUID:
  const fkAsset = trimmed.match(/\/image\/\d+x\d+-([a-z0-9_-]+?)(?:-\d{10,14})?\.(?:png|jpg|jpeg|webp)/i);
  if (fkAsset) {
    return 'flipkart-asset:' + fkAsset[1].toLowerCase();
  }

  // 3. Amazon Media ID in /images/I/
  const amzI = trimmed.match(/\/images\/I\/([A-Za-z0-9%+-]+?)(?:\._|\.jpg|\.png|\.gif|\.jpeg)/i);
  if (amzI) {
    return 'amazon-i:' + amzI[1].toLowerCase();
  }

  // 4. Amazon Media ID in /images/G/
  const amzG = trimmed.match(/\/images\/G\/\d+\/(.+?)(?:\._|\.jpg|\.png|\.gif|\.jpeg)/i);
  if (amzG) {
    const baseName = amzG[1].split('._')[0];
    return 'amazon-g:' + baseName.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  // 5. Myntra assets
  const myntra = trimmed.match(/(?:assets\/images|assets)\/(.+?)(?:\.jpg|\.png|\.webp)/i);
  if (myntra) {
    return 'myntra:' + myntra[1].toLowerCase().replace(/[^a-z0-9_-]/g, '');
  }

  // 6. Ajio assets
  const ajioCms = trimmed.match(/\/AJIO\/WEB\/([a-zA-Z0-9._-]+?)\.(?:jpg|jpeg|png|webp)/i);
  if (ajioCms) {
    return 'ajio-cms:' + ajioCms[1].toLowerCase();
  }
  const ajioV2 = trimmed.match(/\/original\/([a-zA-Z0-9._-]+?)(?:-\d{10,14})?\.(?:jpeg|jpg|png|webp)/i);
  if (ajioV2) {
    return 'ajio-v2:' + ajioV2[1].toLowerCase();
  }

  // 7. General URL fallback: strip query parameters and sizing tokens
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname;
    const filename = pathname.substring(pathname.lastIndexOf('/') + 1);
    const nameWithoutExt = filename.split('.')[0].replace(/\._[A-Za-z0-9,._-]+/g, '');
    return 'generic:' + parsed.hostname + ':' + nameWithoutExt.toLowerCase();
  } catch (e) {
    return 'raw:' + trimmed.split('?')[0].toLowerCase();
  }
}

const normalizeValue = (value) => (value || '').toString().trim().toLowerCase();
const normalizeUrl = (url) => {
  if (!url) return '';
  try {
    const urlObj = new URL(url);
    return urlObj.origin + urlObj.pathname;
  } catch (e) {
    return normalizeValue(url);
  }
};

const buildBannerKey = (banner = {}) => {
  // Primary: Use canonical image key if image URL is present
  if (banner.url) {
    const imgKey = getCanonicalImageKey(banner.url);
    if (imgKey) return imgKey;
  }
  // Secondary: Use normalized clickRedirectUrl
  if (banner.clickRedirectUrl) {
    const clickUrl = normalizeUrl(banner.clickRedirectUrl);
    if (clickUrl) return clickUrl;
  }
  
  // Fallback to ID
  return banner.id ? `id:${banner.id}` : null;
};

const dedupeBannerArray = (bannerArray = []) => {
  const seen = new Set();
  const unique = [];
  const duplicates = [];

  bannerArray.forEach((banner) => {
    const key = buildBannerKey(banner);
    if (key && seen.has(key)) {
      duplicates.push(banner);
      return;
    }
    if (key) seen.add(key);
    unique.push(banner);
  });

  return { unique, duplicates };
};

const getBannerTimestamp = (banner) => {
  if (!banner) return 0;
  if (banner.creationTimestamp) {
    const t = new Date(banner.creationTimestamp).getTime();
    if (!isNaN(t)) return t;
  }
  if (banner.updateTimestamp) {
    const t = new Date(banner.updateTimestamp).getTime();
    if (!isNaN(t)) return t;
  }
  const id = banner.id || "";
  const dateMatch = id.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (dateMatch) {
    const t = new Date(dateMatch[0]).getTime();
    if (!isNaN(t)) return t;
  }
  const tsMatch = id.match(/-(\d{10,13})$/);
  if (tsMatch) {
    return parseInt(tsMatch[1], 10);
  }
  return 0;
};

const sortBannersDescending = (bannersArray = []) => {
  return bannersArray.sort((a, b) => {
    // 1. Sort by active status (active first)
    const aActive = a && a.isActive ? 1 : 0;
    const bActive = b && b.isActive ? 1 : 0;
    if (aActive !== bActive) {
      return bActive - aActive;
    }
    // 2. Sort by timestamp descending (newest first)
    return getBannerTimestamp(b) - getBannerTimestamp(a);
  });
};

// Store the current source globally (default: test-banners.json)
let bannerSource = 'production';

/**
 * GET /api/banners/source
 * Get current banner source (test-banners or production)
 */
router.get('/source', (req, res) => {
  res.json({
    success: true,
    data: {
      current: bannerSource,
      available: ['test-banners', 'production']
    }
  });
});

/**
 * GET /api/banners/config
 * Get live banner config (including whether caching is enabled)
 */
router.get('/config', async (req, res, next) => {
  try {
    const result = await bannerDB.getBannerConfig();
    if (result.status === 200) {
      res.json({ success: true, data: result.data });
    } else {
      res.status(result.status || 500).json({ success: false, error: result.message });
    }
  } catch (error) {
    logger.error('Error getting banner config', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Helper: Retrieve promo cards from Firebase RTDB or local fallback
 */
async function getPromoCardsFromStore() {
  if (admin.apps.length > 0) {
    try {
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase RTDB timeout')), 2000));
      const snapshot = await Promise.race([
        admin.database().ref('amazon_promo_cards').once('value'),
        timeoutPromise
      ]);
      const fbCards = snapshot.val();
      if (fbCards && Array.isArray(fbCards) && fbCards.length > 0) {
        return { cards: fbCards, source: 'firebase' };
      }
    } catch (fbErr) {
      logger.warn('Could not read promo cards from Firebase RTDB:', { error: fbErr.message });
    }
  }

  const jsonPath = path.join(__dirname, '../../../database/amazon_promo_cards.json');
  if (fs.existsSync(jsonPath)) {
    try {
      const cards = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      return { cards: Array.isArray(cards) ? cards : [], source: 'local_file' };
    } catch (e) {
      logger.error('Failed to parse local amazon_promo_cards.json:', { error: e.message });
    }
  }
  return { cards: [], source: 'none' };
}

/**
 * Helper: Persist promo cards to local JSON and Firebase RTDB
 */
async function savePromoCardsToStore(cards) {
  const jsonPath = path.join(__dirname, '../../../database/amazon_promo_cards.json');
  fs.writeFileSync(jsonPath, JSON.stringify(cards, null, 2), 'utf8');

  if (admin.apps.length > 0) {
    try {
      await admin.database().ref('amazon_promo_cards').set(cards);
      logger.info('Saved updated promo cards to Firebase RTDB');
    } catch (fbErr) {
      logger.warn('Could not save promo cards to Firebase RTDB:', { error: fbErr.message });
    }
  }
}

/**
 * GET /api/banners/promo-cards
 * Returns promotional cards.
 * Query param ?includeExpired=true or ?all=true returns all cards including expired ones (for admin).
 * Default returns only active, unexpired cards (for storefront).
 */

/**
 * GET /api/banners/timed-slots
 * Return configurable platform timed event slots
 */
router.get('/timed-slots', async (req, res) => {
  try {
    let slots = null;
    if (admin.apps.length > 0) {
      try {
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase timeout')), 1500));
        const snap = await Promise.race([
          admin.database().ref('promo_timed_slots').once('value'),
          timeoutPromise
        ]);
        slots = snap.val();
      } catch (fbErr) {
        // fallback
      }
    }
    if (!slots) {
      const jsonPath = path.join(__dirname, '../../../database/promo_timed_slots.json');
      if (fs.existsSync(jsonPath)) {
        slots = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      }
    }
    if (!slots) {
      slots = {
        amazon: [
          { slot: '3pm', label: '3 PM Picks', startHour: 15, endHour: 18, enabled: true },
          { slot: '8pm', label: '8 PM Deals', startHour: 20, endHour: 24, enabled: true }
        ],
        flipkart: [
          { slot: '5pm', label: '5 PM Deals', startHour: 17, endHour: 20, enabled: true },
          { slot: '9pm', label: '9 PM Deals', startHour: 21, endHour: 24, enabled: true }
        ]
      };
    }
    res.json({ success: true, data: slots });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/banners/timed-slots
 * Save configurable platform timed event slots to JSON and Firebase RTDB
 */
router.put('/timed-slots', async (req, res) => {
  try {
    const slots = req.body;
    if (!slots || typeof slots !== 'object') {
      return res.status(400).json({ success: false, error: 'Invalid slots object' });
    }
    const jsonPath = path.join(__dirname, '../../../database/promo_timed_slots.json');
    fs.writeFileSync(jsonPath, JSON.stringify(slots, null, 2), 'utf8');

    if (admin.apps.length > 0) {
      try {
        await admin.database().ref('promo_timed_slots').set(slots);
        logger.info('Saved updated promo_timed_slots to Firebase RTDB');
      } catch (fbErr) {
        logger.warn('Could not save promo_timed_slots to Firebase RTDB:', { error: fbErr.message });
      }
    }

    res.json({ success: true, message: 'Platform timed slots updated successfully', data: slots });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

const promoImageMemoryCache = new Map();

function sanitizePromoImageKey(filename) {
  return String(filename || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function normalizePromoCardUrls(card) {
  if (!card || typeof card !== 'object') return card;
  const rawImg = card.imageUrl || '';
  const rel = card.relativeImageUrl || (rawImg.startsWith('/banners/') ? rawImg.split('?')[0] : '');
  const filename = (rel || rawImg).split('?')[0].split('/').pop();
  const ver = card.version || (card.lastUpdated ? String(new Date(card.lastUpdated).getTime() || '') : '');
  const vQuery = ver ? `?v=${ver}` : '';

  const isScrapedTile = Boolean(filename && /^card_scraped_\d+\.(png|jpg|jpeg|webp)$/i.test(filename));
  const resolvedImageUrl = (isScrapedTile && (!rawImg || rawImg.startsWith('/banners/')))
    ? `/api/banners/promo-card-image/${filename}${vQuery}`
    : rawImg;

  const fallbackUrl = card.fallbackUrl || (filename
    ? `https://raw.githubusercontent.com/bmvavinash/DealsOptimised/main/frontend/public/banners/${filename}${vQuery}`
    : undefined);

  return {
    ...card,
    imageUrl: resolvedImageUrl,
    ...(fallbackUrl ? { fallbackUrl } : {})
  };
}

/**
 * GET /api/banners/promo-card-image/:filename
 * Serves the latest scraped promotional tile image from local disk (if fresher),
 * in-memory cache, or Firebase RTDB (/amazon_promo_cards_images/<key>).
 */
router.get('/promo-card-image/:filename', async (req, res) => {
  try {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || !/^[a-zA-Z0-9_.-]+\.(png|jpe?g|webp|gif)$/i.test(filename)) {
      return res.status(400).json({ success: false, error: 'Invalid image filename' });
    }

    const safeKey = sanitizePromoImageKey(filename);
    const localFilePath = path.join(__dirname, '../../../frontend/public/banners', filename);
    const requestedVersion = String(req.query.v || '');

    // Check Firebase RTDB or memory cache first if versioned / in cloud
    let cached = promoImageMemoryCache.get(safeKey);
    if (!cached || (requestedVersion && cached.version !== requestedVersion) || (Date.now() - cached.fetchedAt > 5 * 60 * 1000)) {
      if (admin.apps.length > 0) {
        try {
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Firebase timeout')), 3000));
          const snap = await Promise.race([
            admin.database().ref(`amazon_promo_cards_images/${safeKey}`).once('value'),
            timeoutPromise
          ]);
          const val = snap ? snap.val() : null;
          if (val && val.data) {
            cached = {
              buf: Buffer.from(val.data, 'base64'),
              contentType: val.contentType || 'image/png',
              version: String(val.version || ''),
              updatedAtMs: val.updatedAt ? new Date(val.updatedAt).getTime() : 0,
              fetchedAt: Date.now()
            };
            promoImageMemoryCache.set(safeKey, cached);
          }
        } catch (fbErr) {
          logger.debug('Firebase promo image read skipped:', { filename, error: fbErr.message });
        }
      }
    }

    // Compare local disk mtime vs Firebase updatedAt so whichever scraped more recently wins
    let diskStat = null;
    try {
      if (fs.existsSync(localFilePath)) {
        diskStat = fs.statSync(localFilePath);
      }
    } catch {}

    if (cached && cached.buf && (!diskStat || (cached.updatedAtMs && cached.updatedAtMs >= diskStat.mtimeMs - 5000))) {
      res.set('Content-Type', cached.contentType || 'image/png');
      res.set('Cache-Control', 'public, max-age=300');
      return res.send(cached.buf);
    }

    if (diskStat) {
      res.set('Cache-Control', 'public, max-age=300');
      return res.sendFile(localFilePath);
    }

    if (cached && cached.buf) {
      res.set('Content-Type', cached.contentType || 'image/png');
      res.set('Cache-Control', 'public, max-age=300');
      return res.send(cached.buf);
    }

    return res.status(404).json({ success: false, error: 'Promo card image not found' });
  } catch (err) {
    logger.error('Error serving promo card image', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/promo-cards', async (req, res) => {
  try {
    const includeExpired = req.query.includeExpired === 'true' || req.query.all === 'true';
    const { cards, source } = await getPromoCardsFromStore();

    const cleanCards = applyPlatformTimedSlotRules(deduplicatePromoCards(cards), { 
      filterForDisplay: !includeExpired 
    }).map(normalizePromoCardUrls);

    res.json({ 
      success: true, 
      count: cleanCards.length, 
      total: cards.length,
      data: cleanCards, 
      source 
    });
  } catch (error) {
    logger.error('Error getting promo cards', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/banners/promo-cards/scrape
 * Triggers automated scraping of Amazon promotional cards in background
 */
router.post('/promo-cards/scrape', async (req, res) => {
  try {
    const { scrapeAmazonPromoCards } = require('../../../scripts/scrapeAmazonPromoCards');
    scrapeAmazonPromoCards()
      .then(cards => logger.info(`Scraped ${cards.length} promo cards in background`))
      .catch(err => logger.error('Background promo card scrape error', { error: err.message }));

    res.json({ success: true, message: 'Amazon promotional card scraping started in background' });
  } catch (error) {
    logger.error('Error starting promo card scrape', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Handler for setting, updating, or clearing timer on a promotional tile
 */
async function handleSetPromoCardTimer(req, res) {
  try {
    const cardId = req.params.id;
    const { expiresAt, durationMinutes, showCountdown, action } = req.body;
    const { cards } = await getPromoCardsFromStore();

    const cardIndex = cards.findIndex(c => c.id === cardId);
    if (cardIndex === -1) {
      return res.status(404).json({ success: false, error: `Promo card with id '${cardId}' not found` });
    }

    const card = cards[cardIndex];
    const now = Date.now();

    if (action === 'expire') {
      // Immediately expire and hide the card
      card.isActive = false;
      card.isExpired = true;
      card.isCompleted = true;
      card.expiresAt = new Date().toISOString();
      card.disabledReason = 'Manually expired by admin';
    } else if (action === 'clear' || expiresAt === null) {
      // Clear timer and keep card permanently active
      delete card.expiresAt;
      delete card.remainingMs;
      delete card.disabledReason;
      card.isActive = true;
      card.isExpired = false;
      card.isCompleted = false;
    } else if (durationMinutes && Number(durationMinutes) > 0) {
      // Set expiration relative to now (e.g. 60 minutes)
      const expireTime = new Date(now + Number(durationMinutes) * 60 * 1000);
      card.expiresAt = expireTime.toISOString();
      card.isActive = true;
      card.isExpired = false;
      card.isCompleted = false;
      delete card.disabledReason;
    } else if (expiresAt) {
      // Set specific absolute ISO expiration
      const parsedExpires = new Date(expiresAt);
      if (isNaN(parsedExpires.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid expiresAt date string' });
      }
      card.expiresAt = parsedExpires.toISOString();
      if (parsedExpires.getTime() > now) {
        card.isActive = true;
        card.isExpired = false;
        card.isCompleted = false;
        delete card.disabledReason;
      } else {
        card.isActive = false;
        card.isExpired = true;
        card.disabledReason = 'Timer expired';
      }
    }

    
    if (startsAt !== undefined) {
      if (startsAt) {
        const parsedStarts = new Date(startsAt);
        if (!isNaN(parsedStarts.getTime())) {
          card.startsAt = parsedStarts.toISOString();
          card.startTime = card.startsAt;
        }
      } else {
        delete card.startsAt;
        delete card.startTime;
      }
    }

    if (dailyWindow !== undefined) {
      if (dailyWindow && dailyWindow.enabled) {
        card.dailyWindow = {
          enabled: true,
          startHour: Number(dailyWindow.startHour ?? 20),
          endHour: Number(dailyWindow.endHour ?? 24),
          label: dailyWindow.label || `${dailyWindow.startHour || 20}:00 - ${dailyWindow.endHour || 24}:00 IST`
        };
      } else {
        delete card.dailyWindow;
      }
    }

    if (title !== undefined) card.title = String(title).trim();
    if (priceBadge !== undefined) card.priceBadge = String(priceBadge).trim();
    if (tagline !== undefined) card.tagline = String(tagline).trim();
    if (clickRedirectUrl !== undefined) card.clickRedirectUrl = String(clickRedirectUrl).trim();

    if (showCountdown !== undefined) {
      card.showCountdown = Boolean(showCountdown);
    }
    card.lastUpdated = new Date().toISOString();

    await savePromoCardsToStore(cards);

    res.json({
      success: true,
      message: `Timer updated for card #${cardId}`,
      data: card
    });
  } catch (error) {
    logger.error('Error setting promo card timer', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
}

/**
 * PUT & POST /api/banners/promo-cards/:id/timer
 * Set, extend, or clear countdown expiration timer on a promo card
 */

/**
 * PUT /api/banners/promo-cards/:id
 * Update promo card details (title, priceBadge, tagline, clickRedirectUrl, imageUrl, isActive)
 */
router.put('/promo-cards/:id', async (req, res) => {
  try {
    const cardId = req.params.id;
    const { cards } = await getPromoCardsFromStore();
    const cardIndex = cards.findIndex(c => c.id === cardId);
    if (cardIndex === -1) {
      return res.status(404).json({ success: false, error: `Promo card with id '${cardId}' not found` });
    }

    const card = cards[cardIndex];
    const allowedFields = ['title', 'priceBadge', 'tagline', 'imageUrl', 'clickRedirectUrl', 'category', 'platform', 'isActive', 'order', 'dailyWindow', 'startsAt', 'expiresAt', 'showCountdown'];
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        card[field] = req.body[field];
      }
    }
    card.lastUpdated = new Date().toISOString();
    await savePromoCardsToStore(cards);

    res.json({ success: true, message: `Promo card #${cardId} updated`, data: card });
  } catch (error) {
    logger.error('Error updating promo card', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/promo-cards/:id/timer', handleSetPromoCardTimer);
router.post('/promo-cards/:id/timer', handleSetPromoCardTimer);

/**
 * POST /api/banners/promo-cards/:id/toggle
 * Quickly toggle promo card active / inactive status
 */
router.post('/promo-cards/:id/toggle', async (req, res) => {
  try {
    const cardId = req.params.id;
    const { cards } = await getPromoCardsFromStore();

    const cardIndex = cards.findIndex(c => c.id === cardId);
    if (cardIndex === -1) {
      return res.status(404).json({ success: false, error: `Promo card with id '${cardId}' not found` });
    }

    const card = cards[cardIndex];
    card.isActive = !card.isActive;
    if (!card.isActive) {
      card.isCompleted = true;
      card.isExpired = true;
      card.disabledReason = 'Manually toggled inactive';
    } else {
      card.isCompleted = false;
      card.isExpired = false;
      delete card.disabledReason;
    }
    card.lastUpdated = new Date().toISOString();

    await savePromoCardsToStore(cards);

    res.json({
      success: true,
      message: `Promo card #${cardId} is now ${card.isActive ? 'Active' : 'Inactive'}`,
      data: card
    });
  } catch (error) {
    logger.error('Error toggling promo card status', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/banners/config
 * Update live banner config (enable/disable caching)
 */
router.post('/config', async (req, res, next) => {
  try {
    const { useCache } = req.body;
    if (useCache === undefined) {
      return res.status(400).json({ success: false, error: 'useCache field is required' });
    }
    
    const result = await bannerDB.updateBannerConfig({ useCache: useCache === true });
    if (result.status === 200) {
      logger.info(`Banner caching config updated live to: ${useCache}`);
      res.json({ success: true, message: `Caching config updated to ${useCache}` });
    } else {
      res.status(result.status || 500).json({ success: false, error: result.message });
    }
  } catch (error) {
    logger.error('Error updating banner config', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/banners/source/toggle
 * Toggle banner source between test-banners.json and production
 */
router.post('/source/toggle', (req, res) => {
  const previousSource = bannerSource;
  bannerSource = bannerSource === 'test-banners' ? 'production' : 'test-banners';
  
  logger.info(`Banner source toggled from ${previousSource} to ${bannerSource}`);
  
  res.json({
    success: true,
    message: `Switched from ${previousSource} to ${bannerSource}`,
    data: {
      previous: previousSource,
      current: bannerSource
    }
  });
});

/**
 * POST /api/banners/source/set
 * Set banner source explicitly
 * Body: { source: "test-banners" | "production" }
 */
router.post('/source/set', (req, res) => {
  const { source } = req.body;
  
  if (!source || !['test-banners', 'production'].includes(source)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid source. Must be "test-banners" or "production"'
    });
  }
  
  const previousSource = bannerSource;
  bannerSource = source;
  
  logger.info(`Banner source set to ${source}`);
  
  res.json({
    success: true,
    message: `Source set to ${source}`,
    data: {
      previous: previousSource,
      current: bannerSource
    }
  });
});

/**
 * POST /api/banners/trigger
 * Trigger fetching banners from configured source
 * Returns banner details after fetching
 */
router.post('/trigger', async (req, res, next) => {
  try {
    logger.info(`Triggering banner fetch from ${bannerSource}`);
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const result = await bannerDbInstance.getAllBanners ? 
      await bannerDbInstance.getAllBanners() : 
      await bannerDbInstance.getAllTestBanners();
    
    if (result.status !== 200) {
      return res.status(result.status || 500).json({
        success: false,
        error: result.message || 'Error fetching banners',
        source: bannerSource
      });
    }
    
    const banners = result.data || {};
    const bannerArray = Object.entries(banners).map(([id, data]) => ({
      id,
      ...data
    }));

    const { unique, duplicates } = dedupeBannerArray(bannerArray);

    // Clean duplicates from test-banners store when possible
    if (bannerSource === 'test-banners' && duplicates.length > 0) {
      const duplicateIds = duplicates.map(b => b.id).filter(Boolean);
      if (duplicateIds.length > 0 && typeof testBannerDB.bulkDeleteTestBanners === 'function') {
        testBannerDB.bulkDeleteTestBanners(duplicateIds)
          .then(result => logger.info('Removed duplicate test banners', { removed: result.deleted, ids: duplicateIds }))
          .catch(err => logger.warn('Failed to remove duplicate test banners', { error: err.message }));
      }
    }
    
    // Calculate statistics
    const stats = {
      total: unique.length,
      active: unique.filter(b => b && b.isActive).length,
      inactive: unique.filter(b => b && !b.isActive).length,
      byPlatform: {},
      byCategory: {}
    };
    
    unique.forEach(banner => {
      if (banner && banner.platform) {
        stats.byPlatform[banner.platform] = (stats.byPlatform[banner.platform] || 0) + 1;
      }
      if (banner && banner.category) {
        stats.byCategory[banner.category] = (stats.byCategory[banner.category] || 0) + 1;
      }
    });
    
    // Server-side filtering to optimize RAM consumption (0.12 MB constraint)
    let processedBanners = [...unique];
    const filterPlatform = req.body.platform || req.query.platform;
    const filterActiveOnly = req.body.activeOnly !== undefined ? 
      (req.body.activeOnly === true || req.body.activeOnly === 'true') : 
      (req.query.activeOnly === 'true');
    
    if (filterActiveOnly) {
      processedBanners = processedBanners.filter(b => b && b.isActive === true);
    }
    if (filterPlatform && filterPlatform !== 'all') {
      processedBanners = processedBanners.filter(b => b && b.platform?.toLowerCase() === filterPlatform.toLowerCase());
    }

    // Server-side sorting: active first, then newest first (descending)
    sortBannersDescending(processedBanners);
    
    logger.info(`Banner trigger completed. Source: ${bannerSource}, Total: ${unique.length}, Filtered: ${processedBanners.length}, DuplicatesRemoved: ${duplicates.length}`);
    
    res.json({
      success: true,
      source: bannerSource,
      data: {
        banners: processedBanners,
        stats: stats,
        triggeredAt: new Date().toISOString(),
        dedupe: {
          removed: duplicates.length,
          duplicateIds: duplicates.map(b => b.id)
        }
      }
    });
  } catch (error) {
    logger.error('Error triggering banners', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * GET /api/banners/stats
 * Get banner statistics
 * NOTE: Must be defined BEFORE /:id route to avoid route conflict
 */
router.get('/stats', async (req, res, next) => {
  try {
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const result = await (bannerDbInstance.getAllBanners ? 
      bannerDbInstance.getAllBanners() : 
      bannerDbInstance.getAllTestBanners());
    
    if (result.status !== 200) {
      return res.status(result.status || 500).json({
        success: false,
        error: result.message || 'Error fetching banner statistics'
      });
    }
    
    const banners = result.data || {};
  const bannerArray = Object.values(banners);
  const { unique, duplicates } = dedupeBannerArray(bannerArray);
    
    const stats = {
    total: unique.length,
    active: unique.filter(b => b && b.isActive).length,
    inactive: unique.filter(b => b && !b.isActive).length,
      byPlatform: {},
    byCategory: {},
    source: bannerSource
    };
    
    // Calculate by platform
  unique.forEach(banner => {
      if (banner && banner.platform) {
        stats.byPlatform[banner.platform] = (stats.byPlatform[banner.platform] || 0) + 1;
      }
      if (banner && banner.category) {
        stats.byCategory[banner.category] = (stats.byCategory[banner.category] || 0) + 1;
      }
    });
    
    res.json({ 
      success: true, 
    data: {
      ...stats,
      duplicatesRemoved: duplicates.length
    } 
    });
  } catch (error) {
    logger.error('Error getting banner stats', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * GET /api/banners
 * Get all banners with optional filters
 * Query params: platform, activeOnly, source
 */

router.get('/with-deals', async (req, res, next) => {
  try {
    const { productDealsDB } = require('../../../database/firebaseDB/productDealsDB');
    
    // Get active banners
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const result = bannerDbInstance.getActiveBanners ? 
      await bannerDbInstance.getActiveBanners() : 
      await bannerDbInstance.getActiveTestBanners();

    if (result.status !== 200) {
      return res.status(result.status).json(result);
    }

    // Get all deals
    const dealsResult = await productDealsDB.getAllProductDeals();
    const allDeals = dealsResult.status === 200 && dealsResult.data ? dealsResult.data : {};
    
    // Process banners and attach deals
    const enrichedBanners = Object.entries(result.data || {}).map(([id, banner]) => {
      let carouselDeals = [];
      const config = banner.carouselConfig;
      
      if (config && config.type && config.type !== 'none' && config.value) {
        const valLower = config.value.toLowerCase();
        carouselDeals = Object.entries(allDeals)
          .map(([dealId, deal]) => ({ ...deal, id: dealId }))
          .filter(deal => {
            if (config.type === 'category' && deal.category) {
              return deal.category.toLowerCase().includes(valLower);
            }
            if (config.type === 'platform' && deal.storeType) {
              return deal.storeType.toLowerCase() === valLower;
            }
            if (config.type === 'search' && deal.title) {
              return deal.title.toLowerCase().includes(valLower);
            }
            return false;
          })
          .slice(0, 10); // Limit to 10 deals for the carousel
      }
      
      return {
        ...banner,
        id,
        carouselDeals
      };
    });

    return res.json({
      success: true,
      data: enrichedBanners
    });
  } catch (error) {
    logger.error('Error fetching banners with deals', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});


router.get('/', async (req, res, next) => {
  try {
    const { platform, activeOnly, source } = req.query;
    
    // Allow overriding source in query
    const currentSource = source || bannerSource;
    const bannerDbInstance = currentSource === 'test-banners' ? testBannerDB : bannerDB;
    
    let result;
    
    if (platform) {
      result = bannerDbInstance.getBannersByPlatform ? 
        await bannerDbInstance.getBannersByPlatform(platform) :
        await bannerDbInstance.getTestBannersByPlatform(platform);
    } else if (activeOnly === 'true') {
      result = bannerDbInstance.getActiveBanners ? 
        await bannerDbInstance.getActiveBanners() :
        await bannerDbInstance.getActiveTestBanners();
    } else {
      result = bannerDbInstance.getAllBanners ? 
        await bannerDbInstance.getAllBanners() :
        await bannerDbInstance.getAllTestBanners();
    }
    
    if (result.status === 200) {
      const rawData = result.data || {};
      const bannerArray = Array.isArray(rawData) ? rawData : Object.entries(rawData).map(([id, data]) => ({ id, ...data }));
      const { unique, duplicates } = dedupeBannerArray(bannerArray);
      
      // Server-side filtering to optimize RAM consumption (0.12 MB constraint)
      let processedBanners = [...unique];
      if (activeOnly === 'true' || activeOnly === true) {
        processedBanners = processedBanners.filter(b => b && b.isActive === true && (!b.expirationTimestamp || Number(b.expirationTimestamp) > Date.now()));
      }
      if (platform && platform !== 'all') {
        processedBanners = processedBanners.filter(b => b && b.platform?.toLowerCase() === platform.toLowerCase());
      }

      // Server-side sorting: active first, then newest first (descending)
      sortBannersDescending(processedBanners);

      const normalized = processedBanners.reduce((acc, banner) => {
        acc[banner.id] = banner;
        return acc;
      }, {});

      res.json({ 
        success: true, 
        data: normalized,
        source: currentSource,
        dedupe: {
          removed: duplicates.length,
          duplicateIds: duplicates.map(b => b.id)
        }
      });
    } else {
      res.status(result.status || 500).json({ 
        success: false, 
        error: result.message || 'Error fetching banners' 
      });
    }
  } catch (error) {
    logger.error('Error getting banners', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/:id/toggle-active
 * Toggle banner active status
 */
router.post('/:id/toggle-active', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // First get current banner status
    const getBannerResult = bannerDbInstance.getBanner ? 
      await bannerDbInstance.getBanner(bannerId) :
      await bannerDbInstance.getTestBanner(bannerId);
    
    if (getBannerResult.status !== 200) {
      return res.status(404).json({
        success: false,
        error: 'Banner not found'
      });
    }
    
    const currentBanner = getBannerResult.data;
    const newStatus = !currentBanner.isActive;
    
    // Update the banner
    const updateResult = bannerDbInstance.storeBanner ? 
      await bannerDbInstance.storeBanner({
        ...currentBanner,
        id: bannerId,
        isActive: newStatus,
        updateTimestamp: new Date().toISOString()
      }) :
      await bannerDbInstance.storeTestBanner({
        ...currentBanner,
        id: bannerId,
        isActive: newStatus,
        updateTimestamp: new Date().toISOString()
      });
    
    if (updateResult.status === 200 || updateResult.status === 201) {
      logger.info(`Banner ${bannerId} active status toggled to ${newStatus}`);
      res.json({
        success: true,
        message: `Banner ${newStatus ? 'activated' : 'deactivated'}`,
        data: {
          bannerId,
          isActive: newStatus,
          previousStatus: currentBanner.isActive
        }
      });
    } else {
      res.status(updateResult.status || 500).json({
        success: false,
        error: updateResult.message || 'Failed to toggle banner status'
      });
    }
  } catch (error) {
    logger.error('Error toggling banner status', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/:id/mark-product-image
 * Mark/unmark a banner as a product image
 * Body: { isProductImage: true | false }
 */
router.post('/:id/mark-product-image', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const { isProductImage } = req.body;
    
    if (typeof isProductImage !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'isProductImage must be a boolean'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // First get current banner
    const getBannerResult = bannerDbInstance.getBanner ? 
      await bannerDbInstance.getBanner(bannerId) :
      await bannerDbInstance.getTestBanner(bannerId);
    
    if (getBannerResult.status !== 200) {
      return res.status(404).json({
        success: false,
        error: 'Banner not found'
      });
    }
    
    const currentBanner = getBannerResult.data;
    
    // Update the banner
    const updateResult = bannerDbInstance.storeBanner ? 
      await bannerDbInstance.storeBanner({
        ...currentBanner,
        id: bannerId,
        isProductImage: isProductImage,
        updateTimestamp: new Date().toISOString()
      }) :
      await bannerDbInstance.storeTestBanner({
        ...currentBanner,
        id: bannerId,
        isProductImage: isProductImage,
        updateTimestamp: new Date().toISOString()
      });
    
    if (updateResult.status === 200 || updateResult.status === 201) {
      logger.info(`Banner ${bannerId} marked as ${isProductImage ? 'product image' : 'not product image'}`);
      res.json({
        success: true,
        message: `Banner ${isProductImage ? 'marked as product image' : 'unmarked as product image'}`,
        data: {
          bannerId,
          isProductImage: isProductImage
        }
      });
    } else {
      res.status(updateResult.status || 500).json({
        success: false,
        error: updateResult.message || 'Failed to mark banner'
      });
    }
  } catch (error) {
    logger.error('Error marking banner as product image', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/bulk-mark-product-image
 * Mark/unmark multiple banners as product images
 * Body: { bannerIds: string[], isProductImage: true | false }
 */
router.post('/bulk-mark-product-image', async (req, res, next) => {
  try {
    const { bannerIds, isProductImage } = req.body;
    
    if (!Array.isArray(bannerIds) || bannerIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'bannerIds must be a non-empty array'
      });
    }
    
    if (typeof isProductImage !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'isProductImage must be a boolean'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const results = [];
    let successCount = 0;
    let errorCount = 0;
    
    for (const bannerId of bannerIds) {
      try {
        // Get current banner
        const getBannerResult = bannerDbInstance.getBanner ? 
          await bannerDbInstance.getBanner(bannerId) :
          await bannerDbInstance.getTestBanner(bannerId);
        
        if (getBannerResult.status !== 200) {
          errorCount++;
          results.push({ bannerId, success: false, error: 'Banner not found' });
          continue;
        }
        
        const currentBanner = getBannerResult.data;
        
        // Update the banner
        const updateResult = bannerDbInstance.storeBanner ? 
          await bannerDbInstance.storeBanner({
            ...currentBanner,
            id: bannerId,
            isProductImage: isProductImage,
            updateTimestamp: new Date().toISOString()
          }) :
          await bannerDbInstance.storeTestBanner({
            ...currentBanner,
            id: bannerId,
            isProductImage: isProductImage,
            updateTimestamp: new Date().toISOString()
          });
        
        if (updateResult.status === 200 || updateResult.status === 201) {
          successCount++;
          results.push({ bannerId, success: true });
        } else {
          errorCount++;
          results.push({ bannerId, success: false, error: updateResult.message });
        }
      } catch (error) {
        errorCount++;
        results.push({ bannerId, success: false, error: error.message });
      }
    }
    
    logger.info(`Bulk marked ${successCount} banners as ${isProductImage ? 'product images' : 'not product images'}`);
    res.json({
      success: true,
      message: `Marked ${successCount} banner(s) as ${isProductImage ? 'product images' : 'not product images'}`,
      data: {
        total: bannerIds.length,
        success: successCount,
        errors: errorCount,
        results: results
      }
    });
  } catch (error) {
    logger.error('Error bulk marking banners as product images', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/:id/set-active
 * Set banner active status explicitly
 * Body: { isActive: true | false }
 */
router.post('/:id/set-active', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const { isActive } = req.body;
    
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: 'isActive must be a boolean'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // First get current banner
    const getBannerResult = bannerDbInstance.getBanner ? 
      await bannerDbInstance.getBanner(bannerId) :
      await bannerDbInstance.getTestBanner(bannerId);
    
    if (getBannerResult.status !== 200) {
      return res.status(404).json({
        success: false,
        error: 'Banner not found'
      });
    }
    
    const currentBanner = getBannerResult.data;
    
    // Update the banner
    const updateResult = bannerDbInstance.storeBanner ? 
      await bannerDbInstance.storeBanner({
        ...currentBanner,
        id: bannerId,
        isActive,
        updateTimestamp: new Date().toISOString()
      }) :
      await bannerDbInstance.storeTestBanner({
        ...currentBanner,
        id: bannerId,
        isActive,
        updateTimestamp: new Date().toISOString()
      });
    
    if (updateResult.status === 200 || updateResult.status === 201) {
      logger.info(`Banner ${bannerId} active status set to ${isActive}`);
      res.json({
        success: true,
        message: `Banner ${isActive ? 'activated' : 'deactivated'}`,
        data: {
          bannerId,
          isActive,
          previousStatus: currentBanner.isActive
        }
      });
    } else {
      res.status(updateResult.status || 500).json({
        success: false,
        error: updateResult.message || 'Failed to set banner status'
      });
    }
  } catch (error) {
    logger.error('Error setting banner status', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/extract-all
 * Extract banners from all stores/platforms and store them in DB
 * All banners will be stored with isActive: false (visibility off)
 * Returns extraction results with counts
 */
router.post('/extract-all', async (req, res, next) => {
  try {
    logger.info(`Starting banner extraction from all stores via improved script (source: ${bannerSource})`);
    
    const { exec } = require('child_process');
    const util = require('util');
    const execPromise = util.promisify(exec);
    
    // Spawn the improved script that handles extraction and DB storage internally
    const { stdout, stderr } = await execPromise('node scripts/runImprovedBannerExtraction.js --enable-db');
    logger.info(`Improved banner extraction output:\n${stdout}`);
    if (stderr) logger.warn(`Improved banner extraction stderr:\n${stderr}`);

    res.json({
      success: true,
      source: bannerSource,
      data: {
        extracted: -1, // The script saves directly to the DB, so we return generic counts.
        stored: -1,
        duplicates: -1,
        productImagesFiltered: 0,
        errors: 0,
        allInactive: true,
        extractedAt: new Date().toISOString()
      }
    });
  } catch (error) {
    logger.error('Error extracting banners from all stores', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to extract banners from all stores'
    });
  }
});

/**
 * PUT /api/banners/:id
 * Update banner details
 */
router.put('/:id', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // First get current banner
    const currentBannerResult = bannerDbInstance.getBanner ? 
      await bannerDbInstance.getBanner(bannerId) :
      await bannerDbInstance.getTestBanner(bannerId);
      
    if (currentBannerResult.status !== 200 || !currentBannerResult.data) {
      return res.status(404).json({ success: false, error: 'Banner not found' });
    }
    
    const bannerData = currentBannerResult.data;
    
    // Update fields from body
    const updates = req.body;
    if (updates.title !== undefined) bannerData.title = updates.title;
    if (updates.description !== undefined) bannerData.description = updates.description;
    if (updates.platform !== undefined) bannerData.platform = updates.platform;
    if (updates.category !== undefined) bannerData.category = updates.category;
      if (updates.subcategory !== undefined) bannerData.subcategory = updates.subcategory;
    if (updates.url !== undefined) bannerData.url = updates.url;
    if (updates.clickRedirectUrl !== undefined) bannerData.clickRedirectUrl = updates.clickRedirectUrl;
    if (updates.priority !== undefined) bannerData.priority = updates.priority;
    
    // Save updated banner
    const result = bannerDbInstance.storeBanner ? 
      await bannerDbInstance.storeBanner(bannerData) :
      await bannerDbInstance.storeTestBanner(bannerData);
      
    if (result.status === 200) {
      res.json({ success: true, data: result.data });
    } else {
      res.status(result.status || 500).json({ success: false, error: result.message || 'Failed to update banner' });
    }
  } catch (error) {
    logger.error('Error updating banner', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * DELETE /api/banners/:id
 * Delete a specific banner by ID
 */
router.delete('/:id', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    const deleteResult = bannerDbInstance.deleteBanner ? 
      await bannerDbInstance.deleteBanner(bannerId) :
      await bannerDbInstance.deleteTestBanner(bannerId);
    
    if (deleteResult.status === 200) {
      logger.info(`Banner ${bannerId} deleted successfully`);
      res.json({
        success: true,
        message: 'Banner deleted successfully',
        data: {
          bannerId,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete banner'
      });
    }
  } catch (error) {
    logger.error('Error deleting banner', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/bulk-delete
 * Delete multiple banners by IDs
 * Body: { bannerIds: string[] }
 */
router.post('/bulk-delete', async (req, res, next) => {
  try {
    const { bannerIds } = req.body;
    
    if (!Array.isArray(bannerIds) || bannerIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'bannerIds must be a non-empty array'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    const deleteResult = bannerDbInstance.bulkDeleteBanners ? 
      await bannerDbInstance.bulkDeleteBanners(bannerIds) :
      await bannerDbInstance.bulkDeleteTestBanners(bannerIds);
    
    if (deleteResult.status === 200) {
      logger.info(`Bulk deleted ${bannerIds.length} banners`);
      res.json({
        success: true,
        message: deleteResult.message || 'Banners deleted successfully',
        data: {
          deletedCount: deleteResult.deleted || bannerIds.length,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete banners'
      });
    }
  } catch (error) {
    logger.error('Error bulk deleting banners', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/delete-by-keyword
 * Delete all banners containing specific keywords
 * Body: { keywords: string[] }
 */
router.post('/delete-by-keyword', async (req, res, next) => {
  try {
    const { keywords } = req.body;
    
    if (!Array.isArray(keywords) || keywords.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'keywords must be a non-empty array'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // Get all banners
    const getAllResult = bannerDbInstance.getAllBanners ? 
      await bannerDbInstance.getAllBanners() :
      await bannerDbInstance.getAllTestBanners();
    
    if (getAllResult.status !== 200) {
      return res.status(getAllResult.status || 500).json({
        success: false,
        error: getAllResult.message || 'Failed to fetch banners'
      });
    }
    
    const allBanners = getAllResult.data || {};
    const bannersToDelete = [];
    
    // Find banners matching keywords
    for (const [bannerId, bannerData] of Object.entries(allBanners)) {
      const searchText = [
        bannerData.title || '',
        bannerData.description || '',
        bannerData.category || '',
        bannerData.platform || '',
        bannerData.url || ''
      ].join(' ').toLowerCase();
      
      // Check if any keyword matches
      const matches = keywords.some(keyword => 
        searchText.includes(keyword.toLowerCase())
      );
      
      if (matches) {
        bannersToDelete.push(bannerId);
      }
    }
    
    if (bannersToDelete.length === 0) {
      return res.json({
        success: true,
        message: 'No banners found matching the keywords',
        data: {
          deletedCount: 0,
          keywords: keywords
        }
      });
    }
    
    // Delete matching banners
    const deleteResult = bannerDbInstance.bulkDeleteBanners ? 
      await bannerDbInstance.bulkDeleteBanners(bannersToDelete) :
      await bannerDbInstance.bulkDeleteTestBanners(bannersToDelete);
    
    if (deleteResult.status === 200) {
      logger.info(`Deleted ${bannersToDelete.length} banners matching keywords: ${keywords.join(', ')}`);
      res.json({
        success: true,
        message: `Deleted ${bannersToDelete.length} banner(s) matching keywords`,
        data: {
          deletedCount: deleteResult.deleted || bannersToDelete.length,
          keywords: keywords,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete banners'
      });
    }
  } catch (error) {
    logger.error('Error deleting banners by keyword', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/delete-duplicates
 * Find and delete duplicate banners based on URL (image URL or clickRedirectUrl)
 * Keeps the first occurrence (oldest by creationTimestamp)
 * NOTE: This route must be defined BEFORE any /:id routes to avoid route conflicts
 */
router.post('/delete-duplicates', async (req, res, next) => {
  try {
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // Get all banners
    const getAllResult = bannerDbInstance.getAllBanners ? 
      await bannerDbInstance.getAllBanners() :
      await bannerDbInstance.getAllTestBanners();
    
    if (getAllResult.status !== 200) {
      return res.status(getAllResult.status || 500).json({
        success: false,
        error: getAllResult.message || 'Error fetching banners'
      });
    }
    
    const banners = getAllResult.data || {};
    const bannerArray = Object.entries(banners).map(([id, data]) => ({
      id,
      ...data
    }));
    
    // Find duplicates using URL-based key
    const urlMap = new Map(); // url -> array of banners with that URL
    bannerArray.forEach(banner => {
      const key = buildBannerKey(banner);
      if (key && !key.startsWith('id:')) { // Only process URL-based keys
        if (!urlMap.has(key)) {
          urlMap.set(key, []);
        }
        urlMap.get(key).push(banner);
      }
    });
    
    // Find duplicates (URLs with more than one banner)
    const duplicatesToDelete = [];
    urlMap.forEach((bannersWithSameUrl, urlKey) => {
      if (bannersWithSameUrl.length > 1) {
        // Priority: Active banners first! Then newest timestamp
        bannersWithSameUrl.sort((a, b) => {
          if (a.isActive && !b.isActive) return -1;
          if (!a.isActive && b.isActive) return 1;
          const timeA = a.updateTimestamp || a.creationTimestamp || '';
          const timeB = b.updateTimestamp || b.creationTimestamp || '';
          return timeB.localeCompare(timeA);
        });
        
        // Mark all except the first one for deletion
        for (let i = 1; i < bannersWithSameUrl.length; i++) {
          duplicatesToDelete.push(bannersWithSameUrl[i].id);
        }
      }
    });
    
    if (duplicatesToDelete.length === 0) {
      return res.json({
        success: true,
        message: 'No duplicate banners found',
        data: {
          deletedCount: 0,
          duplicatesFound: 0
        }
      });
    }
    
    // Delete duplicates
    const deleteResult = bannerDbInstance.bulkDeleteBanners ? 
      await bannerDbInstance.bulkDeleteBanners(duplicatesToDelete) :
      await bannerDbInstance.bulkDeleteTestBanners(duplicatesToDelete);
    
    if (deleteResult.status === 200) {
      logger.info(`Deleted ${duplicatesToDelete.length} duplicate banners`);
      res.json({
        success: true,
        message: `Deleted ${duplicatesToDelete.length} duplicate banner(s)`,
        data: {
          deletedCount: deleteResult.deleted || duplicatesToDelete.length,
          duplicatesFound: duplicatesToDelete.length,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete duplicates'
      });
    }
  } catch (error) {
    logger.error('Error deleting duplicate banners', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/delete-product-images
 * Delete all banners that are likely product images
 */
router.post('/delete-product-images', async (req, res, next) => {
  try {
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // Get all banners
    const getAllResult = bannerDbInstance.getAllBanners ? 
      await bannerDbInstance.getAllBanners() :
      await bannerDbInstance.getAllTestBanners();
    
    if (getAllResult.status !== 200) {
      return res.status(getAllResult.status || 500).json({
        success: false,
        error: getAllResult.message || 'Failed to fetch banners'
      });
    }
    
    const allBanners = getAllResult.data || {};
    const bannersToDelete = [];
    
    // Product image patterns
    const productImagePatterns = [
      '/images/i/', '/images/g/', '._ac_', '/media/images/', // Amazon
      '/images/', '/product/', // Myntra/Ajio
      '/medias/', // Ajio
      '/150x150', '/200x200', '/250x250', '/300x300', // Small images
      'w=150', 'h=150', 'w=200', 'h=200', // Size parameters
      'thumbnail', 'thumb', 'small' // Thumbnail indicators
    ];
    
    // Product keywords
    const productKeywords = [
      'product', 'item', 'buy now', 'add to cart', 'price', '₹', 'rs.',
      'mobile', 'phone', 'laptop', 'watch', 'shirt', 'shoes', 'bag',
      'men', 'women', 'boys', 'girls', 'dress', 'jeans', 'buy', 'add to bag'
    ];
    
    // Find banners that match product image patterns
    for (const [bannerId, bannerData] of Object.entries(allBanners)) {
      const imageUrl = (bannerData.url || '').toLowerCase();
      const altText = (bannerData.title || bannerData.description || bannerData.alt || '').toLowerCase();
      
      // Check if URL matches product image patterns
      const matchesUrlPattern = productImagePatterns.some(pattern => imageUrl.includes(pattern));
      
      // Check if alt text contains product keywords
      const matchesKeywords = productKeywords.some(keyword => altText.includes(keyword));
      
      // If both URL pattern and keywords match, it's likely a product image
      if (matchesUrlPattern && matchesKeywords) {
        bannersToDelete.push(bannerId);
        continue;
      }
      
      // Also check for small square images (common product image format)
      if (imageUrl.includes('/150x150') || imageUrl.includes('/200x200') || 
          imageUrl.includes('/250x250') || imageUrl.includes('/300x300')) {
        if (matchesKeywords || altText.includes('product') || altText.includes('item')) {
          bannersToDelete.push(bannerId);
        }
      }
    }
    
    if (bannersToDelete.length === 0) {
      return res.json({
        success: true,
        message: 'No product images found',
        data: {
          deletedCount: 0
        }
      });
    }
    
    // Delete matching banners
    const deleteResult = bannerDbInstance.bulkDeleteBanners ? 
      await bannerDbInstance.bulkDeleteBanners(bannersToDelete) :
      await bannerDbInstance.bulkDeleteTestBanners(bannersToDelete);
    
    if (deleteResult.status === 200) {
      logger.info(`Deleted ${bannersToDelete.length} product image banners`);
      res.json({
        success: true,
        message: `Deleted ${bannersToDelete.length} product image banner(s)`,
        data: {
          deletedCount: deleteResult.deleted || bannersToDelete.length,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete banners'
      });
    }
  } catch (error) {
    logger.error('Error deleting product images', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * POST /api/banners/delete-by-year
 * Delete all banners from years before the specified year
 * Body: { year: number } (defaults to 2026 if not provided)
 */
router.post('/delete-by-year', async (req, res, next) => {
  try {
    const { year = 2026 } = req.body;
    
    if (typeof year !== 'number' || year < 2000 || year > 2100) {
      return res.status(400).json({
        success: false,
        error: 'year must be a valid number between 2000 and 2100'
      });
    }
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // Get all banners
    const getAllResult = bannerDbInstance.getAllBanners ? 
      await bannerDbInstance.getAllBanners() :
      await bannerDbInstance.getAllTestBanners();
    
    if (getAllResult.status !== 200) {
      return res.status(getAllResult.status || 500).json({
        success: false,
        error: getAllResult.message || 'Failed to fetch banners'
      });
    }
    
    const allBanners = getAllResult.data || {};
    const bannersToDelete = [];
    const startOfYear = new Date(`${year}-01-01T00:00:00.000Z`).getTime();
    
    // Find banners created before the specified year
    for (const [bannerId, bannerData] of Object.entries(allBanners)) {
      const timestamp = bannerData.creationTimestamp || bannerData.updateTimestamp || bannerData.timestamp;
      
      if (!timestamp) {
        // If no timestamp, we'll keep it (safer approach)
        continue;
      }
      
      try {
        const bannerDate = new Date(timestamp);
        if (isNaN(bannerDate.getTime())) {
          // Invalid date, skip
          continue;
        }
        
        const bannerYear = bannerDate.getFullYear();
        
        // Delete banners from years before the specified year
        if (bannerYear < year) {
          bannersToDelete.push(bannerId);
        }
      } catch (error) {
        logger.debug(`Error parsing timestamp for banner ${bannerId}:`, { timestamp, error: error.message });
        // Skip banners with invalid timestamps
        continue;
      }
    }
    
    if (bannersToDelete.length === 0) {
      return res.json({
        success: true,
        message: `No banners found from years before ${year}`,
        data: {
          deletedCount: 0,
          year: year,
          keptYear: year
        }
      });
    }
    
    // Delete matching banners
    const deleteResult = bannerDbInstance.bulkDeleteBanners ? 
      await bannerDbInstance.bulkDeleteBanners(bannersToDelete) :
      await bannerDbInstance.bulkDeleteTestBanners(bannersToDelete);
    
    if (deleteResult.status === 200) {
      logger.info(`Deleted ${bannersToDelete.length} banners from years before ${year}`);
      res.json({
        success: true,
        message: `Deleted ${bannersToDelete.length} banner(s) from years before ${year}`,
        data: {
          deletedCount: deleteResult.deleted || bannersToDelete.length,
          year: year,
          keptYear: year,
          deletedAt: new Date().toISOString()
        }
      });
    } else {
      res.status(deleteResult.status || 500).json({
        success: false,
        error: deleteResult.message || 'Failed to delete banners'
      });
    }
  } catch (error) {
    logger.error('Error deleting banners by year', { error: error.message, stack: error.stack });
    next(error);
  }
});

/**
 * GET /api/banners/config
 * Get live banner caching config
 */
router.get('/config', (req, res) => {
  res.json({
    success: true,
    data: {
      useCache: false
    }
  });
});

/**
 * GET /api/banners/:id
 * Get a specific banner by ID
 * NOTE: Must be defined AFTER /stats route to avoid route conflict
 */
router.get('/:id', async (req, res, next) => {
  try {
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const result = bannerDbInstance.getBanner ? 
      await bannerDbInstance.getBanner(req.params.id) :
      await bannerDbInstance.getTestBanner(req.params.id);
    
    if (result.status === 200) {
      res.json({ 
        success: true, 
        data: result.data 
      });
    } else {
      res.status(result.status || 404).json({ 
        success: false, 
        error: result.message || 'Banner not found' 
      });
    }
  } catch (error) {
    logger.error('Error getting banner', { error: error.message, stack: error.stack });
    next(error);
  }
});

// POST /api/banners/generate-affiliate - Convert a target merchant URL to an Extrape URL
router.post('/generate-affiliate', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ success: false, error: 'Merchant URL is required' });
    }

    logger.info(`Generating Extrape affiliate link for URL: ${url}`);

    // If it is Amazon, we can just append/use tag dealshubglo0c-21
    if (url.includes('amazon.in') || url.includes('amazon.com')) {
      const hasQuery = url.includes('?');
      const hasTag = url.match(/([?&]tag=)[^&]*/i);
      let amazonAffUrl = url;
      if (hasTag) {
        amazonAffUrl = url.replace(/([?&]tag=)[^&]*/i, '$1dealshubglo0c-21');
      } else {
        amazonAffUrl = url + (hasQuery ? '&' : '?') + 'tag=dealshubglo0c-21';
      }
      return res.json({ success: true, affiliateUrl: amazonAffUrl });
    }

    // For Flipkart or other platforms, let's use getExtrapeUrl (needs driver)
    let extrapeUrl = '';
    
    // We check if a global driver is active, otherwise start a temp driver
    let tempDriver = null;
    const { getExtrapeUrl } = require('../../../affiliate/extrape');
    
    try {
      if (global.driver) {
        extrapeUrl = await getExtrapeUrl(global.driver, url);
      } else {
        // Start a headless webdriver
        logger.info('Starting temporary headless Chrome driver to generate Extrape link...');
        const { Builder } = require('selenium-webdriver');
        const chrome = require('selenium-webdriver/chrome');
        const options = new chrome.Options();
        options.addArguments('--headless');
        options.addArguments('--disable-gpu');
        options.addArguments('--no-sandbox');
        options.addArguments('--disable-dev-shm-usage');
        
        tempDriver = await new Builder().forBrowser('chrome').setChromeOptions(options).build();
        extrapeUrl = await getExtrapeUrl(tempDriver, url);
      }
    } catch (driverErr) {
      logger.error(`Error in selenium web driver run for Extrape conversion: ${driverErr.message}`);
    } finally {
      if (tempDriver) {
        try { await tempDriver.quit(); } catch (e) { }
      }
    }

    // If Extrape fails, fall back to the inrdeals wrapper
    if (!extrapeUrl) {
      logger.warn('Extrape generation failed, falling back to INRdeals wrapper');
      const cleanUrl = url.replace(/^https?:\/\//, '').replace(/^inrdeals\.com\/avi646476329\//, '');
      extrapeUrl = `https://inrdeals.com/avi646476329/${cleanUrl}`;
    }

    logger.info(`Successfully generated affiliate URL: ${extrapeUrl}`);
    return res.json({ success: true, affiliateUrl: extrapeUrl });

  } catch (error) {
    logger.error(`Error generating affiliate URL: ${error.message}`);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/banners/add - Create a custom live deal/banner
router.post('/add', async (req, res, next) => {
  try {
    const { url, clickRedirectUrl, originalUrl, platform, category = 'general', title, description, isActive = true, order = 0, carouselConfig } = req.body;
    if (!url || !clickRedirectUrl) {
      return res.status(400).json({ success: false, error: 'Image URL and Target Link are required.' });
    }

    const timestamp = Date.now();
    const cleanPlatform = (platform || 'custom').toLowerCase();
    const bannerId = `custom-${cleanPlatform}-${timestamp}`;
    
    const bannerData = {
      id: bannerId,
      url,
      mobileUrl: url,
      clickRedirectUrl,
      originalUrl: originalUrl || '',
      orig: originalUrl || '',
      platform: cleanPlatform,
      category,
      title: title || `Live Deal - ${platform}`,
      description: description || '',
      isActive: isActive === true,
      order: Number(order) || 0,
      creationTimestamp: new Date().toISOString(),
      updateTimestamp: new Date().toISOString()
    };

    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const storeResult = bannerSource === 'test-banners' ? 
      await testBannerDB.storeTestBanner(bannerData) : 
      await bannerDB.storeBanner(bannerData);

    if (storeResult.status === 200 || storeResult.status === 201) {
      res.json({ success: true, data: bannerData, message: 'Custom deal added successfully' });
    } else {
      res.status(storeResult.status || 500).json({ success: false, error: storeResult.message });
    }
  } catch (error) {
    logger.error('Error adding custom banner', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/banners/:id - Update an existing live deal/banner
router.put('/:id', async (req, res, next) => {
  try {
    const bannerId = req.params.id;
    const { url, clickRedirectUrl, originalUrl, platform, category, title, description, isActive, order, carouselConfig } = req.body;

    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    
    // Fetch existing first
    const getResult = bannerSource === 'test-banners' ? 
      await testBannerDB.getAllTestBanners() : 
      await bannerDB.getAllBanners();

    if (getResult.status !== 200 || !getResult.data || !getResult.data[bannerId]) {
      return res.status(404).json({ success: false, error: 'Banner not found' });
    }

    const existing = getResult.data[bannerId];
    const updatedData = {
      ...existing,
      id: bannerId,
      url: url !== undefined ? url : existing.url,
      mobileUrl: url !== undefined ? url : (existing.mobileUrl || existing.url),
      clickRedirectUrl: clickRedirectUrl !== undefined ? clickRedirectUrl : existing.clickRedirectUrl,
      originalUrl: originalUrl !== undefined ? originalUrl : (existing.originalUrl || existing.orig || ''),
      orig: originalUrl !== undefined ? originalUrl : (existing.orig || existing.originalUrl || ''),
      platform: platform !== undefined ? platform.toLowerCase() : existing.platform,
      category: category !== undefined ? category : existing.category,
      title: title !== undefined ? title : existing.title,
      description: description !== undefined ? description : existing.description,
      isActive: isActive !== undefined ? isActive === true : existing.isActive,
      order: order !== undefined ? Number(order) : existing.order,
        carouselConfig: carouselConfig !== undefined ? carouselConfig : existing.carouselConfig,
      updateTimestamp: new Date().toISOString()
    };

    const storeResult = bannerSource === 'test-banners' ? 
      await testBannerDB.storeTestBanner(updatedData) : 
      await bannerDB.storeBanner(updatedData);

    if (storeResult.status === 200 || storeResult.status === 201) {
      res.json({ success: true, data: updatedData, message: 'Deal updated successfully' });
    } else {
      res.status(storeResult.status || 500).json({ success: false, error: storeResult.message });
    }
  } catch (error) {
    logger.error('Error updating banner', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

const runScrapingTask = async (saleName, platform, category, urls) => {
  const logs = [];
  const log = (msg) => {
    const time = new Date().toLocaleTimeString();
    logs.push(`[${time}] ${msg}`);
    logger.info(msg);
  };

  try {
    log(`Starting Selenium Chrome driver...`);
    const BannerExtractorClass = getBannerExtractorClass();
    const extractor = new BannerExtractorClass({
      visibility: true, // Custom scraped sale banners active immediately per user's requests
      useExistingChrome: false,
      requiresLogin: false
    });
    
    await extractor.initializeDriver();
    log(`Chrome WebDriver started successfully.`);
    
    // Start tracking in execution tracker
    await executionTracker.startScraperExecution(saleName, urls.length);
    
    let processed = 0;
    let extractedCount = 0;
    
    const bannerDbInstance = bannerSource === 'test-banners' ? testBannerDB : bannerDB;
    const platformConfig = bannerConfig.platforms[platform.toLowerCase()] || {
      selectors: {
        carousel: 'img',
        bannerLink: 'a',
        bannerImage: 'img',
        bannerAlt: 'img[alt]'
      },
      validation: {
        minImageWidth: 200,
        minImageHeight: 100,
        allowedDomains: []
      }
    };

    for (const url of urls) {
      if (!url.trim()) continue;
      processed++;
      log(`Scraping URL (${processed}/${urls.length}): ${url}`);
      await executionTracker.updateScraperProgress(processed, extractedCount, logs);
      logs.length = 0;
      
      try {
        await extractor.driver.get(url);
        await new Promise(resolve => setTimeout(resolve, 5000)); // Wait for lazy load
        
        // Extract banners from this page using the platform's selectors
        const urlBanners = await extractor.extractBannersFromUrl(platform, platformConfig.selectors, platformConfig.validation);
        log(`Found ${urlBanners.length} potential deals/banners on this page.`);
        
        if (urlBanners.length > 0) {
          // Verify and fix URLs
          const fixedBanners = await bannerUrlFixer.fixBannerUrls(urlBanners);
          
          // Enrich banners with sale category and name
          const enriched = fixedBanners.map(b => ({
            ...b,
            category: category,
            platform: platform.toLowerCase(),
            title: b.title || `${saleName} Deal`,
            isActive: true // Active immediately
          }));
          
          // Save to database
          const storeResult = bannerSource === 'test-banners' ? 
            await testBannerDB.storeMultipleTestBanners(enriched) : 
            await bannerDB.storeMultipleBanners(enriched);
            
          const stored = storeResult.filter(r => r.status === 200 || r.status === 201).length;
          extractedCount += stored;
          log(`Successfully stored ${stored} new live deals in database.`);
        }
      } catch (err) {
        log(`Error scraping ${url}: ${err.message}`);
      }
      
      // Update execution tracker progress
      await executionTracker.updateScraperProgress(processed, extractedCount, logs);
      logs.length = 0; // Clear logs for next iteration
    }
    
    await extractor.closeDriver();
    log(`Web scraper completed. Extracted a total of ${extractedCount} deals.`);
    await executionTracker.endScraperExecution('completed', { processedUrls: processed, totalExtracted: extractedCount });
    
  } catch (error) {
    log(`Scraper execution crashed: ${error.message}`);
    await executionTracker.endScraperExecution('failed', { error: error.message });
  }
};

// POST /api/banners/scrape-sale - Trigger background sale scraper
router.post('/scrape-sale', async (req, res, next) => {
  try {
    const { saleName, platform, category, urls } = req.body;
    if (!saleName || !platform || !category || !urls || !Array.isArray(urls) || urls.length === 0) {
      return res.status(400).json({ success: false, error: 'saleName, platform, category, and a non-empty urls array are required.' });
    }

    // Trigger background process immediately
    runScrapingTask(saleName, platform, category, urls);

    // Broadcast global notification so users see the clickable link
    try {
      const fetchModule = await import('node-fetch');
      const fetch = fetchModule.default || fetchModule;
      await fetch('http://localhost:3003/api/favorites/global-notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '🔥 New Sale Alert!',
          message: `The "${saleName}" sale is now active on ${platform}. Tap to view deals!`,
          channel: 'Global Broadcast',
          link: `/sale/${encodeURIComponent(saleName)}`
        })
      });
    } catch (notifyErr) {
      logger.warn('Failed to broadcast global sale notification', { error: notifyErr.message });
    }

    // Broadcast Web Push notification to subscribers
    try {
      const { broadcastWebPush } = require('../../../services/webPushService');
      broadcastWebPush({
        title: `🔥 ${saleName} is LIVE! | LowerDeal`,
        body: `The "${saleName}" sale is now active on ${platform}. Tap to explore deals on lowerdeal.com!`,
        link: 'https://lowerdeal.com',
        extraData: { saleName, platform }
      }).catch(err => logger.warn('Background Web Push send warning:', err.message));
    } catch (pushErr) {
      logger.warn('Failed to dispatch Web Push sale notification', { error: pushErr.message });
    }

    res.json({
      success: true,
      message: `Sale scraping process started in the background for "${saleName}". You can monitor progress on the dashboard.`
    });
  } catch (error) {
    logger.error('Error starting sale scraper', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
