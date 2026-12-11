const { normalizeSymbol, COMPANY_TICKER_MAP } = require('./marketQuoteService');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('stockSignalParser');

// Noise patterns for individual lines that are administrative, greeting, or conversational chatter
const NOISE_LINE_PATTERNS = [
  /^good\s*(morning|afternoon|evening|day)\b/i,
  /^hello\b/i,
  /^hi\b(\s+(all|team|everyone|guys))?[\s!.]*$/i,
  /^hey\b/i,
  /^thank(s|\s+you)\b/i,
  /subscription\s+(ends|renewal|charge|fee)/i,
  /offering\s+to\s+extend/i,
  /\bwebinar\b/i,
  /\bmasterclass\b/i,
  /\bworkshop\b/i,
  /\bregister\s+now\b/i,
  /zoom\.us/i,
  /youtube\.com|youtu\.be/i,
  /instagram\.com/i,
  /amzn\.in|amazon\.in/i,
  /fkrt\.co|flipkart\.com/i,
  /reserve\s+bank\s+of\s+india/i,
  /నామినేషన్/i,
  /^replied\s+to/i,
  /^welcome\s+to/i,
  /disclaimer\s*:/i,
  /educational\s+purposes?\s+only/i,
  /^please\s+(note|maintain|check|follow|dm|reach\s+out|clarify)/i,
  /\b(tonight\s+at|tomorrow\s+at)\b/i,
  /\bloot\b/i,
  /\bdeal(s)?\b/i,
  /\bcoupon(s)?\b/i,
  /\bdiscount(s)?\b/i,
  /\bfree\s+delivery\b/i,
  /\bgifting\b/i,
  /\bdry\s+fruits?\b/i,
  /\bkitchen\b/i,
  /\bpack\s+of\b/i,
  /\bmax\s+qty\b/i,
  /\bmax\s+quantity\b/i,
  /\bbuy\s+(?:fast|now)\b/i,
  /\blowest\s+price\b/i,
  /\b(?:auto|banking|pharma|it|infra|metal)\s+sector\b/i,
  /\bfor\s+auto\s+sector\b/i,
  /\bglobal\s+watchlist\b/i,
  /\bsageone\s+flagship\b/i,
  /https?:\/\//i
];

const NON_TICKER_BLACKLIST = new Set([
  'FAST', 'NOW', 'MAX', 'QUANTITY', 'MAXQUANTITY', 'MAXQTY', 'LOOT', 'DEAL', 'DEALS',
  'GIFTING', 'DIWALI', 'PACK', 'BUY', 'SELL', 'CALL', 'STOCK', 'SHARE', 'MARKET',
  'INDEX', 'ALERT', 'NOTE', 'UPDATE', 'CHECK', 'WAIT', 'HOLD', 'EXIT', 'ENTRY',
  'ZONE', 'RANGE', 'CHART', 'GRAPH', 'TODAY', 'SOON', 'HERE', 'FREE', 'BEST',
  'ABOVE', 'BELOW', 'UPTO', 'SECTOR', 'AUTOSECTOR', 'GLOBAL', 'WATCHLIST', 'PRICE',
  'TARGET', 'STAR', 'STARS', 'RATING', 'LEVEL', 'PRICEUPTO', 'BUYUPTO', 'SELLABOVE',
  'ADDITION', 'ADDITIONS', 'NEWADDITION', 'REMOVAL', 'REMOVALS', 'CONVICTION', 'INDIA',
  'INDIA', 'INDIAN', 'INDIAWATCHLIST', 'GLOBALWATCHLIST', 'WATCHLISTMODEL', 'MODELWATCHLIST',
  'WATCHLISTALERT', 'LOW', 'MEDIUM', 'HIGH', 'FULL', 'COMPLETE', 'PARTIAL', '50SELL',
  'STOCKSTOBUY', 'STOCKSTOSELL', 'STOCKTOSELL', 'STOCLTOSELL', 'SHARESTOSELL'
]);

/**
 * Check if a specific single line is noise / conversational filler
 */
