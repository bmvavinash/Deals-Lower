const https = require('https');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('marketQuoteService');

// In-memory quote cache (TTL: 10 seconds for high-frequency 15s live prioritized polling)
const quoteCache = new Map();
const CACHE_TTL_MS = 10 * 1000;

// Common company name / alias to NSE ticker symbol mapping
const COMPANY_TICKER_MAP = {
  // From user's current WhatsApp messages
  'samhi': 'SAMHI',
  'samhi hotels': 'SAMHI',
  'nuvama': 'NUVAMA',
  'nuvama wealth': 'NUVAMA',
  'td power': 'TDPOWERSYS',
  'td power systems': 'TDPOWERSYS',
  'tdpowersys': 'TDPOWERSYS',
  'hind zinc': 'HINDZINC',
  'hindustan zinc': 'HINDZINC',
  'neuland labs': 'NEULANDLAB',
  'neuland laboratories': 'NEULANDLAB',
  'neulandlab': 'NEULANDLAB',
  'llyods metal': 'LLOYDSME',
  'llyods metal and energy': 'LLOYDSME',
  'llyods metal and energy limited': 'LLOYDSME',
  'lloyds metals': 'LLOYDSME',
  'snasera engineering': 'SANSERA',
  'sansera': 'SANSERA',
  'sansera engineering': 'SANSERA',
  'welspun corp': 'WELCORP',
  'welspun': 'WELCORP',
  'welcorp': 'WELCORP',

  // Watchlist & SOIC Research stocks
  'samvardhana motherson': 'MOTHERSON',
  'samvardhana': 'MOTHERSON',
  'motherson sumi': 'MOTHERSON',
  'motherson': 'MOTHERSON',
  'pocl': 'POCL',
  'pondy oxides': 'POCL',
  'pondy oxides and chemicals': 'POCL',
  'pondy oxides & chemicals': 'POCL',
  'nippon india nifty 50 etf': 'NIFTYBEES',
  'nippon india nifty 50': 'NIFTYBEES',
  'nippon india etf': 'NIFTYBEES',
  'nifty 50 etf': 'NIFTYBEES',
  'niftybees': 'NIFTYBEES',
  'parag milk': 'PARAGMILK',
  'parag milk foods': 'PARAGMILK',
  'gmm pfaudler': 'GMMPFAUDLR',
  'amber': 'AMBER',
  'amber enterprises': 'AMBER',
  'sudeep pharma': 'SUDEEPPHRM',
  'jyoti cnc': 'JYOTICNC',
  'jyoti cnc automation': 'JYOTICNC',
  'indegene': 'INDGN',
  'indegene limited': 'INDGN',
  'indgene': 'INDGN',
  'tempsens': 'TEMPSENS',
  'rk forging': 'RKFORGE',
  'rk forgings': 'RKFORGE',
  'vishnu chemicals': 'VISHNU',
  'vishnu': 'VISHNU',
  'jm financial': 'JMFINANCIL',
  'jm financials': 'JMFINANCIL',
  'jm finance': 'JMFINANCIL',
  'pds': 'PDSL',
  'pds ltd': 'PDSL',
  'pds limited': 'PDSL',
  'motilal oswal': 'MOTILALOFS',
  'motilal oswal financial services': 'MOTILALOFS',
  'motilal oswal financial services ltd': 'MOTILALOFS',
  'motilal oswal financial services limited': 'MOTILALOFS',
  'sterlite technologies': 'STLTECH',
  'sterlite technologies ltd': 'STLTECH',
  'sterlite technologies limited': 'STLTECH',
  'coforge': 'COFORGE',
  'coforge ltd': 'COFORGE',
  'coforge limited': 'COFORGE',
  'par technology': 'PAR',
  'par technology corp': 'PAR',
  'par': 'PAR',
  'viyash scientific': 'VIYASH',
  'one 97 communications': 'PAYTM',
  'narayana hrudayalaya': 'NH',
  'narayana hrudyalaya': 'NH',
  'ge vernova': 'GVT&D',
  'ge vernova td': 'GVT&D',
  'ge vernova td india': 'GVT&D',
  'ge vernova td india limited': 'GVT&D',
  'ge td': 'GVT&D',
  'ge td india': 'GVT&D',
  'gvtd': 'GVT&D',
  'redington': 'REDINGTON',
  'redington india': 'REDINGTON',
  'redington india limited': 'REDINGTON',
  'redington limited': 'REDINGTON',
  'aarti pharma': 'AARTIPHARM',
  'aarti pharmalabs': 'AARTIPHARM',
  'aarti pharmalabs limited': 'AARTIPHARM',
  'acutaas': 'ACUTAAS',
  'acutaas chemicals': 'ACUTAAS',
  'acutaas chemicals limited': 'ACUTAAS',
  'ellanbarrie': 'ELLEN',
  'ellanbarrie indust': 'ELLEN',
  'ellanbarrie industrial': 'ELLEN',
  'ellanbarrie industrial gases': 'ELLEN',
  'ellenbarrie': 'ELLEN',
  'ellenbarrie industrial gases': 'ELLEN',
  'international gemmological institute': 'IGIL',
  'international gemmological institute india': 'IGIL',
  'igi': 'IGIL',
  'vinyas': 'VINYAS',
  'vinyas innovative': 'VINYAS',
  'vinyas innovative technologies': 'VINYAS',
  'vinyas-sm': 'VINYAS',
  'goldbeese': 'GOLDBEES',
  'silverbeese': 'SILVERBEES',
  'liquidbeesf': 'LIQUIDBEES',
  'liquidbeese': 'LIQUIDBEES',
  'divi laboratory': 'DIVISLAB',
  'divislab': 'DIVISLAB',
  'divis laboratories': 'DIVISLAB',
  'divis labs': 'DIVISLAB',
  'astra micro': 'ASTRAMICRO',
  'astra microwave': 'ASTRAMICRO',
  'arman financial': 'ARMANFIN',
  'csb bank': 'CSBBANK',
  'e2e networks': 'E2E',
  'entero healthcare': 'ENTERO',
  'gala precision': 'GALAPREC',
  'gravita': 'GRAVITA',
  'gravita india': 'GRAVITA',
  'garware hi-tech': 'GRWRHITECH',
  'garware hitech': 'GRWRHITECH',
  'hbl power': 'HBLENGINE',
  'hbl engineering': 'HBLENGINE',
  'imfa': 'IMFA',
  'intellect design': 'INTELLECT',
  'interarch': 'INTERARCH',
  'interarch building': 'INTERARCH',
  'jash': 'JASH',
  'jash engineering': 'JASH',
  'jayaswal neco': 'JAYNECOIND',
  'kddl': 'KDDL',
  'knowledge marine': 'KMEW',
  'ksh international': 'KSHINTL',
  'kusumgar': 'KUSUMGAR',
  'lumax auto': 'LUMAXTECH',
  'lumax autotechnologies': 'LUMAXTECH',
  'manorama': 'MANORAMA',
  'manorama industries': 'MANORAMA',
  'mcx': 'MCX',
  'navin fluorine': 'NAVINFLUOR',
  'nrb bearings': 'NRBBEARING',
  'paytm': 'PAYTM',
  'privi speciality': 'PRIVISCL',
  'physicswallah': 'PWL',
  'ramkrishna forgings': 'RKFORGE',
  'sai life': 'SAILIFE',
  'sai life sciences': 'SAILIFE',
  'saregama': 'SAREGAMA',
  'shivalik bimetal': 'SBCL',
  'shilpa medicare': 'SHILPAMED',
  'steelcast': 'STEELCAS',
  'sterlite tech': 'STLTECH',
  'supriya lifesc': 'SUPRIYA',
  'supriya lifesc limited': 'SUPRIYA',
  'thyrocare': 'THYROCARE',
  'venus pipes': 'VENUSPIPES',
  'viyash': 'VIYASH',
  'windlas': 'WINDLAS',
  'windlas biotech': 'WINDLAS',

  // Insurance, Jewellery, Real Estate, Infra & Listed Watchlist / Sheet Picks
  'hdfc life': 'HDFCLIFE',
  'hdfc life insurance': 'HDFCLIFE',
  'hdfc life insurance company': 'HDFCLIFE',
  'hdfclife': 'HDFCLIFE',
  'senco': 'SENCO',
  'senco gold': 'SENCO',
  'senco gold limited': 'SENCO',
  'prestige': 'PRESTIGE',
  'prestige estates': 'PRESTIGE',
  'prestige estates projects': 'PRESTIGE',
  'jkil': 'JKIL',
  'j kumar': 'JKIL',
  'j kumar infraprojects': 'JKIL',
  'blue jet': 'BLUEJET',
  'blue jet healthcare': 'BLUEJET',
  'fedfina': 'FEDFINA',
  'fedbank': 'FEDFINA',
  'fedbank financial': 'FEDFINA',
  'goodluck': 'GOODLUCK',
  'goodluck india': 'GOODLUCK',
  'pennar': 'PENIND',
  'pennar industries': 'PENIND',
  'penind': 'PENIND',
  'timetechno': 'TIMETECHNO',
  'time techno': 'TIMETECHNO',
  'time technoplast': 'TIMETECHNO',
  'happy forging': 'HAPPYFORGE',
  'happy forgings': 'HAPPYFORGE',
  're kabel': 'RRKABEL',
  'rr kabel': 'RRKABEL',
  'shiram finance': 'SHRIRAMFIN',
  'shriram finance': 'SHRIRAMFIN',
  'jeena sikho': 'JSLL',
  'jssl': 'JSLL',
  'senoras pharma': 'SENORES',
  'senores pharma': 'SENORES',
  'senores': 'SENORES',
  
  // High volume stocks & bluechips
  'reliance': 'RELIANCE',
  'tcs': 'TCS',
  'infosys': 'INFY',
  'infy': 'INFY',
  'hdfc bank': 'HDFCBANK',
  'hdfc': 'HDFCBANK',
  'icici bank': 'ICICIBANK',
  'icici': 'ICICIBANK',
  'sbi': 'SBIN',
  'sbin': 'SBIN',
  'tata motors': 'TATAMOTORS',
  'tatamotors': 'TATAMOTORS',
  'tata steel': 'TATASTEEL',
  'tatasteel': 'TATASTEEL',
  'itc': 'ITC',
  'bharti airtel': 'BHARTIARTL',
  'airtel': 'BHARTIARTL',
  'l&t': 'LT',
  'larsen': 'LT',
  'polycab': 'POLYCAB',
  'zomato': 'ZOMATO',
  'swiggy': 'SWIGGY',
  'bhel': 'BHEL',
  'bel': 'BEL',
  'hal': 'HAL',
  'suzlon': 'SUZLON',
  'ircon': 'IRCON',
  'irfc': 'IRFC',
  'rvnl': 'RVNL'
};

