'use strict';

const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');
const { couponDB } = require('../database/firebaseDB/couponDB');
const { cleanMerchantUrl, buildCuelinksDeeplink } = require('./cuelinksService');

const logger = getModuleLogger('coupon-extractor');

const AMAZON_TAG = process.env.AMAZON_TAG || 'dealshubglo0c-21';

function stripHtml(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<li[^>]*>/gi, ' • ')
    .replace(/<\/li>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePlatformKey(storeName = '', url = '') {
  const s = `${storeName} ${url}`.toLowerCase();
  if (s.includes('amazon')) return 'amazon';
  if (s.includes('flipkart')) return 'flipkart';
  if (s.includes('myntra')) return 'myntra';
  if (s.includes('ajio')) return 'ajio';
  return 'other';
}

function normalizeCategory(rawCategories = [], title = '', store = '') {
  const names = (Array.isArray(rawCategories) ? rawCategories : [])
    .map((c) => (typeof c === 'string' ? c : c?.name))
    .filter(Boolean);

  const joined = `${names.join(' ')} ${title} ${store}`.toLowerCase();

  if (/fashion|apparel|clothing|ethnic|kurta|saree|footwear|shoes|sneaker|biba|libas|bewakoof|pantaloons|uniqlo|ajio|myntra/i.test(joined)) {
    return 'Fashion';
  }
  if (/electronic|mobile|phone|laptop|audio|earbud|headphone|tv|camera|boat|noise|gonoise|gadget|watch|smartwatch/i.test(joined)) {
    return 'Electronics';
  }
  if (/beauty|cosmetic|skin|hair|makeup|nykaa|dot & key|face wash|serum|perfume|grooming|perfora/i.test(joined)) {
    return 'Beauty & Personal Care';
  }
  if (/home|kitchen|furniture|mattress|sleepwell|pepperfry|furlenco|decor|appliance/i.test(joined)) {
    return 'Home & Kitchen';
  }
  if (/travel|flight|hotel|bus|train|klook|airindia|rail|trip\.com|gostops/i.test(joined)) {
    return 'Travel';
  }
  if (/health|fitness|nutrition|protein|muscleblaze|healthkart|nutrabay|wellbeing|pharmacy/i.test(joined)) {
    return 'Health & Fitness';
  }
  if (/baby|kids|toy|diaper|firstcry|r for rabbit/i.test(joined)) {
    return 'Baby & Kids';
  }
  if (/auto|car|bike|tyre|helmet/i.test(joined)) {
    return 'Automotive';
  }
  if (/food|grocery|coffee|tea|snack/i.test(joined)) {
    return 'Grocery & Food';
  }
  if (names[0] && names[0].toLowerCase() !== 'others' && names[0].toLowerCase() !== 'services') {
    return names[0];
  }
  return 'General';
}

function extractDiscountText({ title = '', description = '', percentOff = null, price = null, couponPrice = null, rawDiscount = '' } = {}) {
  if (rawDiscount && String(rawDiscount).trim()) {
    return String(rawDiscount).trim();
  }
  if (price && couponPrice && price > couponPrice) {
    const saveAmt = Math.round(price - couponPrice);
    const savePct = Math.round(((price - couponPrice) / price) * 100);
    if (savePct >= 2) return `Save ₹${saveAmt} (${savePct}% Coupon)`;
    return `Save ₹${saveAmt}`;
  }
  if (percentOff && Number(percentOff) > 0) {
    return `${Math.round(Number(percentOff))}% OFF`;
  }

  const text = `${title} ${description}`;
  const pctMatch = text.match(/(?:up\s*to|extra|flat)?\s*\d{1,2}%\s*off/i);
  if (pctMatch) return pctMatch[0].replace(/\s+/g, ' ').trim().toUpperCase();

  const flatRsMatch = text.match(/(?:flat|extra|save|get)\s*(?:₹|rs\.?)\s*\d[\d,]*(?:\s*off)?/i);
  if (flatRsMatch) return flatRsMatch[0].replace(/\s+/g, ' ').trim();

  const rsMatch = text.match(/(?:₹|rs\.?)\s*\d[\d,]*\s*off/i);
  if (rsMatch) return rsMatch[0].replace(/\s+/g, ' ').trim();

  return 'Special Offer';
}

function buildVerifiedAffiliateUrl(rawUrl, platformKey, productCode = null) {
  const cleanUrl = cleanMerchantUrl(rawUrl || '');
  if (!cleanUrl) return '';

  if (platformKey === 'amazon' || cleanUrl.includes('amazon.in') || cleanUrl.includes('amazon.com')) {
    const asin = productCode || (cleanUrl.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i) || [])[1];
    if (asin) {
      return `https://www.amazon.in/dp/${asin}?tag=${AMAZON_TAG}`;
    }
    try {
      const u = new URL(cleanUrl);
      u.searchParams.set('tag', AMAZON_TAG);
      return u.toString();
    } catch {
      return cleanUrl.includes('?') ? `${cleanUrl}&tag=${AMAZON_TAG}` : `${cleanUrl}?tag=${AMAZON_TAG}`;
    }
  }

  return buildCuelinksDeeplink(cleanUrl);
}

