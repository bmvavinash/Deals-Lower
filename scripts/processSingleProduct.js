/**
 * scripts/processSingleProduct.js
 * CLI runner for extracting and processing a single product or listing page URL.
 * Designed to be executed by localDaemon from Firebase commandsQueue.
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { getModuleLogger } = require('../logger/logger');
const { createChromeDriver } = require('../utils/seleniumDriver');
const { getProductDetails } = require('../scheduler');
const { productStatus, storeMap } = require('../config/const');
const { resolvePlatformFromUrl } = require('../utils/platformUtils');
const { getAccessToken } = require('../database/getAccessToken');
const { firebaseget } = require('../database/firebaseget');
const { extractAndStoreFromUrl } = require('../dataSources/batchProductExtractor');

const logger = getModuleLogger('processSingleProduct');

async function main() {
  const url = process.argv[2];
  const postProduct = process.argv[3] === 'true';
  const saleName = process.argv[4] && process.argv[4] !== 'null' ? process.argv[4] : null;

  if (!url || typeof url !== 'string' || !url.trim()) {
    console.error('Usage: node scripts/processSingleProduct.js <url> [postProduct] [saleName]');
    process.exit(1);
  }

  logger.info(`Starting single product processing`, { url, postProduct, saleName });

  let driver = null;
  let exitCode = 0;
  try {
    const driverResult = await createChromeDriver({ url, preferDebugger: false });
    driver = driverResult.driver;
    logger.info(`WebDriver initialized (${driverResult.mode} mode)`);

    // Guard against hanging on heavy SPA network sockets / ads
    try {
      await driver.manage().setTimeouts({ pageLoad: 35000, script: 30000 });
    } catch (_) {}

    // Navigate to URL and resolve redirect
    logger.info(`Navigating to URL: ${url}`);
    try {
      await driver.get(url);
    } catch (navErr) {
      if (navErr.name === 'TimeoutError' || (navErr.message && navErr.message.toLowerCase().includes('timeout'))) {
        logger.warn(`Navigation timed out, stopping page loading and continuing with DOM: ${navErr.message}`);
        try { await driver.executeScript('window.stop();'); } catch (_) {}
      } else {
        throw navErr;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    let resolvedUrl = url;
    try {
      resolvedUrl = (await driver.getCurrentUrl()) || url;
    } catch (_) {}
    logger.info(`URL resolved in browser`, { original: url, resolved: resolvedUrl });

    // Determine platform and code
    const storeKey = resolvePlatformFromUrl(resolvedUrl);
    let productCode = null;
    if (storeKey && storeMap && storeMap[storeKey]) {
      try {
        productCode = storeMap[storeKey].getCode(resolvedUrl);
      } catch (codeErr) {
        logger.warn(`Could not extract productCode via storeMap`, { error: codeErr.message });
      }
    }

    if (!productCode && storeKey) {
      try {
        const { extractProductCode } = require('../services/headlessProductExtractor');
        productCode = extractProductCode(resolvedUrl, storeKey);
      } catch (_) {}
    }

    if (productCode) {
      logger.info(`Detected single product: [${storeKey || 'Unknown'}] code=${productCode}`);
      
      let accessToken = '';
      try { accessToken = await getAccessToken(); } catch (_) {}

      // Fast single product lookup: Fetch only this product instead of downloading 126k+ deals
      let jsonData = {};
      let todayJsonData = {};
      let len = 0;
      try {
        const admin = require('firebase-admin');
        if (admin.apps.length) {
          const prodSnap = await admin.database().ref(`deals/${productCode}`).once('value');
          if (prodSnap.exists()) {
            const pVal = prodSnap.val();
            jsonData[productCode] = pVal;
            const todayStr = new Date().toISOString().split('T')[0];
            if (pVal && pVal.date === todayStr) {
              todayJsonData[productCode] = pVal;
            }
          }
        } else {
          const jsonDataResult = await firebaseget();
          jsonData = jsonDataResult?.data || jsonDataResult || {};
          const todayJsonDataResult = await firebaseget(true);
          todayJsonData = todayJsonDataResult?.data || todayJsonDataResult || {};
        }
      } catch (dbErr) {
        logger.warn('Direct product check failed, using fallback', { error: dbErr.message });
      }
      len = Object.keys(jsonData).length;

      const errorContext = {};
      const result = await getProductDetails(
        driver,
        resolvedUrl,
        '',
        len,
        accessToken,
        jsonData,
        todayJsonData,
        postProduct,
        '',
        false,
        '',
        null,
        errorContext,
        saleName
      );

      let assignedNumber = null;
      try {
        const { getOrCreateProductNumber } = require("../services/productNumberService");
        assignedNumber = await getOrCreateProductNumber(productCode, {
          storeType: storeKey,
          dealUrl: `https://lowerdeal.com/p/${productCode}`
        });
      } catch (_) {}

      logger.info(`Product processing finished with result: ${result}`, { productCode, productNumber: assignedNumber, errorContext });
      console.log(`[SUCCESS] Product processed: ${productCode} (Number: #${assignedNumber || "N/A"}) (Result: ${result})`);
    } else {
      logger.info(`No product code found. Treating URL as listing or search page: ${resolvedUrl}`);
      await extractAndStoreFromUrl(driver, resolvedUrl, 'website', '', null, 'productdeals', storeKey);
      console.log(`[SUCCESS] Listing/search page extraction completed for: ${resolvedUrl}`);
    }

    exitCode = 0;
  } catch (err) {
    logger.error(`Error in processSingleProduct`, { error: err.message, stack: err.stack });
    console.error(`[ERROR] Processing failed: ${err.message}`);
    exitCode = 1;
  } finally {
    if (driver) {
      try {
        await driver.quit();
        logger.info('Cleanly closed WebDriver browser instance and freed memory.');
      } catch (quitErr) {
        logger.warn('Error closing WebDriver session:', quitErr.message);
      }
      driver = null;
    }
    if (global.gc) {
      try { global.gc(); } catch (_) {}
    }
    process.exit(exitCode);
  }
}

main();
