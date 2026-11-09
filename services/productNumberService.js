/**
 * services/productNumberService.js
 * 
 * Provides unique, sequential product number generation and indexing across all products.
 * Solves non-clickable YouTube / social links by generating a clean numeric identifier (e.g. 1001, 1042)
 * that viewers can easily type into the search bar or dedicated product number search page.
 * 
 * Firebase Realtime Database Data Model:
 * - /counters/lastProductNumber : Integer counter (starts at 1000; first assigned is 1001)
 * - /productNumbers/${num}      : { productCode, productNumber, storeType, title, price, dealUrl, assignedAt }
 * - /productCodeToNumber/${code}: num
 * - /deals/${code}/productNumber: num
 */

const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('productNumberService');

/**
 * Retrieves existing productNumber or allocates a new unique sequential number.
 * Thread-safe and atomic via Firebase RTDB transaction.
 * 
 * @param {string} productCode - Clean product identifier (e.g. ASIN, Flipkart PID)
 * @param {Object} metadata - Optional title, price, storeType for reverse index record
 * @returns {Promise<number|null>} - Unique product number
 */
async function getOrCreateProductNumber(productCode, metadata = {}) {
  if (!productCode) return null;
  const cleanCode = String(productCode).trim();
  if (!cleanCode) return null;

  if (!admin.apps.length) {
    logger.warn('Firebase Admin not initialized, cannot allocate productNumber');
    return null;
  }

  const db = admin.database();

  try {
    // 1. Check if mapping already exists in /productCodeToNumber/${cleanCode}
    const mappingSnap = await db.ref(`productCodeToNumber/${cleanCode}`).once('value');
    if (mappingSnap.exists() && mappingSnap.val()) {
      const existingNum = Number(mappingSnap.val());
      if (!isNaN(existingNum) && existingNum > 0) {
        return existingNum;
      }
    }

    // 2. Check if the deal itself already has productNumber in /deals/${cleanCode}
    const dealSnap = await db.ref(`deals/${cleanCode}/productNumber`).once('value');
    if (dealSnap.exists() && dealSnap.val()) {
      const existingNum = Number(dealSnap.val());
      if (!isNaN(existingNum) && existingNum > 0) {
        // Backfill reverse index mappings
        await Promise.all([
          db.ref(`productCodeToNumber/${cleanCode}`).set(existingNum),
          db.ref(`productNumbers/${existingNum}`).update({
            productCode: cleanCode,
            productNumber: existingNum,
            storeType: metadata.storeType || metadata.platform || '',
            title: metadata.title || '',
            price: metadata.price || null,
            updatedAt: new Date().toISOString()
          })
        ]);
        return existingNum;
      }
    }

    // 3. Atomically allocate next sequential product number
    const counterRef = db.ref('counters/lastProductNumber');
    const tx = await counterRef.transaction((current) => {
      // Start from 1000 so the first assigned number is 1001
      if (!current || typeof current !== 'number' || current < 1000) {
        return 1001;
      }
      return current + 1;
    });

    if (!tx.committed || !tx.snapshot.exists()) {
      throw new Error('Transaction was not committed for lastProductNumber');
    }

    const assignedNumber = tx.snapshot.val();

    // 4. Persist bidirectional index and metadata
    const indexData = {
      productCode: cleanCode,
      productNumber: assignedNumber,
      storeType: metadata.storeType || metadata.platform || '',
      title: metadata.title || '',
      price: metadata.price || null,
      mrp: metadata.mrp || metadata.originalPrice || null,
      discount: metadata.discount || null,
      photo: metadata.photo || metadata.image || (Array.isArray(metadata.images) && metadata.images[0]) || null,
      inStock: metadata.inStock !== false && !metadata.isOutOfStock,
      dealUrl: metadata.dealUrl || metadata.lowerdealUrl || `https://lowerdeal.com/p/${cleanCode}`,
      assignedAt: new Date().toISOString()
    };

    await Promise.all([
      db.ref(`productNumbers/${assignedNumber}`).set(indexData),
      db.ref(`productCodeToNumber/${cleanCode}`).set(assignedNumber),
      db.ref(`deals/${cleanCode}/productNumber`).set(assignedNumber)
    ]);

    logger.info(`✅ Assigned new unique productNumber #${assignedNumber} to [${cleanCode}]`, {
      productCode: cleanCode,
      productNumber: assignedNumber,
      title: metadata.title?.slice(0, 50)
    });

    return assignedNumber;
  } catch (err) {
    logger.error(`Failed to get or create productNumber for [${cleanCode}]`, { error: err.message });
    return null;
  }
}

/**
 * Resolves a product record by its unique productNumber.
 * 
 * @param {string|number} productNumber - The product number (e.g. 1042 or "#1042")
 * @returns {Promise<Object|null>} - Deal object or null
 */
