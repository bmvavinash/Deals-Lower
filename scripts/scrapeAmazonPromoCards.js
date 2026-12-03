#!/usr/bin/env node

/**
 * Automated Amazon Promotional Cards Scraper
 * 
 * Scrapes the Amazon Great Indian Festival / Event horizontal card carousel (#gwm-window).
 * Captures pixel-perfect card screenshots and extracts click URLs, titles, and price badges.
 * 
 * Includes Deduplication & Upsert Logic:
 * Checks if a card is already present by Image/GIF URL or Click Redirect URL.
 * If already present, updates the existing card in place rather than creating duplicates.
 */

const { Builder, By } = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');
const fs = require('fs');
const path = require('path');
const { deduplicatePromoCards, applyPlatformTimedSlotRules } = require('../services/promoCardManager');

const DEALS_BANNERS_DIR = path.join(__dirname, '../frontend/public/banners');
const OUTPUT_JSON_FILE = path.join(__dirname, '../database/amazon_promo_cards.json');
const GITHUB_RAW_BANNERS_BASE = 'https://raw.githubusercontent.com/bmvavinash/DealsOptimised/main/frontend/public/banners';

function sanitizeImageKey(filename) {
  return String(filename || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function deriveCleanCardTitle(rawText, imgAlt, index) {
  let cleanText = String(rawText || '')
    .replace(/(\*?\s*Terms\s*&?\s*conditions\s*apply|\*T&C\s*apply|Free Delivery|Easy Returns|Wide Selection|\bPause\b|\bPlay\b|\bUnmute\b|\bSponsored\b)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleanText.length < 4 && imgAlt) {
    let cleanAlt = String(imgAlt)
      .replace(/^Text reads\s*/i, '')
      .replace(/['"]/g, '')
      .replace(/\*T&C\s*Apply/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanAlt.length >= 4) {
      cleanText = cleanAlt.split(/\.\s+/)[0].slice(0, 72).trim();
    }
  }

  return cleanText || `Amazon Live Offer ${index + 1}`;
}

async function createChromeDriver({ mobile = false } = {}) {
  const options = new chrome.Options();
  const ua = mobile
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const winSize = mobile ? '--window-size=412,915' : '--window-size=1920,1080';

  options.addArguments(
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    winSize,
    '--device-scale-factor=2',
    '--disable-blink-features=AutomationControlled',
    `--user-agent=${ua}`
  );
  options.excludeSwitches(['enable-automation']);

  if (process.env.HEADLESS !== 'false' && process.env.HEADFUL !== 'true') {
    options.addArguments('--headless=new');
  }

  return await new Builder().forBrowser('chrome').setChromeOptions(options).build();
}

async function collectGwmTiles(driver) {
  await driver.get('https://www.amazon.in');
  await driver.sleep(4000);

  let gwmWindow = null;
  try {
    gwmWindow = await driver.findElement(By.id('gwm-window'));
    await driver.executeScript('arguments[0].scrollIntoView({block: "center"});', gwmWindow);
    await driver.sleep(1500);
    // Scroll the carousel horizontally once so lazy-loaded promo tiles render in DOM
    await driver.executeScript(`
      const gw = document.getElementById('gwm-window');
      if (gw) {
        const scroller = gw.querySelector('[class*="scroll"], [class*="track"], ul, div[style*="overflow"]') || gw;
        if (scroller && scroller.scrollWidth > scroller.clientWidth) {
          scroller.scrollLeft = Math.min(scroller.scrollWidth, 1600);
        }
      }
    `).catch(() => {});
    await driver.sleep(1000);
    await driver.executeScript(`
      const gw = document.getElementById('gwm-window');
      if (gw) {
        const scroller = gw.querySelector('[class*="scroll"], [class*="track"], ul, div[style*="overflow"]') || gw;
        if (scroller) scroller.scrollLeft = 0;
      }
    `).catch(() => {});
    await driver.sleep(600);
  } catch (e) {
    console.warn('⚠️ #gwm-window carousel element not found directly on homepage:', e.message);
  }

  if (!gwmWindow) return [];
  return await driver.findElements(By.css('#gwm-window .gwm-window-tile'));
}

async function scrapeAmazonPromoCards() {
  console.log('🚀 Starting Amazon Promotional Cards Scraper...');

  if (!fs.existsSync(DEALS_BANNERS_DIR)) {
    try { fs.mkdirSync(DEALS_BANNERS_DIR, { recursive: true }); } catch {}
  }
  if (!fs.existsSync(path.dirname(OUTPUT_JSON_FILE))) {
    try { fs.mkdirSync(path.dirname(OUTPUT_JSON_FILE), { recursive: true }); } catch {}
  }

  // Only carry forward explicitly preserved manual cards; stale scraped cards are replaced cleanly
  let preservedManualCards = [];
  if (fs.existsSync(OUTPUT_JSON_FILE)) {
    try {
      const existingRaw = JSON.parse(fs.readFileSync(OUTPUT_JSON_FILE, 'utf8'));
      if (Array.isArray(existingRaw)) {
        preservedManualCards = existingRaw.filter((c) => c && c.isManual === true && c.isActive !== false);
      }
    } catch (e) {
      console.warn('⚠️ Could not parse existing cards JSON:', e.message);
    }
  }

  const runVersion = String(Date.now());
  const scrapedCards = [];
  const imagePayloads = {};

  let driver;
  try {
    driver = await createChromeDriver({ mobile: false });
    console.log('✅ Chrome WebDriver initialized (Desktop view)');

    console.log('📡 Navigating to Amazon India homepage (https://www.amazon.in)...');
    let tiles = await collectGwmTiles(driver);

    if (tiles.length === 0) {
      console.log('📱 No #gwm-window tiles found on Desktop view; retrying with Mobile viewport...');
      try { await driver.quit(); } catch {}
      driver = await createChromeDriver({ mobile: true });
      tiles = await collectGwmTiles(driver);
    }

    console.log(`🔍 Detected ${tiles.length} cards in #gwm-window carousel`);

    for (let i = 0; i < tiles.length; i++) {
      tiles = await driver.findElements(By.css('#gwm-window .gwm-window-tile'));
      if (i >= tiles.length) break;

      const tile = tiles[i];
      await driver.executeScript('arguments[0].scrollIntoView({inline: "center", block: "nearest"});', tile);
      await driver.sleep(500);

      const text = (await tile.getText()).replace(/\s+/g, ' ').trim();
      const links = await tile.findElements(By.css('a[href]'));
      let href = '';
      if (links.length > 0) {
        href = await links[0].getAttribute('href');
      }

      let imgAlt = '';
      try {
        const imgs = await tile.findElements(By.css('img'));
        if (imgs.length > 0) {
          imgAlt = (await imgs[0].getAttribute('alt')) || '';
        }
      } catch {}

      if (!href && text.length < 3 && imgAlt.length < 3) continue;

      const slotNum = scrapedCards.length + 1;
      const filename = `card_scraped_${slotNum}.png`;
      const dealsPath = path.join(DEALS_BANNERS_DIR, filename);

      try {
        const b64 = await tile.takeScreenshot();
        const buf = Buffer.from(b64, 'base64');
        try { fs.writeFileSync(dealsPath, buf); } catch {}

        const cleanTitle = deriveCleanCardTitle(text, imgAlt, i);
        const priceBadge = cleanTitle.match(/(?:Under|Starting|From|Up to|Min\.?)\s*₹?\s*[\d,]+%?/i)?.[0] || 'Live Now';

        const videos = await tile.findElements(By.css('video'));
        let videoSrc = '';
        if (videos.length > 0) {
          try {
            videoSrc = await videos[0].getAttribute('src');
            if (!videoSrc) {
              const srcEl = await videos[0].findElements(By.css('source'));
              if (srcEl.length > 0) videoSrc = await srcEl[0].getAttribute('src');
            }
          } catch {}
        }

        const is8PM = text.includes('8PM') || text.includes('8 PM') || (href && href.includes('ref_=wd8PM')) || (videoSrc && videoSrc.includes('B1nvkccQ3cL'));
        const isHandpicked = text.toLowerCase().includes('handpicked') || text.includes('3 PM') || text.includes('3PM');
        const cardId = is8PM ? 'amazon_8pm_promo' : (isHandpicked ? 'amazon_handpicked_promo' : `amazon_promo_scraped_${slotNum}`);

        const nowIso = new Date().toISOString();
        imagePayloads[sanitizeImageKey(filename)] = {
          filename,
          contentType: 'image/png',
          data: b64,
          version: runVersion,
          updatedAt: nowIso
        };

        const cardObj = {
          id: cardId,
          title: cleanTitle,
          priceBadge,
          imageUrl: `/api/banners/promo-card-image/${filename}?v=${runVersion}`,
          relativeImageUrl: `/banners/${filename}`,
          fallbackUrl: `${GITHUB_RAW_BANNERS_BASE}/${filename}?v=${runVersion}`,
          version: runVersion,
          clickRedirectUrl: href,
          platform: 'amazon',
          isActive: true,
          lastUpdated: nowIso,
          ...(is8PM ? { slot: '8pm' } : isHandpicked ? { slot: '3pm' } : {})
        };

        if (videoSrc) {
          cardObj.videoUrl = videoSrc;
        }

        scrapedCards.push(cardObj);
        console.log(`📸 [${slotNum}/${tiles.length}] Captured live card: "${cleanTitle}" (${filename})`);
      } catch (err) {
        console.warn(`⚠️ Failed to capture tile ${i + 1}:`, err.message);
      }
    }

    let masterCards = [...preservedManualCards, ...scrapedCards];

    // If an active 8PM card was detected live on Amazon, place it at index 0
    const p8Idx = masterCards.findIndex(c => c.id === 'amazon_8pm_promo');
    if (p8Idx > 0) {
      const [p8Card] = masterCards.splice(p8Idx, 1);
      masterCards.unshift(p8Card);
    }

    // Deduplicate & apply timed-slot rules dynamically
    masterCards = deduplicatePromoCards(masterCards);
    masterCards = applyPlatformTimedSlotRules(masterCards, { filterForDisplay: true });

    if (masterCards.length > 0) {
      fs.writeFileSync(OUTPUT_JSON_FILE, JSON.stringify(masterCards, null, 2));
      console.log(`\n🎉 Successfully captured ${masterCards.length} live promotional cards!`);
      console.log(`📁 Saved metadata to ${OUTPUT_JSON_FILE}`);

      // Sync metadata + live PNG images to Firebase RTDB so lowerdeal.com/Affiliate gets fresh visuals automatically
      try {
        let admin;
        try { admin = require('firebase-admin'); } catch {}
        if (admin && (!admin.apps || admin.apps.length === 0)) {
          try { require('../database/firebaseDB/productDealsDB'); } catch {}
        }
        if (admin && admin.apps && admin.apps.length > 0) {
          const db = admin.database();
          if (Object.keys(imagePayloads).length > 0) {
            await db.ref('amazon_promo_cards_images').set(imagePayloads);
            console.log(`🖼️ Synced ${Object.keys(imagePayloads).length} live card images to Firebase (/amazon_promo_cards_images)`);
          }
          await db.ref('amazon_promo_cards').set(masterCards);
          await db.ref('amazon_promo_cards_meta').update({
            count: masterCards.length,
            version: runVersion,
            lastUpdated: new Date().toISOString(),
            source: process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : 'scraper_upsert'
          });
          console.log(`🔥 Synced ${masterCards.length} promo cards to Firebase Realtime Database (/amazon_promo_cards)`);
        }
      } catch (fbErr) {
        console.warn('Firebase RTDB sync warning:', fbErr.message);
      }

      // Trigger notifications for active live sale, timed slot, or deal promo cards
      try {
        const { triggerNotificationsForActivePromoCards } = require('../services/saleLiveNotificationService');
        const promoNotifRes = await triggerNotificationsForActivePromoCards(masterCards);
        console.log(`📢 Promo card notifications checked: notified=${promoNotifRes.notifiedCount}, skipped=${promoNotifRes.skippedCount}`);
      } catch (notifErr) {
        console.warn('Sale live notification broadcast warning:', notifErr.message);
      }

      return masterCards;
    } else {
      console.warn('⚠️ No cards scraped; preserving existing card dataset.');
      if (fs.existsSync(OUTPUT_JSON_FILE)) {
        return JSON.parse(fs.readFileSync(OUTPUT_JSON_FILE, 'utf8'));
      }
      return [];
    }
  } catch (error) {
    console.error('❌ Error during Amazon card scraping:', error.message);
    if (fs.existsSync(OUTPUT_JSON_FILE)) {
      console.log('Returning existing cached cards from file.');
      return JSON.parse(fs.readFileSync(OUTPUT_JSON_FILE, 'utf8'));
    }
    throw error;
  } finally {
    if (driver) {
      try { await driver.quit(); } catch {}
    }
  }
}

if (require.main === module) {
  scrapeAmazonPromoCards().catch(() => process.exit(1));
}

module.exports = { scrapeAmazonPromoCards };
