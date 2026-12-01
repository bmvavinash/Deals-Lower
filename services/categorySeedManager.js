// services/categorySeedManager.js
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const { getModuleLogger } = require('../logger/logger');
const { MASTER_CATEGORY_CATALOG, buildPlatformSearchUrl } = require('../config/masterCategorySeeds');
const { productDealsDB } = require('../database/firebaseDB/productDealsDB');

const logger = getModuleLogger('categorySeedManager');

class CategorySeedManager {
  /**
   * Resolves the batch of seed URLs to scrape for a category run.
   * Uses round-robin rotation backed by Firebase RTDB so 100% of subcategories
   * and popular search terms are visited across hourly runs.
   * 
   * Dynamically sizes the rotating batch according to supported stores count
   * so total seed URLs stay comfortably around 18-20, guaranteeing execution
   * finishes within 18-25 minutes (well below the 50-minute GitHub Actions timeout).
   * 
   * @param {string} category - Category key (e.g. 'electronics', 'fashion', 'baby-kids')
   * @param {string|null} [targetQueryOverride=null] - On-demand single query override
   * @param {number|null} [rotatingBatchSize=null] - Optional override for rotating queries per run
   * @returns {Promise<{ category: string, seeds: string[], selectedQueries: string[], nextPointer: number, isOverride: boolean }>}
   */
  async getSeedsForCategory(category, targetQueryOverride = null, rotatingBatchSize = null) {
    const cleanCategory = (category || '').trim().toLowerCase();
    const catConfig = MASTER_CATEGORY_CATALOG[cleanCategory];
    if (!catConfig) {
      throw new Error(`Category "${category}" not found in MASTER_CATEGORY_CATALOG. Valid keys: ${Object.keys(MASTER_CATEGORY_CATALOG).join(', ')}`);
    }

    const { coreQueries, rotatingQueries, supportedStores } = catConfig;

    const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

    // In GitHub Actions / cloud CI:
    // 1. Akamai blocks Ajio datacenter requests with 403 Forbidden.
    // 2. Flipkart client-side React hides prices and triggers captchas on datacenter IPs.
    // Therefore, in CI we strictly scrape supported cloud stores: Amazon & Myntra (first page only).
    // Flipkart & Ajio are delegated to commandsQueue for Oracle Cloud VM or Local Daemon.
    const effectiveStores = isCI
      ? supportedStores.filter(s => s === 'amazon' || s === 'myntra')
      : supportedStores;

    const excludedStores = isCI
      ? supportedStores.filter(s => s === 'flipkart' || s === 'ajio')
      : [];

    // 1. If an on-demand query was specified via workflow_dispatch / CLI
    if (targetQueryOverride && typeof targetQueryOverride === 'string' && targetQueryOverride.trim() !== '') {
      const cleanTarget = targetQueryOverride.trim();
      logger.info(`Target query override specified for ${category}: "${cleanTarget}" (Stores: ${effectiveStores.join(', ')})`);
      
      const seeds = [];
      for (const store of effectiveStores) {
        seeds.push(buildPlatformSearchUrl(store, cleanTarget));
      }

      return {
        category,
        seeds,
        selectedQueries: [cleanTarget],
        nextPointer: null,
        isOverride: true,
        effectiveStores,
        excludedStores
      };
    }

    // Determine dynamic rotating batch size:
    // In CI: rotate 1 core + 1 rotating query (total ~2-4 first-page seeds = 1-2 mins execution).
    // In Local/Oracle: can process larger 20-24 seed batches.
    const storeCount = (effectiveStores && effectiveStores.length) ? effectiveStores.length : 1;
    const defaultSeedsTarget = isCI ? 4 : 24;
    const targetSeedsPerRun = parseInt(process.env.TARGET_SEEDS_PER_RUN, 10) || defaultSeedsTarget;
    const targetQueries = Math.max(2, Math.floor(targetSeedsPerRun / storeCount));
    const dynamicBatchSize = Math.max(1, targetQueries - (isCI ? 1 : coreQueries.length));
    const effectiveBatchSize = (rotatingBatchSize !== null && rotatingBatchSize !== undefined)
      ? rotatingBatchSize
      : dynamicBatchSize;

    // 2. Fetch current rotation pointer from Firebase RTDB
    let currentPointer = 0;
    let pointerRef = null;

    try {
      if (productDealsDB && productDealsDB.productdealsRef) {
        pointerRef = productDealsDB.productdealsRef.parent.child(`schedulerState/categoryPointers/${category}`);
        const snap = await pointerRef.once('value');
        const val = snap.val();
        if (typeof val === 'number') {
          currentPointer = val;
        } else if (val && typeof val.pointer === 'number') {
          currentPointer = val.pointer;
        }
      }
    } catch (dbErr) {
      logger.warn(`Could not fetch category pointer for ${category}, defaulting to 0:`, { error: dbErr.message });
      currentPointer = 0;
    }

    // 3. Select queries: Core Queries + effectiveBatchSize rotating queries from pool
    const activeCore = isCI ? coreQueries.slice(0, 1) : coreQueries;
    const selectedRotating = [];
    const totalRotating = rotatingQueries.length;

    for (let i = 0; i < effectiveBatchSize; i++) {
      const idx = (currentPointer + i) % totalRotating;
      selectedRotating.push(rotatingQueries[idx]);
    }

    const selectedQueries = Array.from(new Set([...activeCore, ...selectedRotating]));
    const nextPointer = (currentPointer + effectiveBatchSize) % totalRotating;

    // 4. Update the pointer in Firebase RTDB
    if (pointerRef) {
      try {
        await pointerRef.set({
          pointer: nextPointer,
          lastUpdated: new Date().toISOString(),
          lastQueries: selectedQueries
        });
        logger.info(`Advanced pointer for ${category}: ${currentPointer} -> ${nextPointer} (Total pool: ${totalRotating}, batch: ${effectiveBatchSize})`);
      } catch (saveErr) {
        logger.warn(`Failed to save next category pointer for ${category}:`, { error: saveErr.message });
      }
    }

    // 5. Build seed URLs across effective supported platforms (first page only)
    const seeds = [];
    for (const query of selectedQueries) {
      for (const store of effectiveStores) {
        seeds.push(buildPlatformSearchUrl(store, query));
      }
    }

    // Safety ceiling: In CI cap at 6 seeds (~2 mins max)
    const maxSeedsLimit = isCI ? 6 : (parseInt(process.env.MAX_SEEDS_LIMIT, 10) || 32);
    const finalSeeds = seeds.slice(0, maxSeedsLimit);

    logger.info(`Resolved ${finalSeeds.length} seed URLs for ${category} (${selectedQueries.length} queries across ${effectiveStores.join(', ')}) [CI mode: ${isCI}, Excluded: ${excludedStores.join(', ') || 'none'}]`, {
      selectedQueries,
      effectiveBatchSize
    });

    return {
      category,
      seeds: finalSeeds,
      selectedQueries,
      nextPointer,
      isOverride: false,
      effectiveStores,
      excludedStores
    };
  }
}

const categorySeedManager = new CategorySeedManager();
module.exports = {
  categorySeedManager,
  CategorySeedManager
};