const webSymbolCache = new Map();
const WEB_CACHE_HIT_MS = 24 * 60 * 60 * 1000;
const WEB_CACHE_MISS_MS = 30 * 60 * 1000;

const NON_STOCK_CANDIDATES = new Set([
  'fast', 'now', 'max', 'qty', 'quantity', 'max qty', 'max quantity',
  'loot', 'deal', 'deals', 'gifting', 'diwali', 'buy', 'sell', 'exit',
  'hold', 'wait', 'alert', 'note', 'update', 'market', 'stock', 'share'
]);

/**
 * Shared lightweight HTTPS JSON getter with timeout and headers.
 */
function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      },
      timeout: timeoutMs
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) return resolve(null);
        try {
          resolve(JSON.parse(body));
        } catch (_) {
          resolve(null);
        }
      });
    });

    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

function cleanCompanyKey(rawName) {
  return (rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ');
}

function hasTokenOverlap(queryName, targetName) {
  const stopWords = new Set(['ltd', 'limited', 'india', 'ind', 'corp', 'inc', 'co', 'company', 'and', 'the', 'of']);
  const qTokens = cleanCompanyKey(queryName).split(' ').filter(t => t.length >= 2 && !stopWords.has(t));
  const tKey = cleanCompanyKey(targetName);
  const tCompact = tKey.replace(/\s+/g, '');
  if (qTokens.length === 0) return false;
  return qTokens.some(tok => tKey.includes(tok) || tCompact.includes(tok));
}

const MATCH_STOP_WORDS = new Set([
  'ltd', 'limited', 'india', 'ind', 'corp', 'corporation', 'inc', 'co', 'company',
  'and', 'the', 'of', 'private', 'pvt', 'llp'
]);

// Dynamic runtime catalog of known stocks (symbols + company names from signals & user portfolios)
const knownStockCatalog = new Map(); // symbol -> Set<cleanedVariant>

function addCatalogEntry(symbol, variantName) {
  const sym = String(symbol || '').toUpperCase().trim();
  if (!sym || sym.length < 2 || /^\d+$/.test(sym)) return;
  if (!knownStockCatalog.has(sym)) {
    knownStockCatalog.set(sym, new Set([cleanCompanyKey(sym)]));
  }
  const vClean = cleanCompanyKey(variantName);
  if (vClean && vClean.length >= 2) {
    knownStockCatalog.get(sym).add(vClean);
  }
}

// Seed catalog from static alias map immediately on boot
for (const [alias, sym] of Object.entries(COMPANY_TICKER_MAP)) {
  addCatalogEntry(sym, alias);
}

/**
 * Register known stocks (e.g. from stocksMultiDB signals / userPortfolioDB holdings)
 * so subset name matching automatically handles any stock in the user's universe.
 */
function registerKnownStocks(items = []) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || !item.symbol) continue;
    addCatalogEntry(item.symbol, item.companyName || item.symbol);
  }
}

