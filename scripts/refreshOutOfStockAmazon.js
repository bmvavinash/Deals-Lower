/**
 * scripts/refreshOutOfStockAmazon.js
 * Scans all Amazon products marked out-of-stock or missing price in Firebase (deals and productdeals),
 * runs extraction using Headless Chrome browser (--headless=new), checks live prices and availability,
 * and updates Firebase with fresh prices, stock status, and updated timestamps.
 *
 * Rules:
 * - Strictly headless Chrome (--headless=new). Never attach to port 9222 for Amazon.
 * - Updates both `deals` and `productdeals` nodes in Firebase RTDB.
 * - Sets fresh `updateTimestamp`, `updatedAt`, `updatedatetime`, and `datetime`.
 */

'use strict';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const path = require('path');
const https = require('https');
const { By } = require('selenium-webdriver');
const { createHeadlessChromeDriver } = require('../utils/seleniumDriver');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('refreshOutOfStockAmazon');

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

function extractAsin(key, item) {
  if (typeof key === 'string' && key.length === 10 && key.startsWith('B0')) {
    return key;
  }
  if (item && item.productCode && item.productCode.length === 10 && item.productCode.startsWith('B0')) {
    return item.productCode;
  }
  const url = item?.productUrl || item?.url || '';
  const match = url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if (match && match[1].startsWith('B0')) {
    return match[1];
  }
  return null;
}

async function scrapeAmazonProduct(driver, asin) {
  const url = `https://www.amazon.in/dp/${asin}`;
  try {
    await driver.get(url);
  } catch (navErr) {
    if (navErr.name === 'TimeoutError' || (navErr.message && navErr.message.toLowerCase().includes('timeout'))) {
      try { await driver.executeScript('window.stop();'); } catch (_) {}
    } else {
      throw navErr;
    }
  }

  // Small sleep to ensure dynamic DOM nodes settle
  await driver.sleep(1800);

  const pageTitle = await driver.getTitle().catch(() => '');
  if (/Robot Check|Access Denied|404/i.test(pageTitle)) {
    return { blocked: true, title: pageTitle };
  }

  // 1. Extract Price
  const priceSelectors = [
    '.priceToPay .a-price-whole',
    '#apex_desktop .a-price-whole',
    '.apexPriceToPay .a-price-whole',
    '#corePrice_desktop .a-price-whole',
    '#corePriceDisplay_desktop_feature_div .a-price-whole',
    'span.a-price span.a-offscreen',
    '#priceblock_ourprice',
    '#priceblock_dealprice'
  ];

  let price = null;
  for (const sel of priceSelectors) {
    try {
      const els = await driver.findElements(By.css(sel));
      for (const el of els) {
        const txt = (await el.getText()) || (await el.getAttribute('textContent'));
        if (txt && /\d/.test(txt)) {
          const cleaned = txt.replace(/[^\d.]/g, '').split('.')[0];
          if (cleaned && Number(cleaned) > 0) {
            price = cleaned;
            break;
          }
        }
      }
      if (price) break;
    } catch (_) {}
  }

  // 2. Extract MRP
  let mrp = null;
  const mrpSelectors = [
    '.basisPrice .a-price span.a-offscreen',
    '#corePriceDisplay_desktop_feature_div span.a-text-price span.a-offscreen',
    '.a-price.a-text-price span.a-offscreen'
  ];
  for (const sel of mrpSelectors) {
    try {
      const els = await driver.findElements(By.css(sel));
      for (const el of els) {
        const txt = (await el.getText()) || (await el.getAttribute('textContent'));
        if (txt && /\d/.test(txt)) {
          const cleaned = txt.replace(/[^\d.]/g, '').split('.')[0];
          if (cleaned && Number(cleaned) > 0) {
            mrp = cleaned;
            break;
          }
        }
      }
      if (mrp) break;
    } catch (_) {}
  }

  // 3. Extract Title
  let title = '';
  try {
    const titleEl = await driver.findElements(By.id('productTitle'));
    if (titleEl.length > 0) {
      title = (await titleEl[0].getText()).trim();
    }
  } catch (_) {}
  if (!title) {
    title = pageTitle.replace(/\s*:\s*Amazon\.in.*$/i, '').trim();
  }

  // 4. Check Stock Status
  let inStock = false;
  let availText = '';
  try {
    const availEls = await driver.findElements(By.id('availability'));
    if (availEls.length > 0) {
      availText = (await availEls[0].getText()).toLowerCase();
    }
  } catch (_) {}

  const hasAddToCart = (await driver.findElements(By.id('add-to-cart-button'))).length > 0;
  const hasBuyNow = (await driver.findElements(By.id('buy-now-button'))).length > 0;

  const isExplicitlyUnavailable = availText.includes('currently unavailable') ||
    availText.includes("don't know when or if this item will be back in stock") ||
    availText.includes('item is unavailable');

  if (!isExplicitlyUnavailable && (hasAddToCart || hasBuyNow || availText.includes('in stock') || (price && Number(price) > 0))) {
    inStock = true;
  }

  return {
    asin,
    title,
    price,
    mrp,
    inStock,
    availText,
    url
  };
}

