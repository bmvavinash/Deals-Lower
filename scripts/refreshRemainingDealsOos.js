/**
 * scripts/refreshRemainingDealsOos.js
 * High-priority focused sweeper for the remaining 177 Amazon deals in the `deals` node.
 * Scrapes live price and stock status via headless Chrome and updates `deals`, `productdeals`,
 * and `productdeals_static` in Firebase RTDB.
 */

'use strict';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const https = require('https');
const { By } = require('selenium-webdriver');
const { createHeadlessChromeDriver } = require('../utils/seleniumDriver');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function main() {
  console.log('Fetching remaining OOS Amazon deals from deals node...');
  const deals = await fetchJson('https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app/deals.json?orderBy=%22storeType%22&equalTo=%22Amazon%22');

  const targets = [];
  for (const [key, val] of Object.entries(deals || {})) {
    if (!val) continue;
    const isOos = Boolean(
      val.isOutOfStock === true ||
      val.outOfStock === true ||
      val.inStock === false ||
      val.availability === 'OutOfStock' ||
      !val.price || val.price === '0'
    );
    if (!isOos) continue;

    let asin = (key.length === 10 && key.startsWith('B0')) ? key : val.productCode;
    if (!asin && (val.productUrl || val.url)) {
      const m = (val.productUrl || val.url).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      if (m && m[1].startsWith('B0')) asin = m[1];
    }
    if (asin) {
      targets.push({ key, asin, title: val.title || '', currentPrice: val.price || '' });
    }
  }

  console.log(`Found ${targets.length} targets in deals node.`);
  const driver = await createHeadlessChromeDriver();

  let inStockCount = 0;
  let oosCount = 0;

  try {
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      const indexStr = `[${i + 1}/${targets.length}]`;
      const url = `https://www.amazon.in/dp/${item.asin}`;

      try {
        await driver.get(url);
      } catch (e) {
        try { await driver.executeScript('window.stop();'); } catch (_) {}
      }

      await driver.sleep(1500);

      const pageTitle = await driver.getTitle().catch(() => '');
      if (/Robot Check|Access Denied/i.test(pageTitle)) {
        console.warn(`${indexStr} [${item.asin}] Blocked. Waiting 4s...`);
        await new Promise(r => setTimeout(r, 4000));
        continue;
      }

      // Price extraction
      let price = null;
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

      // MRP extraction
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

      // Stock check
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

      const isInStock = !isExplicitlyUnavailable && (hasAddToCart || hasBuyNow || availText.includes('in stock') || (price && Number(price) > 0));

      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      if (isInStock && price) {
        inStockCount++;
        console.log(`${indexStr} [${item.asin}] ✅ IN STOCK -> ₹${price} (MRP: ₹${mrp || 'N/A'}) - ${item.title.slice(0, 40)}`);

        const updates = {
          price: String(price),
          currentPrice: Number(price),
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
        if (mrp) updates.mrp = String(mrp);

        await Promise.all([
          productDealsDB.dealsRef.child(item.key).update(updates).catch(() => {}),
          productDealsDB.productdealsRef.child(item.asin).update(updates).catch(() => {}),
          productDealsDB.staticRef.child(item.asin).update(updates).catch(() => {})
        ]);
      } else {
        oosCount++;
        console.log(`${indexStr} [${item.asin}] ❌ CONFIRMED OOS (${availText.slice(0, 30) || 'Unavailable'})`);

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
        if (price) {
          updates.price = String(price);
          updates.currentPrice = Number(price);
        }
        if (mrp) updates.mrp = String(mrp);

        await Promise.all([
          productDealsDB.dealsRef.child(item.key).update(updates).catch(() => {}),
          productDealsDB.productdealsRef.child(item.asin).update(updates).catch(() => {}),
          productDealsDB.staticRef.child(item.asin).update(updates).catch(() => {})
        ]);
      }
    }
  } finally {
    await driver.quit();
    console.log('Driver quit.');
  }

  console.log(`Finished deals sweep: ${inStockCount} restored to In Stock, ${oosCount} confirmed OOS.`);
}

main().catch(console.error);
