const puppeteer = require('puppeteer');

async function searchAndOpenSOIC() {
  const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9223', defaultViewport: null });
  try {
    const pages = await browser.pages();
    const waPage = pages.find(p => p.url().includes('web.whatsapp.com'));
    if (!waPage) {
      console.error('WhatsApp Web tab not found!');
      return;
    }

    console.log('Attached to WhatsApp Web page:', await waPage.title());

    // Skip search if target SOIC chat is already active in #main
    const alreadyOpen = await waPage.evaluate(() => {
      const headerTitle = document.querySelector('#main header span[dir="auto"]')?.innerText.trim().toLowerCase() || '';
      return headerTitle.includes('soic');
    }).catch(() => false);
    if (alreadyOpen) {
      console.log('SOIC chat is already active in #main.');
      return;
    }

    // 1. Find the search input
    const searchInputSelector = 'input[placeholder*="Search"], input[aria-label*="Search"], input[role="textbox"]';
    await waPage.waitForSelector(searchInputSelector, { timeout: 25000 });
  const searchInput = await waPage.$(searchInputSelector);

  if (!searchInput) {
    console.error('Could not find search input');
    await browser.disconnect();
    return;
  }

  console.log('Found search input. Clicking and typing "soic research"...');
  await searchInput.click();
  
  // Clear any existing text
  await waPage.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) {
      el.value = '';
      el.focus();
    }
  }, searchInputSelector);

  // Type search query
  await waPage.keyboard.type('soic research', { delay: 100 });
  console.log('Typed "soic research". Waiting 3 seconds for results...');
  await new Promise(r => setTimeout(r, 3000));

  // 2. Inspect search results in the sidebar
  const searchResults = await waPage.evaluate(() => {
    const side = document.querySelector('#side') || document.body;
    // Find all clickable chat items
    const rows = Array.from(side.querySelectorAll('div[role="listitem"], div[role="row"], div[data-testid="cell-frame-container"]'));
    const items = [];

    rows.forEach((r, idx) => {
      const titleSpan = r.querySelector('span[title], span[dir="auto"]');
      const text = r.innerText.trim();
      const title = titleSpan ? (titleSpan.getAttribute('title') || titleSpan.innerText.trim()) : '';
      if (title || text) {
        items.push({
          idx,
          title,
          snippet: text.substring(0, 100).replace(/\n/g, ' ')
        });
      }
    });

    return items;
  });

  console.log(`Found ${searchResults.length} search result items:`);
  searchResults.forEach(r => console.log(`[${r.idx}] Title: "${r.title}" | Snippet: ${r.snippet}`));

  // 3. Find item matching "soic" or "soic research"
  const soicItem = searchResults.find(r => r.title.toLowerCase().includes('soic') || r.snippet.toLowerCase().includes('soic'));

  if (soicItem) {
    console.log(`\nFound SOIC matching item: "${soicItem.title}". Finding element and clicking with Puppeteer native mouse...`);
    
    // Find all span/div elements matching the title and click natively
    const elements = await waPage.$$('span[title*="SOIC"], span[title*="soic"], div[data-testid="cell-frame-container"]');
    let clickedNatively = false;
    for (const el of elements) {
      const title = await waPage.evaluate(node => node.getAttribute('title') || node.innerText || '', el);
      if (title.toLowerCase().includes('soic')) {
        console.log(`Clicking element natively with title: "${title.substring(0, 30)}"...`);
        const box = await el.boundingBox();
        if (box) {
          await waPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          clickedNatively = true;
          break;
        } else {
          await el.click();
          clickedNatively = true;
          break;
        }
      }
    }

    if (!clickedNatively) {
      console.log('Falling back to keyboard navigation: Pressing ArrowDown and Enter...');
      await waPage.keyboard.press('ArrowDown');
      await new Promise(r => setTimeout(r, 500));
      await waPage.keyboard.press('Enter');
    }

    console.log('Waiting 4 seconds for #main to load...');
    await new Promise(r => setTimeout(r, 4000));

    // Check #main header
    const activeChat = await waPage.evaluate(() => {
      const main = document.querySelector('#main');
      if (!main) return { isOpen: false };
      const headerTitle = main.querySelector('header span[dir="auto"]')?.innerText.trim() || 'Unknown';
      const msgRows = main.querySelectorAll('div[role="row"]');
      return {
        isOpen: true,
        chatTitle: headerTitle,
        messageCount: msgRows.length
      };
    });

    console.log('Active chat status in #main:', JSON.stringify(activeChat, null, 2));
  } else {
    console.log('\nNo item strictly named "SOIC" in the search results yet. Let us check if there is an exact or approximate match.');
  }
  } finally {
    await browser.disconnect().catch(() => {});
  }
}

searchAndOpenSOIC()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(0);
  });