function getSignificantTokens(cleanedStr) {
  return (cleanedStr || '')
    .split(' ')
    .filter(t => t.length >= 2 && !MATCH_STOP_WORDS.has(t));
}

function tokenMatches(qTok, candTok, candCompact) {
  if (qTok === candTok) return 2; // exact token match
  if (qTok.length >= 4 && candTok.length >= 4 && (candTok.startsWith(qTok) || qTok.startsWith(candTok))) {
    return 1.5; // strong prefix subset match (e.g. "micro" vs "microwave", "indust" vs "industrial")
  }
  if (qTok.length >= 3 && candCompact && candCompact.includes(qTok)) {
    return 1.25; // compact ticker substring (e.g. "hdfc"+"life" inside "hdfclife")
  }
  return 0;
}

/**
 * Normalizes user/advisor company text to standard NSE symbol using:
 * 1. Exact alias or exact ticker match
 * 2. Highest-specificity token subset match (e.g. "Hdfc life" -> HDFCLIFE over HDFCBANK)
 * 3. Unique single-symbol subset fallback ("Prestige estates" -> PRESTIGE when no other PRESTIGE stock exists)
 * Returns { symbol, isMapped, matchedAlias, matchType }
 */
function normalizeSymbol(rawName, extraCatalog = []) {
  if (!rawName) return { symbol: null, isMapped: false };
  if (Array.isArray(extraCatalog) && extraCatalog.length > 0) {
    registerKnownStocks(extraCatalog);
  }

  const cleaned = cleanCompanyKey(rawName);
  if (!cleaned || cleaned.length < 2) {
    return { symbol: null, isMapped: false };
  }

  // Reject pure generic single keywords before doing fuzzy subset resolution
  if (NON_STOCK_CANDIDATES.has(cleaned)) {
    return { symbol: null, isMapped: false };
  }

  // 1. Exact key match in dictionary
  if (COMPANY_TICKER_MAP[cleaned]) {
    return { symbol: COMPANY_TICKER_MAP[cleaned], isMapped: true, matchType: 'exact_map' };
  }

  // 2. Exact compact ticker match in dictionary or runtime catalog (e.g. "JKIL", "SENCO", "HDFCLIFE", "GVT&D")
  const uppercaseDirect = rawName.trim().toUpperCase().replace(/[^A-Z0-9&-]/g, '');
  if (uppercaseDirect.length >= 2 && knownStockCatalog.has(uppercaseDirect)) {
    return { symbol: uppercaseDirect, isMapped: true, matchType: 'exact_ticker' };
  }

  // 3. Score all distinct symbols across knownStockCatalog + COMPANY_TICKER_MAP by specificity & subset match
  const qTokens = getSignificantTokens(cleaned);
  const qCompact = cleaned.replace(/\s+/g, '');

  if (qTokens.length > 0) {
    const scoresBySymbol = new Map(); // symbol -> { score, matchedCount, allQueryMatched, variant }

    for (const [sym, variants] of knownStockCatalog.entries()) {
      const symLower = cleanCompanyKey(sym);
      const symCompact = symLower.replace(/\s+/g, '');
      let bestForSym = null;

      for (const variant of variants) {
        const vTokens = getSignificantTokens(variant);
        const vCompact = variant.replace(/\s+/g, '');

        // Count how many distinct query tokens match this variant or symbol
        let matchedQTokens = 0;
        let tokenScore = 0;
        for (const qt of qTokens) {
          let bestTok = tokenMatches(qt, symCompact, symCompact);
          for (const vt of vTokens) {
            const sc = tokenMatches(qt, vt, vCompact);
            if (sc > bestTok) bestTok = sc;
          }
          if (bestTok > 0) {
            matchedQTokens++;
            tokenScore += bestTok;
          }
        }

        if (matchedQTokens === 0) continue;

        const allQueryMatched = matchedQTokens === qTokens.length;
        const allVariantMatched = vTokens.length > 0 && vTokens.every(vt =>
          qTokens.some(qt => tokenMatches(qt, vt, qCompact) > 0)
        );
        const primaryMatch = tokenMatches(qTokens[0], vTokens[0] || symCompact, symCompact) > 0;

        // Calculate composite score prioritizing:
        // (a) all query tokens matched > partial subset
        // (b) exact word matches over prefix/compact
        // (c) compact/variant similarity (fewer extra unshared tokens)
        let score = 0;
        if (variant === cleaned) {
          score = 1000;
        } else if (allQueryMatched && allVariantMatched) {
          score = 800 + tokenScore * 20;
        } else if (allQueryMatched) {
          const extraVariantToks = Math.max(0, vTokens.length - matchedQTokens);
          score = 500 + tokenScore * 20 - extraVariantToks * 3;
        } else if (primaryMatch && qTokens[0].length >= 4) {
          // Subset fallback candidate (e.g. "Prestige estates" matching "PRESTIGE" where "estates" isn't in short ticker name)
          score = 150 + tokenScore * 20 + (symCompact.startsWith(qTokens[0]) ? 15 : 0);
        } else if (allVariantMatched && variant.length >= 4) {
          score = 120 + tokenScore * 15;
        }

        if (score > 0 && (!bestForSym || score > bestForSym.score)) {
          bestForSym = { symbol: sym, score, matchedQTokens, allQueryMatched, variant };
        }
      }

      if (bestForSym) {
        scoresBySymbol.set(sym, bestForSym);
      }
    }

    if (scoresBySymbol.size > 0) {
      const ranked = Array.from(scoresBySymbol.values()).sort((a, b) => b.score - a.score);
      const top = ranked[0];
      const second = ranked[1] || null;

      // Accept when:
      // 1. All query tokens matched cleanly AND top strictly outranks any competing ticker
      // 2. OR only ONE distinct symbol in the entire universe matched the subset ("no other related names present")
      // 3. OR top clearly beat second on matched token count (e.g. HDFCLIFE 2/2 vs HDFCBANK 1/2)
      const isUniqueRelatedMatch = ranked.length === 1 && top.score >= 150;
      const isClearSubsetWinner = top.allQueryMatched && (!second || top.matchedQTokens > second.matchedQTokens || top.score >= second.score + 10);
      const isDominantMultiTokenWinner = top.matchedQTokens >= 2 && (!second || top.matchedQTokens > second.matchedQTokens);

      if (isClearSubsetWinner || isUniqueRelatedMatch || isDominantMultiTokenWinner) {
        return {
          symbol: top.symbol,
          isMapped: true,
          matchedAlias: top.variant,
          matchType: isClearSubsetWinner ? 'subset_exact' : 'unique_subset'
        };
      }
    }
  }

  // If already looks like an NSE ticker (preserve & and - for tickers like GVT&D, M&M, BAJAJ-AUTO)
  const uppercaseCandidate = rawName.trim().toUpperCase().replace(/[^A-Z0-9&-]/g, '');
  if (uppercaseCandidate.length >= 2 && uppercaseCandidate.length <= 15) {
    return { symbol: uppercaseCandidate, isMapped: false, candidate: true };
  }

  return { symbol: uppercaseCandidate, isMapped: false };
}

