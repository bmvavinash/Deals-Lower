const path = require('path');
const { createHeadlessChromeDriver } = require('../utils/seleniumDriver');
const { By } = require('selenium-webdriver');

(async () => {
  console.log('Initializing headless Chrome for Amazon scraping...');
  const driver = await createHeadlessChromeDriver();
  try {
    const asin = 'B0HCPN7J33';
    const url = `https://www.amazon.in/dp/${asin}`;
    console.log('Navigating to:', url);
    await driver.get(url);
    await driver.sleep(2500);

    const title = await driver.getTitle();
    console.log('Page Title:', title);

    // Price selectors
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
        const el = await driver.findElement(By.css(sel));
        const txt = await el.getText();
        if (txt && /\d/.test(txt)) {
          price = txt.replace(/[^\d.]/g, '');
          console.log(`Found price using "${sel}": ₹${price}`);
          break;
        }
      } catch (_) {}
    }

    // MRP selectors
    let mrp = null;
    const mrpSelectors = [
      '.basisPrice .a-price span.a-offscreen',
      '#corePriceDisplay_desktop_feature_div span.a-text-price span.a-offscreen',
      '.a-price.a-text-price span.a-offscreen'
    ];
    for (const sel of mrpSelectors) {
      try {
        const el = await driver.findElement(By.css(sel));
        const txt = (await el.getText()) || (await el.getAttribute('textContent'));
        if (txt && /\d/.test(txt)) {
          mrp = txt.replace(/[^\d.]/g, '');
          console.log(`Found MRP using "${sel}": ₹${mrp}`);
          break;
        }
      } catch (_) {}
    }

    // Check stock
    let inStock = false;
    let availText = '';
    try {
      const addToCart = await driver.findElements(By.id('add-to-cart-button'));
      const buyNow = await driver.findElements(By.id('buy-now-button'));
      const availEl = await driver.findElements(By.id('availability'));
      if (availEl.length > 0) {
        availText = (await availEl[0].getText()).toLowerCase();
      }
      console.log('Availability text:', availText);
      console.log('addToCart count:', addToCart.length, 'buyNow count:', buyNow.length);
      if (addToCart.length > 0 || buyNow.length > 0 || (availText && availText.includes('in stock') && !availText.includes('currently unavailable'))) {
        inStock = true;
      }
    } catch (e) {
      console.warn('Stock check err:', e.message);
    }

    console.log('Final Result:', { asin, price, mrp, inStock, availText });
  } catch (err) {
    console.error('Scrape error:', err);
  } finally {
    await driver.quit();
    console.log('Driver quit successfully.');
  }
})();