function isNoiseLine(line) {
  if (!line || line.trim().length === 0) return true;
  const trimmed = line.trim();

  // If the line is a known stock or alias, it's NEVER noise!
  const cleaned = trimmed.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ');
  if (COMPANY_TICKER_MAP[cleaned]) {
    return false;
  }

  for (const pattern of NOISE_LINE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

function generateSignalId(symbol, action, price, dateStr, source = '') {
  const sym = (symbol || 'UNKNOWN').toUpperCase().trim().replace(/[^A-Z0-9_-]/g, '');
  const src = (source || '').toLowerCase();
  if (src.includes('whatsapp')) {
    if (src.includes('watchlist')) return `WA_WATCHLIST_${sym}`;
    return `WA_SOIC_${sym}`;
  }
  if (src.includes('watchlist')) return `GS_WATCHLIST_${sym}`;
  if (src.includes('stock list')) return `GS_STOCKLIST_${sym}`;
  if (src.includes('telegram')) return `TG_${sym}`;
  return `STOCK_${sym}`;
}

function parsePrice(str) {
  if (!str) return null;
  const num = parseFloat(str.replace(/,/g, '').replace(/[^0-9.]/g, ''));
  return isNaN(num) ? null : num;
}

/**
 * State-machine sequential parser: handles multi-line, multi-stock messages
 * where irrelevant chatter and valid stock signals may coexist in the same message.
 */
function parseStockMessage(rawText, meta = {}) {
  if (!rawText || rawText.trim().length < 4) {
    return {
      isTradeSignal: false,
      reason: 'Message too short or empty',
      signals: [],
      rawText,
      meta
    };
  }

  // Reject e-commerce loot / discount / shopping deals chatter immediately
  if (/flipkart|amazon|amzn\.in|fkrt\.co|myntra|ajio|\bloot\b|\bdiscount\b|\bcoupon\b|\bcombo\s+pack\b|\bfree\s+delivery\b|\bmrp\s*:/i.test(rawText)) {
    return {
      isTradeSignal: false,
      reason: 'E-commerce shopping deals message rejected',
      signals: [],
      rawText,
      meta
    };
  }

  const cleanText = rawText.trim();
  const allLines = cleanText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  
  if (allLines.length === 0) {
    return { isTradeSignal: false, signals: [], rawText, meta };
  }

  const signals = [];
  let defaultAction = null;

  let currentItem = {
    companyName: null,
    action: null,
    price: null,
    sellDirection: null,
    rating: null,
    conviction: null,
    target: null,
    stopLoss: null,
    horizon: null,
    rawLines: []
  };

  function flushCurrentItem() {
    if (currentItem.companyName && (currentItem.price || currentItem.action || currentItem.rating || currentItem.conviction || defaultAction)) {
      const normalized = normalizeSymbol(currentItem.companyName);
      let symbol = (normalized.symbol || currentItem.companyName.toUpperCase().replace(/[^A-Z0-9&-]/g, '')).trim();
      
      // If symbol exceeds standard ticker length (e.g. unmapped multi-word company name), derive candidate for clarification
      if (!normalized.isMapped && symbol.length > 15) {
        const firstToken = currentItem.companyName.trim().split(/[\s-]+/)[0].toUpperCase().replace(/[^A-Z0-9]/g, '');
        symbol = (firstToken && firstToken.length >= 2 && firstToken.length <= 15) ? firstToken : symbol.slice(0, 15);
      }

      // Reject non-ticker words or deals chatter
      if (!symbol || symbol.length < 2 || symbol.length > 15 || NON_TICKER_BLACKLIST.has(symbol) || symbol.includes('WHEREWEEXPECT') || symbol.includes('MAXQTY')) {
        logger.debug(`Rejected non-ticker candidate: "${symbol}"`);
        currentItem = { companyName: null, action: null, price: null, sellDirection: null, rating: null, conviction: null, target: null, stopLoss: null, horizon: null, rawLines: [] };
        return;
      }

      const action = currentItem.action || defaultAction || 'WATCH';
      const price = currentItem.price;
      const rawItemText = currentItem.rawLines.join('\n');
      const isExitCall = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT', 'REMOVED_FROM_WATCHLIST'].includes(action);
      const isReinitiateCall = action === 'REINITIATE' || /reinitiate|re-initiate|re-enter|fresh\s+buy/i.test(rawItemText);
      const exitDir = isExitCall
        ? (currentItem.sellDirection || (price ? (/upto|up\s*to|below/i.test(rawItemText) ? 'UPTO' : 'ABOVE') : 'IMMEDIATE'))
        : null;

      let entryMin = null;
      let entryMax = null;
      if (isExitCall) {
        if (exitDir === 'UPTO') {
          entryMax = price;
        } else {
          entryMin = price;
        }
      } else if (action === 'BUY' || action === 'REINITIATE') {
        entryMax = price;
      } else {
        entryMin = price;
      }

      signals.push({
        id: generateSignalId(symbol, action, price, meta.timestamp, meta.source),
        companyName: currentItem.companyName,
        symbol: symbol,
        exchange: 'NSE',
        action,
        callType: currentItem.horizon ? currentItem.horizon.toUpperCase() : 'SWING',
        entryPrice: price,
        entryMin,
        entryMax,
        exitDirection: exitDir,
        target1: currentItem.target || (isExitCall ? price : null),
        stopLoss: currentItem.stopLoss || null,
        rating: currentItem.rating,
        conviction: currentItem.conviction || null,
        marketScope: meta.marketScope || 'INDIA',
        isExitCall,
        isReinitiateCall,
        requiresClarification: !normalized.isMapped,
        clarificationReason: !normalized.isMapped ? `Unconfirmed ticker mapping for "${currentItem.companyName}"` : null,
        source: meta.source || 'WhatsApp',
        sender: meta.sender || 'Unknown',
        timestamp: meta.timestamp || new Date().toISOString(),
        rawText: rawItemText,
        confidence: normalized.isMapped ? 0.95 : 0.70
      });
    }

    currentItem = {
      companyName: null,
      action: null,
      price: null,
      sellDirection: null,
      rating: null,
      conviction: null,
      target: null,
      stopLoss: null,
      horizon: null,
      rawLines: []
    };
  }

  // Pre-clean: strip markdown decorators and WhatsApp copy/export timestamps for robust line matching
  for (let i = 0; i < allLines.length; i++) {
    const rawLine = allLines[i];
    let line = rawLine.replace(/[*_~`]/g, '').trim();

    // Strip WhatsApp / Telegram forwarded headers like "[11/16, 7:05 PM] Dps Son Abhilash: "
    line = line.replace(/^\[?\d{1,2}[\/.-]\d{1,2}(?:[\/.-]\d{2,4})?,\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?\]?\s*(?:-\s*)?[^:]*:\s*/i, '').trim();

    // 0. Scope / Context Header (e.g. "India watchlist", "Global watchlist", "Indian watchlist New addition", "Watchlist alert")
    const scopeMatch = line.match(/^(?:(india|indian|global|us)\s+)?(?:model\s*)?watchlist(?:\s*(?:updates?|model|changes?|alert|alerts|new\s+additions?|additions?|removals?))?:?$/i);
    if (scopeMatch) {
      if (currentItem.companyName) flushCurrentItem();
      if (scopeMatch[1]) {
        const sc = scopeMatch[1].toUpperCase();
        meta.marketScope = sc === 'INDIAN' ? 'INDIA' : sc;
      }
      if (/additions?/i.test(line)) defaultAction = 'BUY';
      if (/removals?/i.test(line)) defaultAction = 'REMOVED_FROM_WATCHLIST';
      continue;
    }

    // 1. Directives: update defaultAction (includes common typos like "Stocl to sell")
    if (/^(?:stoc[kl]s?|sotcks?|shares?)\s+(?:to\s+)?(?:sell|exit)(?:\s+(?:list|now|here|today))?\s*:?$/i.test(line)) {
      if (currentItem.companyName) flushCurrentItem();
      defaultAction = 'SELL';
      continue;
    }
    if (/^(?:new\s+(?:additions?|stoc[kl]s?(?:\s+to\s+buy|\s+recommendations?)?)|additions?|added(?:\s+to\s+watchlist)?|price\s+range\s+and\s+star\s+rating\s+upgrade|star\s+rating\s+upgrade):?$/i.test(line)) {
      if (currentItem.companyName) flushCurrentItem();
      defaultAction = 'BUY';
      continue;
    }
    if (/^(?:removals?|removed(?:\s+from\s+watchlist)?|exit(?:\s+from\s+watchlist)?|stoc[kl]s?\s+removed):?$/i.test(line)) {
      if (currentItem.companyName) flushCurrentItem();
      defaultAction = 'REMOVED_FROM_WATCHLIST';
      continue;
    }
    if (/^(?:partial\s+exit(?:\s*\(\d+%\))?|partial\s+sell):?$/i.test(line)) {
      if (currentItem.companyName) {
        currentItem.action = 'PARTIAL_EXIT';
        currentItem.rawLines.push(rawLine);
      } else {
        defaultAction = 'PARTIAL_EXIT';
      }
      continue;
    }
    if (/^(?:complete\s+exit|full\s+exit|exit|book\s+profit)(?:\s+(?:at|around)?\s*(?:current\s+levels?|cmp|here|market))?:?$/i.test(line)) {
      if (currentItem.companyName) {
        currentItem.action = 'COMPLETE_EXIT';
        currentItem.isExitCall = true;
        currentItem.rawLines.push(rawLine);
      } else {
        defaultAction = 'COMPLETE_EXIT';
      }
      continue;
    }
    if (/^(?:reinitiate|re-initiate|re\s*intiate|re-enter|re\s+enter|fresh\s+buy|buy\s+again):?$/i.test(line)) {
      if (currentItem.companyName) flushCurrentItem();
      defaultAction = 'REINITIATE';
      continue;
    }

    // 2. Discard individual noise lines (conversational chatter, subscription talk, ads, webinar invites)
    if (isNoiseLine(line)) {
      logger.debug(`Filtered noise line: "${line}"`);
      continue;
    }

    // 2b. Rating Check (Early check so ratings on previous or subsequent lines attach properly)
    const ratingMatch = line.match(/(?:star\s*(?:rating)?|rating)\s*(?:[-:]|upgraded\s+to|reduced\s+to)?\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*star|\b(\d+(?:\.\d+)?)\s*\*/i);
    if (ratingMatch) {
      currentItem.rating = parseFloat(ratingMatch[1] || ratingMatch[2] || ratingMatch[3]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 2c. Conviction Check (e.g. "Conviction - Low", "Conviction: High", "Conviction - Medium", or standalone "Low", "Medium", "High")
    const convictionMatch = line.match(/^(?:conviction\s*[-:]?\s*)?(low|medium|high)$/i) || line.match(/^conviction\s*[-:]?\s*(low|medium|high)/i);
    if (convictionMatch) {
      const lvl = convictionMatch[1].toLowerCase();
      currentItem.conviction = lvl.toUpperCase();
      if (!currentItem.rating) {
        if (lvl === 'high') currentItem.rating = 4;
        else if (lvl === 'medium') currentItem.rating = 3;
        else if (lvl === 'low') currentItem.rating = 2;
      }
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 2c. Labelled Stock/Company name (e.g. "Stock: Archean Chemical (ARCHEAN)" or "Company: Tata Motors")
    const stockLabelMatch = line.match(/^(?:STOCK|COMPANY|SYMBOL|SCRIP|NAME)\s*[:\-]\s*(.+)$/i);
    if (stockLabelMatch) {
      if (currentItem.companyName && (currentItem.price || currentItem.action)) flushCurrentItem();
      const rawVal = stockLabelMatch[1].trim();
      const parenMatch = rawVal.match(/\(([^)]+)\)/);
      currentItem.companyName = parenMatch ? parenMatch[1].trim() : rawVal;
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 2d. Standalone Action: "Action: BUY" or "Call: BUY"
    const standaloneActionMatch = line.match(/^(?:ACTION|CALL|RECOMMENDATION)\s*[:\-]\s*(BUY|SELL|ACCUMULATE|EXIT|HOLD|WATCH)\b/i);
    if (standaloneActionMatch) {
      currentItem.action = standaloneActionMatch[1].toUpperCase();
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 3. Action Check: Sell
    const sellMatch = line.match(/^sell\s+(up\s*to|upto|below|above|at|around)?\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?(?:\/-)?)/i);
    if (sellMatch) {
      currentItem.action = currentItem.action || 'SELL';
      if (sellMatch[1]) {
        currentItem.sellDirection = /above/i.test(sellMatch[1]) ? 'ABOVE' : (/up\s*to|upto|below/i.test(sellMatch[1]) ? 'UPTO' : null);
      }
      currentItem.price = parsePrice(sellMatch[2]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 3b. Action Check: Reinitiate / Re-enter
    const reinitiateMatch = line.match(/^(?:reinitiate|re-initiate|re-enter|re\s+enter)\s+(?:up\s*to|upto|above|at|around)?\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?(?:\/-)?)/i);
    if (reinitiateMatch) {
      currentItem.action = 'REINITIATE';
      currentItem.price = parsePrice(reinitiateMatch[1]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 4. Action Check: Buy
    const buyMatch = line.match(/^buy\s+(?:up\s*to|upto|below|under|above|at|around)?\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?(?:\/-)?)/i);
    if (buyMatch) {
      currentItem.action = currentItem.action || 'BUY';
      currentItem.price = parsePrice(buyMatch[1]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 5. Explicit action headers (e.g. "BUY TATAMOTORS", "SELL RELIANCE")
    const headerActionMatch = line.match(/^(?:ACTION\s*[:\-]?\s*)?(BUY|SELL|ACCUMULATE|EXIT)\s+(?!range\b|zone\b|price\b|level\b|above\b|below\b|at\b|upto\b)(.+)$/i);
    if (headerActionMatch) {
      if (currentItem.companyName && currentItem.price) flushCurrentItem();
      currentItem.action = headerActionMatch[1].toUpperCase();
      const rawSym = headerActionMatch[2].trim();
      const paren = rawSym.match(/\(([^)]+)\)/);
      currentItem.companyName = paren ? paren[1].trim() : rawSym;
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 6. CMP / Entry Level Check
    const entryMatch = line.match(/^(?:CMP|ENTRY|BUY\s*RANGE|BUYING\s*RANGE|PRICE(?:\s*RANGE)?|SELL\s*RANGE|LEVEL)\s*(?:[-:\s]|upto|up\s*to|above|below|at|upgraded\s+to|increased\s+to|revised\s+to)*\s*(?:₹\s*)?([\d,]+(?:\.\d+)?)/i);
    if (entryMatch) {
      if (/buy/i.test(line)) {
        currentItem.action = 'BUY';
      } else if (/sell/i.test(line)) {
        currentItem.action = 'SELL';
        currentItem.sellDirection = /above/i.test(line) ? 'ABOVE' : (/up\s*to|upto|below/i.test(line) ? 'UPTO' : currentItem.sellDirection);
      }
      currentItem.price = parsePrice(entryMatch[1]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 7. Target Level Check
    const tgtMatch = line.match(/^(?:TARGETS?|TGT|TP)\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?)/i);
    if (tgtMatch) {
      currentItem.target = parsePrice(tgtMatch[1]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 8. Stop Loss Check
    const slLineMatch = line.match(/^(?:STOP\s*LOSS|SL|STOPLOSS)\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?)/i);
    if (slLineMatch) {
      currentItem.stopLoss = parsePrice(slLineMatch[1]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 9. Exit Level Check: Above / Below / Upto
    const aboveMatch = line.match(/^(above|below|at|upto|up\s*to)\s*[:\-]?\s*(?:₹\s*)?([\d,]+(?:\.\d+)?(?:\/-)?)/i);
    if (aboveMatch) {
      currentItem.sellDirection = /above/i.test(aboveMatch[1]) ? 'ABOVE' : (/up\s*to|upto|below/i.test(aboveMatch[1]) ? 'UPTO' : currentItem.sellDirection);
      currentItem.price = parsePrice(aboveMatch[2]);
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 10. Horizon Check
    const horizonMatch = line.match(/^(?:HORIZON|DURATION|TERM|TIMEFRAME)\s*[:\-]?\s*(.+)$/i);
    if (horizonMatch) {
      currentItem.horizon = horizonMatch[1].trim();
      currentItem.rawLines.push(rawLine);
      continue;
    }

    // 11. If companyName is already set and has a price, action, rating, conviction, or active defaultAction, flush previous item before starting new
    if (currentItem.companyName && (currentItem.price || currentItem.action || currentItem.rating || currentItem.conviction || defaultAction)) {
      flushCurrentItem();
    }

    // 12. Capture company name if line is not pure numbers or noise (strip inline trailing conviction like "Alphabet - low")
    if (!currentItem.companyName) {
      if (!/^\d+$/.test(line) && line.split(' ').length <= 6 && !line.includes(':')) {
        const inlineConvMatch = line.match(/^(.+?)\s*[-–]\s*(low|medium|high)$/i);
        if (inlineConvMatch) {
          const cleanName = inlineConvMatch[1].replace(/[:\-]+$/, '').trim();
          const lvl = inlineConvMatch[2].toLowerCase();
          currentItem.companyName = cleanName;
          currentItem.conviction = lvl.toUpperCase();
          if (!currentItem.rating) {
            currentItem.rating = lvl === 'high' ? 4 : lvl === 'medium' ? 3 : 2;
          }
        } else {
          currentItem.companyName = line.replace(/[:\-]+$/, '').trim();
        }
        currentItem.rawLines.push(rawLine);
      }
    } else {
      currentItem.rawLines.push(rawLine);
    }
  }

  // Flush trailing item
  flushCurrentItem();

  // Fallback: Check standard single-line trade pattern if nothing parsed
  if (signals.length === 0) {
    const stdMatch = cleanText.match(/(BUY|SELL|ACCUMULATE)\s+([A-Z0-9&.-]+)\s+(?:CMP|ENTRY|AT)?\s*[:\-]?\s*₹?(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?/i);
    if (stdMatch) {
      const action = stdMatch[1].toUpperCase();
      const rawStockName = stdMatch[2].trim();
      const entryMin = parseFloat(stdMatch[3]);
      const entryMax = stdMatch[4] ? parseFloat(stdMatch[4]) : entryMin;
      const entryPrice = entryMax;

      const targetMatch = cleanText.match(/(?:TGT|TARGETS?|TP)\s*[:\-]?\s*₹?([\d\s,.\/-]+)/i);
      const targets = targetMatch 
        ? targetMatch[1].split(/[,/\s]+/).map(t => parseFloat(t)).filter(t => !isNaN(t)) 
        : [];

      const slMatch = cleanText.match(/(?:SL|STOP\s*LOSS|STOPLOSS)\s*[:\-]?\s*₹?(\d+(?:\.\d+)?)/i);
      const stopLoss = slMatch ? parseFloat(slMatch[1]) : null;

      const normalized = normalizeSymbol(rawStockName);

      signals.push({
        id: generateSignalId(normalized.symbol || rawStockName, action, entryPrice, meta.timestamp),
        companyName: rawStockName,
        symbol: normalized.symbol || rawStockName.toUpperCase(),
        exchange: 'NSE',
        action,
        callType: /intraday/i.test(cleanText) ? 'INTRADAY' : 'SWING',
        entryPrice,
        entryMin,
        entryMax,
        target1: targets[0] || null,
        target2: targets[1] || null,
        targets,
        stopLoss,
        rating: null,
        requiresClarification: !normalized.isMapped,
        clarificationReason: !normalized.isMapped ? `Unconfirmed ticker mapping for "${rawStockName}"` : null,
        source: meta.source || 'Telegram',
        sender: meta.sender || 'Unknown',
        timestamp: meta.timestamp || new Date().toISOString(),
        rawText: cleanText,
        confidence: 0.95
      });
    }
  }

  return {
    isTradeSignal: signals.length > 0,
    signals,
    rawText,
    meta,
    reason: signals.length === 0 ? 'No stock parameters recognized after noise removal' : undefined
  };
}

module.exports = {
  parseStockMessage,
  isNoiseLine,
  generateSignalId
};