async function getProductByNumber(productNumber) {
  if (!productNumber) return null;
  const num = parseInt(String(productNumber).replace(/[^0-9]/g, ''), 10);
  if (isNaN(num) || num <= 0) return null;

  if (!admin.apps.length) return null;
  const db = admin.database();

  try {
    // 1. Direct O(1) index lookup via /productNumbers/${num}
    const numSnap = await db.ref(`productNumbers/${num}`).once('value');
    if (numSnap.exists() && numSnap.val()) {
      const { productCode } = numSnap.val();
      if (productCode) {
        const dealSnap = await db.ref(`deals/${productCode}`).once('value');
        if (dealSnap.exists()) {
          const dealData = dealSnap.val();
          return {
            ...dealData,
            productCode,
            productNumber: num,
            lowerdealUrl: `https://lowerdeal.com/p/${productCode}`
          };
        }
      }
    }

    // 2. Fallback query /deals by orderByChild('productNumber')
    const querySnap = await db.ref('deals').orderByChild('productNumber').equalTo(num).limitToFirst(1).once('value');
    if (querySnap.exists()) {
      const deals = querySnap.val();
      const [pCode, deal] = Object.entries(deals)[0];
      return {
        ...deal,
        productCode: deal.productCode || pCode,
        productNumber: num,
        lowerdealUrl: `https://lowerdeal.com/p/${deal.productCode || pCode}`
      };
    }

    return null;
  } catch (err) {
    logger.error(`Error resolving product by number #${num}`, { error: err.message });
    return null;
  }
}

// In-memory cache for all product numbers list
let allProductNumbersCache = null;
let lastCacheTimestamp = 0;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Returns all assigned product numbers sorted in descending order (highest/newest first).
 * Allows viewers to pick from recently tagged YouTube deals directly.
 * 
 * @param {Object} options - { store, search, inStockOnly, limit, offset, forceRefresh }
 * @returns {Promise<{ total: number, items: Array }>}
 */
async function getAllProductNumbers(options = {}) {
  const now = Date.now();
  if (allProductNumbersCache && (now - lastCacheTimestamp) < CACHE_TTL_MS && !options.forceRefresh) {
    return filterAndSortProductNumbers(allProductNumbersCache, options);
  }

  if (!admin.apps.length) return { total: 0, items: [] };
  const db = admin.database();

  try {
    const snap = await db.ref('productNumbers').once('value');
    const val = snap.val() || {};
    const list = Object.entries(val).map(([numStr, item]) => {
      const num = Number(item.productNumber || numStr);
      return {
        ...item,
        productNumber: num,
        productCode: item.productCode || item.code || '',
        title: item.title || '',
        price: item.price != null ? item.price : null,
        mrp: item.mrp != null ? item.mrp : null,
        discount: item.discount != null ? item.discount : null,
        photo: item.photo || item.image || null,
        storeType: item.storeType || item.platform || 'Store',
        inStock: item.inStock !== false,
        dealUrl: item.dealUrl || `https://lowerdeal.com/p/${item.productCode}`
      };
    });

    // Strictly sort descending by productNumber so latest videos / newest products are on top
    list.sort((a, b) => b.productNumber - a.productNumber);

    allProductNumbersCache = list;
    lastCacheTimestamp = now;

    return filterAndSortProductNumbers(list, options);
  } catch (err) {
    logger.error('Error fetching all product numbers', { error: err.message });
    return allProductNumbersCache ? filterAndSortProductNumbers(allProductNumbersCache, options) : { total: 0, items: [] };
  }
}

function filterAndSortProductNumbers(list, { store, search, inStockOnly, limit, offset } = {}) {
  let result = list;

  if (store && store !== 'all') {
    const s = String(store).toLowerCase();
    result = result.filter(item => (item.storeType || '').toLowerCase().includes(s));
  }

  if (search) {
    const q = String(search).trim().toLowerCase().replace(/^#/, '');
    if (q) {
      result = result.filter(item => 
        String(item.productNumber).includes(q) ||
        (item.title && item.title.toLowerCase().includes(q)) ||
        (item.storeType && item.storeType.toLowerCase().includes(q)) ||
        (item.productCode && item.productCode.toLowerCase().includes(q))
      );
    }
  }

  if (inStockOnly) {
    result = result.filter(item => item.inStock !== false);
  }

  const total = result.length;
  const start = Number(offset) || 0;
  if (limit) {
    result = result.slice(start, start + Number(limit));
  } else if (start > 0) {
    result = result.slice(start);
  }

  return { total, items: result };
}

module.exports = {
  getOrCreateProductNumber,
  getProductByNumber,
  getAllProductNumbers
};
