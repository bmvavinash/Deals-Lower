'use strict';

/**
 * Platform Deals Probe Service
 * Checks e-commerce platforms (Amazon, Flipkart, Myntra, Ajio) on regular intervals
 * (designed for GitHub Actions + headless Chrome / HTTP fallback) to detect live sales,
 * timed slots (3pm, 5pm, 8pm, 9pm, etc.), and ongoing deal events so notifications fire automatically.
 *
 * NOTE: Never require at top-level of Render API routes (512MB cloud RAM budget).
 */

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const { applyPlatformTimedSlotRules } = require('./promoCardManager');
const { triggerNotificationsForActivePromoCards } = require('./saleLiveNotificationService');
const { notifyNotificationFailure } = require('./notificationFailureAlertService');
const { detectDealSlot, getISTHour } = require('../utils/dealSlotUtils');

const logger = getModuleLogger('platform-deals-probe');

const SALE_KEYWORDS_REGEX = /\b(5\s*pm|9\s*pm|3\s*pm|8\s*pm|12\s*pm|6\s*pm|big billion|big saving|end of season|eors|great indian|prime day|lightning deal|flash sale|sale live|live now|super saver|blockbuster)\b/i;

/**
 * Lightweight browser check for live deal/sale banners on Flipkart, Myntra, and Ajio homepages.
 * Always runs in --headless=new mode (never touches local 9222 debugger).
 */