/**
 * Fetch live market quote for a stock from Yahoo Finance
 * @param {string} symbol - NSE Symbol without suffix, e.g. "TATAMOTORS" or "GVT&D"
 * @param {string} [exchange='NS'] - 'NS' for NSE, 'BO' for BSE
 */
const QUOTE_SYMBOL_ALIASES = {
  ELLANBARRIE: 'ELLEN',
  INDGENE: 'INDGN',
  'VINYAS-SM': 'VINYAS',
  GOLDBEESE: 'GOLDBEES',
  SILVERBEESE: 'SILVERBEES',
  LIQUIDBEESF: 'LIQUIDBEES',
  LIQUIDBEESE: 'LIQUIDBEES'
};

async function getLiveQuote(symbol, exchange = 'NS', forceRefresh = false) {
  if (!symbol) return null;
  const rawNormalized = symbol.toUpperCase().replace(/\.NS$|\.BO$/, '').trim();
  const normalized = QUOTE_SYMBOL_ALIASES[rawNormalized] || rawNormalized;
  const yahooTicker = `${normalized}.${exchange}`;

  // Check cache unless forceRefresh
  if (!forceRefresh) {
    const cached = quoteCache.get(yahooTicker);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
      return cached.data;
    }
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooTicker)}?interval=1d&range=1d`;
  const json = await httpGetJson(url, 5000);
  if (json?.chart?.result?.[0]?.meta) {
    const meta = json.chart.result[0].meta;
    const ltp = meta.regularMarketPrice;
    if (typeof ltp === 'number' && !isNaN(ltp)) {
      const prevClose = meta.chartPreviousClose || meta.previousClose || ltp;
      const dayChange = ltp - prevClose;
      const dayChangePercent = prevClose > 0 ? (dayChange / prevClose) * 100 : 0;

      const quoteData = {
        symbol: normalized,
        ticker: yahooTicker,
        exchange: exchange === 'NS' ? 'NSE' : 'BSE',
        ltp: Number(ltp.toFixed(2)),
        price: Number(ltp.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        dayChange: Number(dayChange.toFixed(2)),
        dayChangePercent: Number(dayChangePercent.toFixed(2)),
        dayHigh: meta.regularMarketDayHigh || null,
        dayLow: meta.regularMarketDayLow || null,
        fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || null,
        fiftyTwoWeekLow: meta.fiftyTwoWeekLow || null,
        currency: meta.currency || 'INR',
        updatedAt: new Date().toISOString()
      };

      quoteCache.set(yahooTicker, { timestamp: Date.now(), data: quoteData });
      return quoteData;
    }
  }

  // If NSE ticker fails, try BSE fallback once
  if (exchange === 'NS') {
    return getLiveQuote(normalized, 'BO', forceRefresh);
  }
  return null;
}

/**
 * Primary trusted web search: Yahoo Finance NSI/BSE equity autocomplete.
 */
async function resolveViaYahooSearch(rawName) {
  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(rawName)}&quotesCount=8&newsCount=0&enableFuzzyQuery=true`;
  const data = await httpGetJson(url, 5000);
  const quotes = Array.isArray(data?.quotes) ? data.quotes : [];

  const indianEquities = quotes.filter(q =>
    q.quoteType === 'EQUITY' &&
    q.symbol &&
    (q.symbol.endsWith('.NS') || q.symbol.endsWith('.BO') || q.exchange === 'NSI' || q.exchange === 'BSE' || q.exchange === 'BOM')
  );

  // Prefer NSE (.NS) matches that share tokens with query
  indianEquities.sort((a, b) => (b.symbol.endsWith('.NS') ? 1 : 0) - (a.symbol.endsWith('.NS') ? 1 : 0));

  for (const q of indianEquities) {
    const baseSym = q.symbol.replace(/\.(NS|BO)$/i, '').toUpperCase();
    const displayName = `${q.longname || ''} ${q.shortname || ''} ${baseSym}`;
    if (hasTokenOverlap(rawName, displayName)) {
      return {
        symbol: baseSym,
        exchange: q.symbol.endsWith('.BO') ? 'BO' : 'NS',
        companyName: q.longname || q.shortname || rawName,
        source: 'yahoo_search'
      };
    }
  }
  return null;
}