async function safeCreateHeadlessDriver(maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await createHeadlessChromeDriver();
    } catch (err) {
      console.warn(`Headless Chrome creation attempt ${attempt}/${maxRetries} failed: ${err.message}. Retrying in ${3 * attempt}s...`);
      if (attempt === maxRetries) throw err;
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  let limitArg = 0;
  let startIndexArg = 0;
  for (const arg of args) {
    if (arg.startsWith('--limit=')) {
      limitArg = parseInt(arg.replace('--limit=', ''), 10);
    }
    if (arg.startsWith('--start-index=')) {
      startIndexArg = parseInt(arg.replace('--start-index=', ''), 10);
    }
  }

  console.log('====================================================');
  console.log('   Refreshing Amazon Out-of-Stock Products (Headless)');
  console.log('====================================================');

  console.log('Fetching out-of-stock Amazon items from Firebase RTDB...');
  const [dealsAmazon, productdealsAmazon] = await Promise.all([
    fetchJson('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/deals.json?orderBy=%22storeType%22&equalTo=%22Amazon%22'),
    fetchJson('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/productdeals.json?orderBy=%22storeType%22&equalTo=%22Amazon%22')
  ]);

  const asinMap = new Map();

  function scanCollection(dict, sourceName) {
    if (!dict) return;
    for (const [key, val] of Object.entries(dict)) {
      if (!val) continue;

      const isOos = Boolean(
        val.isOutOfStock === true ||
        val.outOfStock === true ||
        val.inStock === false ||
        val.availability === 'OutOfStock' ||
        val.productStatus === 'outOfStock' ||
        !val.price || val.price === '0' || val.price === 0
      );

      if (!isOos) continue;

      const asin = extractAsin(key, val);
      if (!asin) continue;

      const hasExplicitOosFlag = Boolean(
        val.isOutOfStock === true ||
        val.outOfStock === true ||
        val.inStock === false ||
        val.availability === 'OutOfStock' ||
        val.productStatus === 'outOfStock'
      );

      if (!asinMap.has(asin)) {
        asinMap.set(asin, {
          asin,
          key,
          title: val.title || '',
          price: val.price || '',
          mrp: val.mrp || '',
          date: val.date || '',
          datetime: val.datetime || '',
          dealStatus: val.dealStatus || '',
          hasExplicitOosFlag,
          sources: [sourceName]
        });
      } else {
        const item = asinMap.get(asin);
        if (!item.sources.includes(sourceName)) item.sources.push(sourceName);
        if (hasExplicitOosFlag) item.hasExplicitOosFlag = true;
        if (!item.title && val.title) item.title = val.title;
        if (!item.datetime && val.datetime) item.datetime = val.datetime;
      }
    }
  }

  scanCollection(dealsAmazon, 'deals');
  scanCollection(productdealsAmazon, 'productdeals');

  let items = Array.from(asinMap.values());
  console.log(`Found total ${items.length} unique Amazon items showing out-of-stock or missing price.`);

  // Sort priority:
  // 1. Explicitly flagged OOS first (like the Samsung TV)
  // 2. Present in `deals` node (shown on live deals page)
  // 3. Most recent date / datetime
  items.sort((a, b) => {
    if (a.hasExplicitOosFlag !== b.hasExplicitOosFlag) {
      return a.hasExplicitOosFlag ? -1 : 1;
    }
    const aInDeals = a.sources.includes('deals');
    const bInDeals = b.sources.includes('deals');
    if (aInDeals !== bInDeals) {
      return aInDeals ? -1 : 1;
    }
    return String(b.datetime || b.date || '').localeCompare(String(a.datetime || a.date || ''));
  });

  if (limitArg > 0 && limitArg < items.length) {
    console.log(`Limiting execution to top ${limitArg} items per --limit argument.`);
    items = items.slice(0, limitArg);
  }

  if (startIndexArg > 0 && startIndexArg < items.length) {
    console.log(`Resuming execution from item index ${startIndexArg + 1} per --start-index argument.`);
    items = items.slice(startIndexArg);
  }

  console.log(`Starting headless Chrome automation for ${items.length} products...`);
  let driver = await safeCreateHeadlessDriver();

  let inStockCount = 0;
  let oosCount = 0;
  let errorCount = 0;
  const fs = require('fs');
  const progressFilePath = path.join(__dirname, '../logs/amazon_oos_refresh_progress.json');

  const saveProgress = () => {
    try {
      fs.mkdirSync(path.dirname(progressFilePath), { recursive: true });
      fs.writeFileSync(progressFilePath, JSON.stringify({
        total: items.length,
        inStockCount,
        oosCount,
        errorCount,
        lastUpdated: new Date().toISOString()
      }, null, 2));
    } catch (_) {}
  };

  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const indexStr = `[${i + 1}/${items.length}]`;

      // Restart driver every 100 items to prevent any Chrome memory bloat
      if (i > 0 && i % 100 === 0) {
        console.log(`Recycling headless Chrome driver session at item ${i + 1}...`);
        try { await driver.quit(); } catch (_) {}
        await new Promise(r => setTimeout(r, 3000));
        driver = await safeCreateHeadlessDriver();
      }

      try {
        const res = await scrapeAmazonProduct(driver, item.asin);

        if (res.blocked) {
          console.warn(`${indexStr} [${item.asin}] Blocked or Captcha page encountered. Sleeping 5s...`);
          await new Promise(r => setTimeout(r, 5000));
          errorCount++;
          continue;
        }

        const nowIso = new Date().toISOString();
        const nowMs = Date.now();

        if (res.inStock && res.price) {
          inStockCount++;
          console.log(`${indexStr} [${item.asin}] ✅ IN STOCK -> ₹${res.price} (MRP: ₹${res.mrp || item.mrp || 'N/A'}) - ${res.title.slice(0, 45)}`);

          const updates = {
            price: String(res.price),
            currentPrice: Number(res.price),
            inStock: true,
            isOutOfStock: false,
            outOfStock: false,
            availability: 'InStock',
            productStatus: 'active',
            updateTimestamp: nowIso,
            updatedAt: nowIso,
            updatedatetime: nowMs,
            datetime: nowIso
          };
          if (res.mrp) updates.mrp = String(res.mrp);
          if (res.title) updates.title = res.title;

          // Triple write to deals, productdeals, and staticRef nodes
          const promises = [
            productDealsDB.dealsRef.child(item.asin).update(updates).catch(() => {}),
            productDealsDB.productdealsRef.child(item.asin).update(updates).catch(() => {}),
            productDealsDB.staticRef.child(item.asin).update(updates).catch(() => {})
          ];
          await Promise.all(promises);
        } else {
          oosCount++;
          console.log(`${indexStr} [${item.asin}] ❌ CONFIRMED OUT OF STOCK (${res.availText || 'No buy box'})`);

          const updates = {
            inStock: false,
            isOutOfStock: true,
            outOfStock: true,
            availability: 'OutOfStock',
            productStatus: 'outOfStock',
            updateTimestamp: nowIso,
            updatedAt: nowIso,
            updatedatetime: nowMs
          };
          if (res.price) {
            updates.price = String(res.price);
            updates.currentPrice = Number(res.price);
          }
          if (res.mrp) updates.mrp = String(res.mrp);

          // Triple write to deals, productdeals, and staticRef nodes
          const promises = [
            productDealsDB.dealsRef.child(item.asin).update(updates).catch(() => {}),
            productDealsDB.productdealsRef.child(item.asin).update(updates).catch(() => {}),
            productDealsDB.staticRef.child(item.asin).update(updates).catch(() => {})
          ];
          await Promise.all(promises);
        }
        saveProgress();
      } catch (itemErr) {
        errorCount++;
        saveProgress();
        console.error(`${indexStr} [${item.asin}] Error during extraction: ${itemErr.message}`);
        if (/DevToolsActivePort|SessionNotCreated|invalid session id|disconnected/i.test(itemErr.message)) {
          console.warn('Recovering headless Chrome driver after session error...');
          try { await driver.quit(); } catch (_) {}
          await new Promise(r => setTimeout(r, 3000));
          try {
            driver = await safeCreateHeadlessDriver();
          } catch (dErr) {
            console.error('Failed to recover driver:', dErr.message);
          }
        }
      }
    }
  } finally {
    try {
      await driver.quit();
      console.log('Headless Chrome driver closed cleanly.');
    } catch (_) {}
  }

  console.log('====================================================');
  console.log('                  Summary Report                    ');
  console.log('====================================================');
  console.log(`Total Products Scanned : ${items.length}`);
  console.log(`Restored to In Stock   : ${inStockCount}`);
  console.log(`Confirmed Out of Stock : ${oosCount}`);
  console.log(`Errors / Blocked       : ${errorCount}`);
  console.log('====================================================');
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