async function probeSecondaryPlatformCards({ timeoutPerSiteMs = 20000 } = {}) {
  if (process.env.RENDER === 'true' || process.env.DISABLE_BROWSER === 'true') {
    return [];
  }

  const { Builder, By } = require('selenium-webdriver');
  const chrome = require('selenium-webdriver/chrome');
  require('chromedriver');

  const options = new chrome.Options();
  options.addArguments(
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--window-size=1366,768',
    '--disable-blink-features=AutomationControlled',
    '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  options.excludeSwitches(['enable-automation']);

  const targets = [
    { platform: 'flipkart', url: 'https://www.flipkart.com/offers', defaultTitle: 'Flipkart Live Offers' },
    { platform: 'myntra', url: 'https://www.myntra.com', defaultTitle: 'Myntra Deals Live' },
    { platform: 'ajio', url: 'https://www.ajio.com', defaultTitle: 'Ajio Deals Live' }
  ];

  const detectedCards = [];
  let driver;

  try {
    driver = await new Builder().forBrowser('chrome').setChromeOptions(options).build();
    await driver.manage().setTimeouts({ pageLoad: timeoutPerSiteMs, script: 10000 });

    for (const target of targets) {
      try {
        await driver.get(target.url);
        await driver.sleep(2500);

        const matches = await driver.executeScript(() => {
          const items = [];
          const seen = new Set();
          const els = document.querySelectorAll('a[href], img[alt]');
          for (const el of els) {
            const href = el.tagName === 'A' ? el.href : (el.closest('a')?.href || '');
            const text = (el.getAttribute('alt') || el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length < 4 || text.length > 140) continue;
            if (seen.has(text.toLowerCase())) continue;
            seen.add(text.toLowerCase());
            items.push({ text, href });
            if (items.length >= 60) break;
          }
          return items;
        });

        for (const item of (matches || [])) {
          const combined = `${item.text} ${item.href || ''}`;
          if (!SALE_KEYWORDS_REGEX.test(combined)) continue;

          const slot = detectDealSlot({ url: item.href || '', product: { title: item.text } });
          detectedCards.push({
            id: `${target.platform}_${slot || 'live_deal'}_probe`,
            platform: target.platform,
            slot: slot || undefined,
            title: item.text,
            badge: slot ? `${slot.toUpperCase()} Live` : 'Live Deal Event',
            clickRedirectUrl: item.href || target.url,
            isActive: true,
            isLiveSale: true,
            dealType: slot ? 'slot_deal' : 'live_sale'
          });
          break; // Take top highest-signal deal event per platform to prevent spam
        }
      } catch (siteErr) {
        logger.warn(`Platform probe warning for ${target.platform}:`, { error: siteErr.message });
      }
    }
  } catch (driverErr) {
    logger.warn('Secondary platform headless probe failed to start:', { error: driverErr.message });
  } finally {
    if (driver) {
      try { await driver.quit(); } catch (_) {}
    }
  }

  return detectedCards;
}

/**
 * Checks platforms (Amazon promo carousel + Flipkart/Myntra/Ajio live deal check),
 * enforces timed-slot rules, and triggers notifications for any live deals discovered.
 */
async function probePlatformsAndNotify({ force = false, includeSecondary = true } = {}) {
  const results = {
    amazonCardsCount: 0,
    secondaryCardsCount: 0,
    notifiedCount: 0,
    skippedCount: 0,
    errors: []
  };

  let allCards = [];

  // 1. Check Amazon live promo cards (updates local JSON & Firebase meta safely via .update())
  try {
    const { scrapeAmazonPromoCards } = require('../scripts/scrapeAmazonPromoCards');
    const amazonCards = await scrapeAmazonPromoCards();
    if (Array.isArray(amazonCards)) {
      results.amazonCardsCount = amazonCards.length;
      allCards.push(...amazonCards);
    }
  } catch (amzErr) {
    logger.warn('Amazon platform probe failed:', { error: amzErr.message });
    results.errors.push(`amazon: ${amzErr.message}`);
  }

  // 2. Check Flipkart, Myntra & Ajio for ongoing timed/sale events
  if (includeSecondary) {
    try {
      const secondaryCards = await probeSecondaryPlatformCards();
      results.secondaryCardsCount = secondaryCards.length;
      if (secondaryCards.length > 0) {
        allCards.push(...secondaryCards);
      }
    } catch (secErr) {
      logger.warn('Secondary platform probe failed:', { error: secErr.message });
      results.errors.push(`secondary: ${secErr.message}`);
    }
  }

  // 3. Fallback to cached Firebase / JSON cards if live scrape returned nothing
  if (allCards.length === 0) {
    try {
      if (admin.apps.length > 0) {
        const snap = await admin.database().ref('amazon_promo_cards').once('value');
        const val = snap.val();
        if (val) allCards = Array.isArray(val) ? val : Object.values(val);
      }
      if (allCards.length === 0) {
        const localPath = path.join(__dirname, '../database/amazon_promo_cards.json');
        if (fs.existsSync(localPath)) {
          allCards = JSON.parse(fs.readFileSync(localPath, 'utf8'));
        }
      }
    } catch (_) {}
  }

  // 4. Apply platform timed-slot rules & dispatch notifications across eligible live cards
  const activeCards = applyPlatformTimedSlotRules(allCards, { filterForDisplay: true });
  // DEDUPLICATION: Exclude cards matching active clock slots ('12pm', '3pm', '5pm', '6pm', '8pm', '9pm')
  // Clock slots are dispatched strictly once by slotDealsNotificationService to prevent duplicate 2x alerts.
  const nonClockSlotCards = activeCards.filter(card => {
    const slot = (card.slot || '').toLowerCase();
    const isClockSlot = ['12pm', '3pm', '5pm', '6pm', '8pm', '9pm'].includes(slot);
    return !isClockSlot;
  });
  if (nonClockSlotCards.length > 0) {
    const notifRes = await triggerNotificationsForActivePromoCards(nonClockSlotCards, { force });
    results.notifiedCount = notifRes.notifiedCount || 0;
    results.skippedCount = notifRes.skippedCount || 0;
  }

  // Only alert @notifyavi if ALL platform probes threw errors cleanly
  if (results.errors.length >= 2 && activeCards.length === 0) {
    await notifyNotificationFailure({
      channel: 'Platform Deals Probe (GitHub Actions)',
      context: `IST Hour ${getISTHour()}`,
      error: results.errors.join(' | ')
    });
  }

  return results;
}

module.exports = {
  probeSecondaryPlatformCards,
  probePlatformsAndNotify
};