/**
 * Secondary trusted web search: Screener.in Indian equity company search API.
 */
async function resolveViaScreenerSearch(rawName) {
  const url = `https://www.screener.in/api/company/search/?q=${encodeURIComponent(rawName)}`;
  const items = await httpGetJson(url, 5000);
  if (!Array.isArray(items)) return null;

  for (const item of items) {
    const match = (item.url || '').match(/\/company\/([^/]+)\//);
    if (!match || !item.name) continue;
    const candidateSym = decodeURIComponent(match[1]).toUpperCase();
    // Skip purely numeric BSE-only codes unless verified; prefer NSE alphanumeric symbols
    if (/^\d+$/.test(candidateSym)) continue;
    if (hasTokenOverlap(rawName, `${item.name} ${candidateSym}`)) {
      return {
        symbol: candidateSym,
        exchange: 'NS',
        companyName: item.name,
        source: 'screener_search'
      };
    }
  }
  return null;
}

/**
 * Resolve an unknown/unmapped stock company name to a verified live NSE/BSE ticker
 * using trusted web sources (Yahoo Finance Search + Screener.in) + live quote check.
 */
async function resolveTickerFromWeb(rawName) {
  const cleaned = cleanCompanyKey(rawName);
  if (!cleaned || cleaned.length < 2 || NON_STOCK_CANDIDATES.has(cleaned)) {
    return null;
  }

  const local = normalizeSymbol(rawName);
  if (local.isMapped && local.symbol) {
    const quote = await getLiveQuote(local.symbol);
    return {
      symbol: local.symbol,
      companyName: rawName,
      exchange: quote?.exchange || 'NSE',
      quote,
      source: 'local_map'
    };
  }

  const cached = webSymbolCache.get(cleaned);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  let match = await resolveViaYahooSearch(rawName);
  if (!match) {
    match = await resolveViaScreenerSearch(rawName);
  }

  // Last check: if candidate itself is an exact live NSE symbol, verify with Yahoo quote
  if (!match && local.candidate && local.symbol) {
    const directQuote = await getLiveQuote(local.symbol);
    if (directQuote?.ltp > 0) {
      match = {
        symbol: directQuote.symbol,
        exchange: directQuote.exchange === 'BSE' ? 'BO' : 'NS',
        companyName: rawName,
        source: 'yahoo_direct_quote',
        quote: directQuote
      };
    }
  }

  if (match && match.symbol) {
    const quote = match.quote || await getLiveQuote(match.symbol, match.exchange || 'NS');
    if (quote && quote.ltp > 0) {
      const result = {
        symbol: match.symbol,
        companyName: match.companyName || rawName,
        exchange: quote.exchange || 'NSE',
        quote,
        source: match.source
      };
      COMPANY_TICKER_MAP[cleaned] = match.symbol;
      webSymbolCache.set(cleaned, { value: result, expiresAt: Date.now() + WEB_CACHE_HIT_MS });
      logger.info(`🌐 Auto-resolved "${rawName}" ➔ ${result.symbol} (₹${quote.ltp}) via ${result.source}`);
      return result;
    }
  }

  webSymbolCache.set(cleaned, { value: null, expiresAt: Date.now() + WEB_CACHE_MISS_MS });
  return null;
}

/**
 * Shared helper for all ingestion paths: auto-resolves unmapped/unquoted ticker from web,
 * clears clarification flags once confirmed, and evaluates signal against live CMP.
 */
async function resolveSignalTickerAndQuote(signal) {
  if (!signal) return signal;
  let working = { ...signal };
  let quote = null;

  if (working.requiresClarification || !working.symbol) {
    const webResolved = await resolveTickerFromWeb(working.companyName || working.symbol);
    if (webResolved) {
      working.symbol = webResolved.symbol;
      working.requiresClarification = false;
      working.clarificationReason = null;
      working.tickerResolvedVia = webResolved.source;
      quote = webResolved.quote;
    }
  }

  if (!quote && working.symbol) {
    quote = await getLiveQuote(working.symbol);
    // If guessed symbol failed to return a quote (e.g. GEVERNOVATD), try web resolution
    if (!quote && working.companyName) {
      const webResolved = await resolveTickerFromWeb(working.companyName);
      if (webResolved) {
        working.symbol = webResolved.symbol;
        working.requiresClarification = false;
        working.clarificationReason = null;
        working.tickerResolvedVia = webResolved.source;
        quote = webResolved.quote;
      }
    }
  }

  return evaluateSignalWithCMP(working, quote) || working;
}

/**
 * Compare an advisory signal with the current market price (CMP)
 */
function evaluateSignalWithCMP(signal, quote) {
  if (!signal) return null;
  const ltp = quote ? quote.ltp : null;

  let status = 'ACTIVE';
  let statusReason = 'Signal active';
  let pnlPercent = 0;
  let target1Distance = null;
  let stopLossDistance = null;

  const action = (signal.action || 'BUY').toUpperCase();
  const isExitAction = action === 'SELL' || action === 'EXIT' || action === 'COMPLETE_EXIT' || action === 'PARTIAL_EXIT' || action === 'REMOVED_FROM_WATCHLIST' || signal.isExitCall;
  const entry = Number(signal.entryPrice || signal.entryMax || signal.entryMin || signal.cmpAtCall);
  const target1 = Number(signal.target1 || (signal.targets && signal.targets[0]));
  const target2 = Number(signal.target2 || (signal.targets && signal.targets[1]));
  const stopLoss = Number(signal.stopLoss);

  // Immediate exit/sell calls without a threshold price (e.g. "Stocks to sell: Hdfc life, Senco gold")
  if (isExitAction && (!entry || entry <= 0) && !target1) {
    status = 'TRIGGERED';
    statusReason = 'Immediate WhatsApp / Advisory exit active';
  }

  if (ltp && (entry || isExitAction)) {
    if (signal.isExpired || signal.status === 'EXPIRED') {
      pnlPercent = entry ? Number((((ltp - entry) / entry) * 100).toFixed(2)) : 0;
      status = 'EXPIRED';
      statusReason = signal.statusReason || `Buy expired: WhatsApp exit call issued`;
    } else if (action === 'BUY' || action === 'REINITIATE') {
      pnlPercent = Number((((ltp - entry) / entry) * 100).toFixed(2));
      
      // Target hit check
      if (target2 && ltp >= target2) {
        status = 'TGT2_HIT';
        statusReason = `Target 2 (₹${target2}) achieved! (+${pnlPercent}%)`;
      } else if (target1 && ltp >= target1) {
        status = 'TGT1_HIT';
        statusReason = `Target 1 (₹${target1}) achieved! (+${pnlPercent}%)`;
      } else if (stopLoss && ltp <= stopLoss) {
        status = 'SL_HIT';
        statusReason = `Stop loss (₹${stopLoss}) triggered (${pnlPercent}%)`;
      } else if (signal.entryMax && ltp <= signal.entryMax) {
        status = 'IN_BUY_RANGE';
        statusReason = `Currently in buy range (CMP ₹${ltp} <= ₹${signal.entryMax})`;
      } else if (signal.entryMax && ltp > signal.entryMax) {
        status = 'ABOVE_ENTRY';
        statusReason = `Above recommended buy ceiling (CMP ₹${ltp} > ₹${signal.entryMax})`;
      }
    } else if (isExitAction) {
      const explicitDir = (signal.exitDirection || '').toUpperCase();
      const inferredUpto = explicitDir === 'UPTO' ||
        (!explicitDir && signal.entryMax && !signal.entryMin) ||
        /\b(?:sell\s+(?:range\s+)?(?:upto|up\s*to|below)|^(?:upto|up\s*to|below)\s+\d)/im.test(signal.rawText || '');

      const exitThreshold = Number(
        inferredUpto
          ? (signal.entryMax || signal.entryPrice || signal.target1 || 0)
          : (signal.entryMin || signal.entryPrice || signal.target1 || 0)
      );

      if (!exitThreshold || exitThreshold <= 0) {
        status = 'TRIGGERED';
        statusReason = 'Immediate WhatsApp / Advisory exit triggered';
      } else if (inferredUpto) {
        if (ltp <= exitThreshold) {
          status = 'TRIGGERED';
          statusReason = `Sell range met: CMP ₹${ltp} <= sell ceiling ₹${exitThreshold}`;
        } else {
          status = 'MONITORING';
          statusReason = `Waiting for CMP ₹${ltp} to fall within sell ceiling ₹${exitThreshold}`;
        }
      } else if (ltp >= exitThreshold) {
        status = 'TRIGGERED';
        statusReason = `Exit condition met: CMP ₹${ltp} >= ₹${exitThreshold}`;
      } else {
        status = 'MONITORING';
        statusReason = `Waiting for CMP ₹${ltp} to reach exit level ₹${exitThreshold}`;
      }
    }

    if (target1) {
      target1Distance = Number((((target1 - ltp) / ltp) * 100).toFixed(2));
    }
    if (stopLoss) {
      stopLossDistance = Number((((ltp - stopLoss) / ltp) * 100).toFixed(2));
    }
  }

  // Calculate Risk to Reward ratio
  let riskRewardRatio = null;
  if (entry && target1 && stopLoss && (entry - stopLoss) > 0) {
    const risk = entry - stopLoss;
    const reward = target1 - entry;
    riskRewardRatio = Number((reward / risk).toFixed(2));
  }

  const isSafeZoneNow = (!signal.isExpired && (
    (action === 'BUY' && status === 'IN_BUY_RANGE') ||
    ((action === 'SELL' || action === 'EXIT') && status === 'TRIGGERED')
  ));

  const wasSafeZoneBefore = (!signal.isExpired && (
    (action === 'BUY' && signal.status === 'IN_BUY_RANGE') ||
    ((action === 'SELL' || action === 'EXIT') && signal.status === 'TRIGGERED')
  ));

  let lastCrossedAt = signal.lastCrossedAt || null;
  let crossType = signal.crossType || null;

  if (isSafeZoneNow) {
    if (!wasSafeZoneBefore || !lastCrossedAt) {
      lastCrossedAt = new Date().toISOString();
    }
    crossType = action === 'BUY' ? 'BUY_SAFE_ZONE' : 'EXIT_SAFE_ZONE';
  }

  return {
    ...signal,
    currentCMP: ltp,
    cmpUpdatedAt: quote?.updatedAt || null,
    dayChangePercent: quote?.dayChangePercent || null,
    previousStatus: signal.status || null,
    status,
    statusReason,
    pnlPercent,
    target1Distance,
    stopLossDistance,
    riskRewardRatio,
    lastCrossedAt,
    crossType,
    isSafeZone: isSafeZoneNow
  };
}

function clearQuoteCache() {
  quoteCache.clear();
}

module.exports = {
  normalizeSymbol,
  registerKnownStocks,
  getLiveQuote,
  evaluateSignalWithCMP,
  resolveTickerFromWeb,
  resolveSignalTickerAndQuote,
  clearQuoteCache,
  COMPANY_TICKER_MAP
};