/**
 * Source 1: Cuelinks v3 Offers/Coupons API + v2 enrichment (merchant logos & big-4 deals)
 */
async function extractCuelinksCoupons({ maxCouponPages = 5, maxOfferPages = 2 } = {}) {
  const apiKey = (process.env.CUELINKS_API_KEY || process.env.REACT_APP_CUELINKS_API_KEY || '').trim();
  if (!apiKey || apiKey === 'YOUR_CUELINKS_API_KEY_HERE') {
    throw new Error('CUELINKS_API_KEY is not configured');
  }

  const v2ById = new Map();
  const logoByCampaignId = new Map();

  // Fetch v2 offers for image_url + original merchant URL enrichment
  try {
    for (let page = 1; page <= 3; page++) {
      const res = await fetch(`https://www.cuelinks.com/api/v2/offers.json?per_page=100&page=${page}`, {
        headers: { Authorization: `Token token=${apiKey}` },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) break;
      const data = await res.json();
      const offers = Array.isArray(data?.offers) ? data.offers : [];
      if (offers.length === 0) break;
      for (const o of offers) {
        if (o?.id) v2ById.set(o.id, o);
        if (o?.camapign_id && o?.image_url && !logoByCampaignId.has(o.camapign_id)) {
          logoByCampaignId.set(o.camapign_id, o.image_url);
        }
      }
    }
  } catch (err) {
    logger.warn('Cuelinks v2 enrichment partial failure:', { error: err.message });
  }

  // Also fetch campaigns list for any missing merchant logos
  try {
    const campRes = await fetch('https://www.cuelinks.com/api/v2/campaigns.json?per_page=250&page=1', {
      headers: { Authorization: `Token token=${apiKey}` },
      signal: AbortSignal.timeout(12000)
    });
    if (campRes.ok) {
      const campData = await campRes.json();
      for (const c of campData?.campaigns || []) {
        if (c?.id && c?.image && !logoByCampaignId.has(c.id)) {
          logoByCampaignId.set(c.id, c.image);
        }
      }
    }
  } catch (err) {
    logger.warn('Cuelinks campaigns logo fetch warning:', { error: err.message });
  }

  const rawItems = [];

  // 1A. Fetch dedicated coupons (offer_type=coupon)
  for (let page = 1; page <= maxCouponPages; page++) {
    const res = await fetch(`https://developers.cuelinks.com/pub_api/v3/offers?offer_type=coupon&per_page=100&page=${page}`, {
      headers: { Authorization: `Token ${apiKey}` },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      if (page === 1) throw new Error(`Cuelinks v3 coupons HTTP ${res.status}`);
      break;
    }
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];
    if (list.length === 0) break;
    rawItems.push(...list);
    if (payload?.meta && !payload.meta.next_page) break;
  }

  // 1B. Fetch top general offers for big Indian e-commerce stores (Amazon/Flipkart/Myntra/Ajio)
  for (let page = 1; page <= maxOfferPages; page++) {
    try {
      const res = await fetch(`https://developers.cuelinks.com/pub_api/v3/offers?per_page=100&page=${page}`, {
        headers: { Authorization: `Token ${apiKey}` },
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) break;
      const payload = await res.json();
      const list = Array.isArray(payload?.data) ? payload.data : [];
      if (list.length === 0) break;
      for (const item of list) {
        const isCoupon = Boolean(item?.coupon_code && String(item.coupon_code).trim()) || item?.offer_type === 'coupon';
        const isMajorStore = /amazon|flipkart|myntra|ajio|tata|nykaa|croma/i.test(item?.campaign_name || '');
        if (isCoupon || isMajorStore) {
          rawItems.push(item);
        }
      }
      if (payload?.meta && !payload.meta.next_page) break;
    } catch (_) {
      break;
    }
  }

  // Deduplicate by Cuelinks offer id and normalize
  const deduped = new Map();
  const nowIso = new Date().toISOString();

  for (const item of rawItems) {
    if (!item || !item.id || !item.title) continue;
    if (item.status && String(item.status).toLowerCase() !== 'live') continue;

    const v2 = v2ById.get(item.id);
    const store = String(item.campaign_name || v2?.campaign || 'Partner Store').trim();
    const cleanTargetUrl = cleanMerchantUrl(v2?.url || item.tracking_url || '');
    const platformKey = normalizePlatformKey(store, cleanTargetUrl);

    const trackingUrl = (item.tracking_url && item.tracking_url.includes('cid='))
      ? item.tracking_url
      : buildVerifiedAffiliateUrl(cleanTargetUrl, platformKey);

    const code = item.coupon_code ? String(item.coupon_code).trim() : '';
    const categories = (Array.isArray(item.categories) ? item.categories : [])
      .map((c) => c?.name)
      .filter(Boolean);
    const desc = stripHtml(item.description || v2?.description || '');
    const terms = stripHtml(item.terms || v2?.terms_and_condition || '');
    const imageUrl = v2?.image_url || logoByCampaignId.get(item.campaign_id) || '';

    deduped.set(`cuelinks_${item.id}`, {
      id: `cuelinks_${item.id}`,
      source: 'cuelinks',
      store,
      platformKey,
      title: String(item.title).trim(),
      description: desc,
      terms,
      couponCode: code,
      couponType: code ? 'code' : 'deal',
      discountText: extractDiscountText({
        title: item.title,
        description: desc,
        percentOff: item.percent_off,
        price: item.original_price,
        couponPrice: item.discount_price
      }),
      category: normalizeCategory(categories, item.title, store),
      categories,
      url: cleanTargetUrl || trackingUrl,
      affiliateUrl: platformKey === 'amazon'
        ? buildVerifiedAffiliateUrl(cleanTargetUrl || trackingUrl, 'amazon')
        : trackingUrl,
      imageUrl,
      price: item.original_price ? Number(item.original_price) : null,
      originalPrice: item.original_price ? Number(item.original_price) : null,
      couponPrice: item.discount_price ? Number(item.discount_price) : null,
      productCode: null,
      startDate: item.start_date || null,
      endDate: item.end_date || null,
      isActive: true,
      isVerified: true,
      extractedAt: nowIso
    });
  }

  return Array.from(deduped.values());
}

/**
 * Create fresh unauthenticated headless Chrome WebDriver (never port 9222)
 */
async function createHeadlessDriver() {
  const { Builder } = require('selenium-webdriver');
  const chrome = require('selenium-webdriver/chrome');

  const options = new chrome.Options();
  options.addArguments(
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--window-size=1920,1080',
    '--disable-blink-features=AutomationControlled',
    '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  options.excludeSwitches(['enable-automation']);

  return await new Builder().forBrowser('chrome').setChromeOptions(options).build();
}

function parsePriceNumber(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/,/g, '');
  const m = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Source 2: Amazon Coupons Page (https://www.amazon.in/coupons)
 * Uses fresh headless Chrome (never port 9222 per Amazon scraping rules).
 */
async function extractAmazonCouponsWithDriver(driver, { maxItems = 40 } = {}) {
  const nowIso = new Date().toISOString();
  await driver.get('https://www.amazon.in/coupons');
  await driver.sleep(4000);

  // Scroll to render lazy-loaded coupon cards
  for (let i = 0; i < 3; i++) {
    await driver.executeScript('window.scrollBy(0, 900);').catch(() => {});
    await driver.sleep(1000);
  }

  const rawCards = await driver.executeScript(() => {
    const cards = Array.from(
      document.querySelectorAll('[data-testid="product-card"], [class*="ProductCard-module__card"], [class*="DealGridItem"]')
    );
    const results = [];
    const seenHref = new Set();

    for (const card of cards) {
      const linkEl = card.querySelector('a[href*="/dp/"], a[href*="/gp/product/"], a[href]');
      const href = linkEl ? linkEl.href : '';
      if (!href || seenHref.has(href)) continue;

      const text = (card.innerText || '').replace(/\s+/g, ' ').trim();
      if (!/coupon/i.test(text)) continue;

      seenHref.add(href);
      const img = card.querySelector('img')?.src || '';

      // Extract Amazon "You pay ₹X with coupon", "Price: ₹Y", "M.R.P: ₹Z"
      const couponPayMatch = text.match(/You pay\s*(?:₹|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)\s*with coupon/i);
      const priceMatch = text.match(/Price:\s*(?:₹|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i);
      const mrpMatch = text.match(/M\.R\.P:\s*(?:₹|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i);

      // Clean title by stripping price/coupon prefixes
      let title = text
        .replace(/You pay\s*(?:₹|Rs\.?)\s*[\d,.]+\s*with coupon/gi, '')
        .replace(/Price:\s*(?:₹|Rs\.?)\s*[\d,.]+/gi, '')
        .replace(/M\.R\.P\s*:?\s*(?:₹|Rs\.?)?\s*[\d,.]*/gi, '')
        .replace(/(?:₹|Rs\.?)\s*[\d,]+(?:\s*\.\s*\d{2})?/g, '')
        .replace(/Limited time deal/gi, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!title || title.length < 6) {
        title = card.querySelector('img')?.alt || 'Amazon Coupon Deal';
      }

      results.push({
        href,
        img,
        title: title.slice(0, 160),
        couponPayRaw: couponPayMatch ? couponPayMatch[1] : null,
        priceRaw: priceMatch ? priceMatch[1] : null,
        mrpRaw: mrpMatch ? mrpMatch[1] : null,
        rawText: text.slice(0, 260)
      });
    }
    return results;
  });

  const coupons = [];
  for (const item of (rawCards || []).slice(0, maxItems)) {
    const asinMatch = item.href.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    const asin = asinMatch ? asinMatch[1].toUpperCase() : null;
    if (!asin) continue;

    const cleanUrl = `https://www.amazon.in/dp/${asin}`;
    const affiliateUrl = buildVerifiedAffiliateUrl(cleanUrl, 'amazon', asin);
    const couponPrice = parsePriceNumber(item.couponPayRaw);
    const price = parsePriceNumber(item.priceRaw);
    const originalPrice = parsePriceNumber(item.mrpRaw) || price;

    const discountText = extractDiscountText({
      title: item.title,
      price,
      couponPrice
    });

    coupons.push({
      id: `amazon_coupon_${asin}`,
      source: 'amazon',
      store: 'Amazon',
      platformKey: 'amazon',
      title: item.title,
      description: couponPrice && price
        ? `Clip Amazon coupon on product page: pay ₹${couponPrice} instead of ₹${price}${originalPrice ? ` (MRP ₹${originalPrice})` : ''}.`
        : item.rawText,
      terms: 'Clip coupon checkbox on Amazon product page before adding to cart.',
      couponCode: '',
      couponType: 'clip',
      discountText: discountText === 'Special Offer' ? 'Amazon Coupon' : discountText,
      category: normalizeCategory([], item.title, 'Amazon'),
      categories: ['Amazon Coupons'],
      url: cleanUrl,
      affiliateUrl,
      imageUrl: item.img || '',
      price,
      originalPrice,
      couponPrice,
      productCode: asin,
      startDate: nowIso.slice(0, 10),
      endDate: null,
      isActive: true,
      isVerified: true,
      extractedAt: nowIso
    });
  }

  return coupons;
}

/**
 * Source 3: Flipkart, Myntra & Ajio Store Pages (best-effort browser extraction)
 */
async function extractStorePageCouponsWithDriver(driver) {
  const nowIso = new Date().toISOString();
  const collected = [];

  // 3A. Flipkart Offers Store
  try {
    await driver.get('https://www.flipkart.com/offers-store');
    await driver.sleep(3500);
    const fkItems = await driver.executeScript(() => {
      const out = [];
      const seen = new Set();
      const anchors = Array.from(document.querySelectorAll('a[href]'));
      for (const a of anchors) {
        const href = a.href || '';
        const txt = (a.innerText || a.querySelector('img')?.alt || '').replace(/\s+/g, ' ').trim();
        if (!href || !txt || txt.length < 10 || txt.length > 180) continue;
        if (/faq|help|support|privacy|terms|login|signup/i.test(href + ' ' + txt)) continue;
        const hasDealValue = /\b(?:\d{1,2}%\s*off|flat\s*(?:₹|rs\.?)\s*\d+|extra\s*\d{1,2}%\s*off|save\s*(?:₹|rs\.?)\s*\d+|up\s*to\s*\d{1,2}%\s*off)\b/i.test(txt);
        const codeMatch = txt.match(/(?:use\s*code|promo\s*code|coupon\s*code|code)[:\s]+([A-Z0-9]{4,16})/i);
        if (!hasDealValue && !codeMatch) continue;
        if (seen.has(txt)) continue;
        seen.add(txt);
        out.push({
          title: txt.slice(0, 140),
          href,
          img: a.querySelector('img')?.src || '',
          code: codeMatch ? codeMatch[1].toUpperCase() : ''
        });
        if (out.length >= 15) break;
      }
      return out;
    });

    for (let i = 0; i < (fkItems || []).length; i++) {
      const it = fkItems[i];
      const cleanUrl = cleanMerchantUrl(it.href);
      const idSlug = (it.code || it.title).replace(/[^a-z0-9]+/gi, '_').slice(0, 40).toLowerCase();
      collected.push({
        id: `flipkart_store_${idSlug}_${i}`,
        source: 'flipkart',
        store: 'Flipkart',
        platformKey: 'flipkart',
        title: it.title,
        description: `Live Flipkart store offer: ${it.title}`,
        terms: 'Applicable on eligible Flipkart products during offer period.',
        couponCode: it.code || '',
        couponType: it.code ? 'code' : 'deal',
        discountText: extractDiscountText({ title: it.title }),
        category: normalizeCategory([], it.title, 'Flipkart'),
        categories: ['Flipkart Offers'],
        url: cleanUrl,
        affiliateUrl: buildVerifiedAffiliateUrl(cleanUrl, 'flipkart'),
        imageUrl: it.img || '',
        price: null,
        originalPrice: null,
        couponPrice: null,
        productCode: null,
        startDate: nowIso.slice(0, 10),
        endDate: null,
        isActive: true,
        isVerified: true,
        extractedAt: nowIso
      });
    }
  } catch (err) {
    logger.warn('Flipkart store coupon extraction warning:', { error: err.message });
  }

  // 3B. Myntra Sale / Offer Strips
  try {
    await driver.get('https://www.myntra.com/shop/sale');
    await driver.sleep(3500);
    const myntraItems = await driver.executeScript(() => {
      const out = [];
      const seen = new Set();
      const textBlocks = Array.from(document.querySelectorAll('a[href], [class*="coupon"], [class*="banner"], [class*="offer"]'));
      for (const el of textBlocks) {
        const txt = (el.innerText || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length < 10 || txt.length > 180) continue;
        if (/faq|help|how do i|terms|privacy|login/i.test(txt)) continue;
        const anchor = el.tagName === 'A' ? el : el.closest('a');
        const href = anchor?.href || 'https://www.myntra.com/shop/sale';
        const codeMatch = txt.match(/(?:use\s*code|promo\s*code|coupon\s*code|code)[:\s]+([A-Z0-9]{4,16})/i) || txt.match(/\b(MYNTRA\d+|EXTRA\d+|FLAT\d+)\b/i);
        const hasDealValue = /\b(?:\d{1,2}%\s*off|flat\s*(?:₹|rs\.?)\s*\d+|extra\s*\d{1,2}%\s*off|up\s*to\s*\d{1,2}%\s*off)\b/i.test(txt);
        if (!hasDealValue && !codeMatch) continue;
        if (seen.has(txt)) continue;
        seen.add(txt);
        out.push({
          title: txt.slice(0, 140),
          href,
          img: el.querySelector('img')?.src || '',
          code: codeMatch ? codeMatch[1].toUpperCase() : ''
        });
        if (out.length >= 12) break;
      }
      return out;
    });

    for (let i = 0; i < (myntraItems || []).length; i++) {
      const it = myntraItems[i];
      const cleanUrl = cleanMerchantUrl(it.href);
      const idSlug = (it.code || it.title).replace(/[^a-z0-9]+/gi, '_').slice(0, 40).toLowerCase();
      collected.push({
        id: `myntra_store_${idSlug}_${i}`,
        source: 'myntra',
        store: 'Myntra',
        platformKey: 'myntra',
        title: it.title,
        description: `Myntra offer: ${it.title}`,
        terms: 'Apply coupon on Myntra bag/checkout if code is shown.',
        couponCode: it.code || '',
        couponType: it.code ? 'code' : 'deal',
        discountText: extractDiscountText({ title: it.title }),
        category: 'Fashion',
        categories: ['Myntra Offers'],
        url: cleanUrl,
        affiliateUrl: buildVerifiedAffiliateUrl(cleanUrl, 'myntra'),
        imageUrl: it.img || '',
        price: null,
        originalPrice: null,
        couponPrice: null,
        productCode: null,
        startDate: nowIso.slice(0, 10),
        endDate: null,
        isActive: true,
        isVerified: true,
        extractedAt: nowIso
      });
    }
  } catch (err) {
    logger.warn('Myntra coupon extraction warning:', { error: err.message });
  }

  // 3C. Ajio Store Coupons (best-effort: Akamai WAF may block datacenter IPs, succeeds on residential local daemon)
  try {
    await driver.get('https://www.ajio.com/shop/sale');
    await driver.sleep(3500);
    const ajioCheck = await driver.executeScript(() => ({
      title: document.title || '',
      body: (document.body?.innerText || '').slice(0, 200)
    }));

    if (!/access denied/i.test(ajioCheck.title) && !/access denied/i.test(ajioCheck.body)) {
      const ajioItems = await driver.executeScript(() => {
        const out = [];
        const seen = new Set();
        const els = Array.from(document.querySelectorAll('a[href], [class*="coupon"], [class*="promo"]'));
        for (const el of els) {
          const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!txt || txt.length < 10 || txt.length > 180) continue;
          if (/faq|how do i|terms|privacy|login|coupon-faq/i.test((el.href || '') + ' ' + txt)) continue;
          const anchor = el.tagName === 'A' ? el : el.closest('a');
          const href = anchor?.href || 'https://www.ajio.com/shop/sale';
          const codeMatch = txt.match(/(?:use\s*code|promo\s*code|coupon\s*code|code)[:\s]+([A-Z0-9]{4,16})/i);
          const hasDealValue = /\b(?:\d{1,2}%\s*off|flat\s*(?:₹|rs\.?)\s*\d+|extra\s*\d{1,2}%\s*off|up\s*to\s*\d{1,2}%\s*off)\b/i.test(txt);
          if (!hasDealValue && !codeMatch) continue;
          if (seen.has(txt)) continue;
          seen.add(txt);
          out.push({
            title: txt.slice(0, 140),
            href,
            img: el.querySelector('img')?.src || '',
            code: codeMatch ? codeMatch[1].toUpperCase() : ''
          });
          if (out.length >= 12) break;
        }
        return out;
      });

      for (let i = 0; i < (ajioItems || []).length; i++) {
        const it = ajioItems[i];
        const cleanUrl = cleanMerchantUrl(it.href);
        const idSlug = (it.code || it.title).replace(/[^a-z0-9]+/gi, '_').slice(0, 40).toLowerCase();
        collected.push({
          id: `ajio_store_${idSlug}_${i}`,
          source: 'ajio',
          store: 'Ajio',
          platformKey: 'ajio',
          title: it.title,
          description: `Ajio coupon/offer: ${it.title}`,
          terms: 'Apply coupon in Ajio bag at checkout.',
          couponCode: it.code || '',
          couponType: it.code ? 'code' : 'deal',
          discountText: extractDiscountText({ title: it.title }),
          category: 'Fashion',
          categories: ['Ajio Offers'],
          url: cleanUrl,
          affiliateUrl: buildVerifiedAffiliateUrl(cleanUrl, 'ajio'),
          imageUrl: it.img || '',
          price: null,
          originalPrice: null,
          couponPrice: null,
          productCode: null,
          startDate: nowIso.slice(0, 10),
          endDate: null,
          isActive: true,
          isVerified: true,
          extractedAt: nowIso
        });
      }
    } else {
      logger.info('Ajio storefront returned Akamai Access Denied in current IP context; relying on Cuelinks Ajio coupons & catalog.');
    }
  } catch (err) {
    logger.warn('Ajio store coupon extraction warning:', { error: err.message });
  }

  return collected;
}

/**
 * Source 4: Catalog Product Coupons from Firebase (/deals & /productdeals)
 * Extracts products across Amazon, Flipkart, Myntra, Ajio that carry live coupon tags.
 */
async function extractCatalogProductCoupons({ maxItems = 50 } = {}) {
  const db = couponDB.getDb();
  if (!db) return [];

  const nowIso = new Date().toISOString();
  const collected = new Map();

  for (const node of ['deals', 'productdeals']) {
    try {
      const snap = await Promise.race([
        db.ref(node).limitToLast(350).once('value'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Catalog read timeout')), 9000))
      ]);
      const data = snap.val() || {};

      for (const [key, prod] of Object.entries(data)) {
        if (!prod || prod.outOfStock === true || prod.isOutOfStock === true) continue;
        const couponStr = String(prod.coupon || prod.couponAmount || '').trim();
        const offersArr = Array.isArray(prod.offers) ? prod.offers.map((o) => String(o || '')).join(' ') : '';
        const promoText = `${couponStr} ${offersArr}`.trim();

        if (!promoText || !/(?:coupon|save\s*(?:₹|rs\.?|\d+%)|use code|voucher)/i.test(promoText)) {
          continue;
        }

        const rawUrl = prod.productUrl || prod.url || prod.links?.avinashbmv || '';
        const store = prod.storeType || '';
        const platformKey = normalizePlatformKey(store, rawUrl);
        if (platformKey === 'other') continue;

        const storeLabel = platformKey.charAt(0).toUpperCase() + platformKey.slice(1);
        const codeMatch = promoText.match(/(?:code|coupon)[:\s]+([A-Z0-9]{4,16})/i);
        const code = codeMatch ? codeMatch[1].toUpperCase() : '';
        const productCode = prod.productCode || prod.asin || key;
        const id = `catalog_${platformKey}_${String(productCode).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        if (collected.has(id)) continue;

        const cleanUrl = cleanMerchantUrl(rawUrl);
        const affiliateUrl = prod.links?.avinashbmv || buildVerifiedAffiliateUrl(cleanUrl, platformKey, productCode);
        const img = Array.isArray(prod.images) ? prod.images[0] : (prod.photo || prod.image || '');

        collected.set(id, {
          id,
          source: platformKey,
          store: storeLabel,
          platformKey,
          title: String(prod.title || prod.productName || `${storeLabel} Coupon Deal`).trim().slice(0, 160),
          description: couponStr || promoText.slice(0, 220),
          terms: `Extracted from live ${storeLabel} product listing.`,
          couponCode: code,
          couponType: code ? 'code' : (platformKey === 'amazon' ? 'clip' : 'deal'),
          discountText: extractDiscountText({ rawDiscount: couponStr, title: promoText }),
          category: normalizeCategory([prod.category], prod.title, storeLabel),
          categories: prod.category ? [prod.category] : [storeLabel],
          url: cleanUrl || affiliateUrl,
          affiliateUrl,
          imageUrl: img || '',
          price: prod.price ? Number(prod.price) : null,
          originalPrice: prod.mrp ? Number(prod.mrp) : null,
          couponPrice: null,
          productCode: String(productCode),
          startDate: nowIso.slice(0, 10),
          endDate: null,
          isActive: true,
          isVerified: true,
          extractedAt: nowIso
        });

        if (collected.size >= maxItems) break;
      }
    } catch (err) {
      logger.warn(`Catalog coupon scan warning on ${node}:`, { error: err.message });
    }
    if (collected.size >= maxItems) break;
  }

  return Array.from(collected.values());
}

/**
 * Orchestrates extraction across Cuelinks API, Store Pages (headless Chrome), and Catalog,
 * then syncs to Firebase RTDB + local JSON snapshot.
 */
async function extractAndSyncCoupons({
  sources = 'all',
  skipBrowser = false,
  notifyTelegram = true
} = {}) {
  const startedAt = Date.now();
  const isCloudRender = process.env.RENDER === 'true';
  const allowBrowser = !skipBrowser && !isCloudRender;

  const requestedSet = new Set(
    sources === 'all'
      ? ['cuelinks', 'amazon', 'flipkart', 'myntra', 'ajio', 'catalog']
      : String(sources).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  );

  const allCoupons = [];
  const sourceCounts = {};
  const succeededSources = [];
  const errors = {};

  // 1. Cuelinks Offers/Coupons API
  if (requestedSet.has('cuelinks')) {
    try {
      const cuelinksCoupons = await extractCuelinksCoupons();
      allCoupons.push(...cuelinksCoupons);
      sourceCounts.cuelinks = cuelinksCoupons.length;
      if (cuelinksCoupons.length > 0) succeededSources.push('cuelinks');
      logger.info(`Extracted ${cuelinksCoupons.length} coupons from Cuelinks API.`);
    } catch (err) {
      errors.cuelinks = err.message;
      logger.error('Cuelinks coupon extraction failed:', { error: err.message });
    }
  }

  // 2. Browser-based Store Coupons (Amazon / Flipkart / Myntra / Ajio)
  const needsBrowser = allowBrowser && (
    requestedSet.has('amazon') ||
    requestedSet.has('flipkart') ||
    requestedSet.has('myntra') ||
    requestedSet.has('ajio')
  );

  if (needsBrowser) {
    let driver = null;
    try {
      driver = await createHeadlessDriver();

      if (requestedSet.has('amazon')) {
        try {
          const amzCoupons = await extractAmazonCouponsWithDriver(driver);
          allCoupons.push(...amzCoupons);
          sourceCounts.amazon = amzCoupons.length;
          if (amzCoupons.length > 0) succeededSources.push('amazon');
          logger.info(`Extracted ${amzCoupons.length} coupons from Amazon.in/coupons.`);
        } catch (err) {
          errors.amazon = err.message;
          logger.warn('Amazon coupon extraction failed:', { error: err.message });
        }
      }

      if (requestedSet.has('flipkart') || requestedSet.has('myntra') || requestedSet.has('ajio')) {
        try {
          const storeCoupons = await extractStorePageCouponsWithDriver(driver);
          for (const c of storeCoupons) {
            if (requestedSet.has(c.source)) {
              allCoupons.push(c);
              sourceCounts[c.source] = (sourceCounts[c.source] || 0) + 1;
              if (!succeededSources.includes(c.source)) succeededSources.push(c.source);
            }
          }
          logger.info(`Extracted ${storeCoupons.length} coupons from store offer pages.`);
        } catch (err) {
          errors.storePages = err.message;
          logger.warn('Store pages coupon extraction warning:', { error: err.message });
        }
      }
    } catch (driverErr) {
      errors.browser = driverErr.message;
      logger.warn('Headless Chrome launch failed for store coupons:', { error: driverErr.message });
    } finally {
      if (driver) {
        await driver.quit().catch(() => {});
      }
    }
  }

  // 3. Catalog Product Coupons (Firebase /deals & /productdeals)
  if (requestedSet.has('catalog')) {
    try {
      const catalogCoupons = await extractCatalogProductCoupons();
      allCoupons.push(...catalogCoupons);
      sourceCounts.catalog = catalogCoupons.length;
      logger.info(`Extracted ${catalogCoupons.length} product-level coupons from catalog DB.`);
    } catch (err) {
      errors.catalog = err.message;
      logger.warn('Catalog coupon extraction warning:', { error: err.message });
    }
  }

  // Sync to Firebase RTDB + local JSON
  const syncResult = await couponDB.syncCoupons(allCoupons, {
    succeededSources,
    sourceCounts,
    errors
  });

  // Optional Telegram notification dispatch for newly added coupons
  let notificationResult = { skipped: true, reason: 'disabled' };
  if (notifyTelegram && syncResult.newlyAddedCoupons.length > 0) {
    try {
      const { notifyNewCoupons } = require('./couponNotificationService');
      notificationResult = await notifyNewCoupons(syncResult.newlyAddedCoupons, {
        totalActive: syncResult.meta.activeCount
      });
    } catch (notifErr) {
      logger.warn('Coupon Telegram notification warning:', { error: notifErr.message });
      notificationResult = { skipped: true, error: notifErr.message };
    }
  }

  return {
    success: true,
    durationMs: Date.now() - startedAt,
    extractedCount: allCoupons.length,
    newlyAddedCount: syncResult.newlyAddedCoupons.length,
    meta: syncResult.meta,
    notificationResult
  };
}

module.exports = {
  extractCuelinksCoupons,
  extractCatalogProductCoupons,
  extractAndSyncCoupons,
  buildVerifiedAffiliateUrl,
  extractDiscountText,
  normalizeCategory,
  normalizePlatformKey
};
