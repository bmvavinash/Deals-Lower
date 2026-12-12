const https = require('https');
const http = require('http');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { getModuleLogger } = require('../logger/logger');
const {
  getAllSignals,
  getResearchWebsites,
  saveResearchWebsite,
  getAllStockIntel,
  getStockIntel,
  saveStockIntel,
  syncIntelSeenEventsFromFirebase,
  isIntelEventNotified,
  recordIntelEventNotified,
  saveNotification
} = require('../database/stocksMultiDB');
const { getAllUserPortfolios, getTelegramChatIdForUsername } = require('../database/userPortfolioDB');
const { getLiveQuote } = require('./marketQuoteService');
const { resolveDestination, sendRawTelegramMessage } = require('./genericTelegramDispatcher');

const logger = getModuleLogger('stockResearchScraper');

const EVENT_RULES = [
  {
    type: 'ACQUISITION',
    label: 'M&A / Acquisition',
    severity: 'HIGH',
    pattern: /\b(acquir\w*|acquisition|buyout|takeover|merger|amalgamation|stake\s+(?:buy|purchase|hike|increase)|subsidiary|joint\s+venture|\bjv\b|buy\s+\d+%\s+stake)\b/i
  },
  {
    type: 'TRANSITION',
    label: 'Transition / Leadership / Stake Shift',
    severity: 'HIGH',
    pattern: /\b(ceo|cfo|managing\s+director|\bmd\b|chairperson|resign\w*|appoint\w*|leadership\s+change|management\s+transition|promoter\s+(?:sell|buy|stake|pledge|exit)|demerger|spin[-\s]?off|restructur\w*|rebrand\w*|business\s+transition)\b/i
  },
  {
    type: 'CAPEX_ORDER',
    label: 'Order Win / Expansion',
    severity: 'MEDIUM',
    pattern: /\b(order\s+win|work\s+order|wins?\s+.*?\border\b|bag(?:s|ged)?\s+.*?\border\b|awarded\s+.*?\b(?:order|contract)\b|contract\s+worth|capex|capacity\s+expansion|commissioned|new\s+plant|usfda|regulatory\s+approval|sebi\s+approval)\b/i
  },
  {
    type: 'CORP_ACTION',
    label: 'Corporate Action',
    severity: 'MEDIUM',
    pattern: /\b(stock\s+split|bonus\s+(?:issue|share)|buyback|rights\s+issue|special\s+dividend)\b/i
  },
  {
    type: 'EARNINGS',
    label: 'Results / Earnings',
    severity: 'LOW',
    pattern: /\b(q[1-4]\s*fy\d*|quarterly\s+results|net\s+profit|revenue|ebitda|margins?)\b/i
  }
];

const INTEL_SYMBOL_ALIASES = {
  ELLANBARRIE: 'ELLEN',
  INDGENE: 'INDGN',
  'VINYAS-SM': 'VINYAS',
  GOLDBEESE: 'GOLDBEES',
  SILVERBEESE: 'SILVERBEES',
  LIQUIDBEESF: 'LIQUIDBEES',
  LIQUIDBEESE: 'LIQUIDBEES'
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function cleanText(str = '') {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function cleanMd(str = '') {
  return String(str || '').replace(/[_*`\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
}

function slugifyCompanyName(name = '') {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseNum(str = '') {
  if (str === null || str === undefined) return null;
  const cleaned = String(str).replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--') return null;
  const m = cleaned.match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function classifyEventText(text = '') {
  const clean = cleanText(text);
  if (!clean) return null;
  for (const rule of EVENT_RULES) {
    if (rule.pattern.test(clean)) {
      return { type: rule.type, label: rule.label, severity: rule.severity };
    }
  }
  return null;
}

function fetchUrlText(targetUrl, options = {}) {
  const timeoutMs = options.timeoutMs || 10000;
  const maxRedirects = options.maxRedirects ?? 4;

  return new Promise((resolve) => {
    const visit = (currentUrl, remaining) => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch (_) {
        return resolve({ ok: false, status: 0, error: 'Invalid URL', body: '' });
      }

      const client = parsed.protocol === 'http:' ? http : https;
      const req = client.get(currentUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-IN,en;q=0.9'
        },
        timeout: timeoutMs
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && remaining > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          return visit(nextUrl, remaining - 1);
        }

        let body = '';
        res.on('data', chunk => {
          if (body.length < 1800000) body += chunk;
        });
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 400,
            status: res.statusCode || 0,
            finalUrl: currentUrl,
            body
          });
        });
      });

      req.on('error', (err) => resolve({ ok: false, status: 0, error: err.message, body: '' }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, error: 'Timeout', body: '' });
      });
    };

    visit(targetUrl, maxRedirects);
  });
}

async function fetchWithRetry(url, options = {}) {
  const retries = options.retries ?? 2;
  let lastRes = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    lastRes = await fetchUrlText(url, options);
    if (lastRes.status !== 429 && lastRes.status !== 503) {
      return lastRes;
    }
    const waitMs = 2500 * (attempt + 1);
    logger.debug(`Rate-limited (${lastRes.status}) fetching ${url}, backing off ${waitMs}ms...`);
    await sleep(waitMs);
  }
  return lastRes;
}

function resolveUrlTemplate(template, ctx) {
  return String(template || '')
    .replace(/\{SYMBOL\}/g, encodeURIComponent(ctx.symbol))
    .replace(/\{LOWER_SYMBOL\}/g, encodeURIComponent(ctx.symbol.toLowerCase()))
    .replace(/\{NAME\}/g, encodeURIComponent(ctx.companyName || ctx.symbol))
    .replace(/\{QUERY\}/g, encodeURIComponent(`"${ctx.companyName || ctx.symbol}"`))
    .replace(/\{SLUG\}/g, encodeURIComponent(ctx.slug || ctx.symbol.toLowerCase()));
}

/**
 * Scrape fundamentals, quarterly progress, balance sheet/cash flow & multi-quarter shareholding from Screener.in
 */
async function scrapeScreenerForStock(symbol, companyHint = '') {
  const cleanSym = String(symbol || '').toUpperCase().trim();
  const candidates = [
    `https://www.screener.in/company/${encodeURIComponent(cleanSym)}/consolidated/`,
    `https://www.screener.in/company/${encodeURIComponent(cleanSym)}/`
  ];

  let res = null;
  let usedUrl = candidates[0];
  for (const url of candidates) {
    const attempt = await fetchWithRetry(url, { timeoutMs: 10000, retries: 2 });
    if (attempt.ok && attempt.body && attempt.body.includes('top-ratios')) {
      const $chk = cheerio.load(attempt.body);
      const hasNumericRatio = /\d/.test($chk('#top-ratios .number').first().text() || '');
      if (hasNumericRatio) {
        res = attempt;
        usedUrl = attempt.finalUrl || url;
        break;
      }
      if (!res) {
        res = attempt;
        usedUrl = attempt.finalUrl || url;
      }
    }
    await sleep(450);
  }

  // Fallback search by company name or symbol
  if (!res || !/\d/.test(cheerio.load(res.body || '')('#top-ratios .number').first().text() || '')) {
    const query = encodeURIComponent(companyHint && companyHint !== cleanSym ? companyHint : cleanSym);
    const searchRes = await fetchWithRetry(`https://www.screener.in/api/company/search/?q=${query}`, { timeoutMs: 8000, retries: 1 });
    if (searchRes.ok && searchRes.body) {
      try {
        const list = JSON.parse(searchRes.body);
        if (Array.isArray(list) && list.length > 0 && list[0].url) {
          usedUrl = `https://www.screener.in${list[0].url}`;
          await sleep(500);
          const pageRes = await fetchWithRetry(usedUrl, { timeoutMs: 10000, retries: 2 });
          if (pageRes.ok && pageRes.body) res = pageRes;
        }
      } catch (_) {}
    }
  }

  if (!res || !res.ok || !res.body) {
    return {
      status: res?.status === 429 ? 'rate_limited' : 'blocked',
      url: candidates[0],
      error: res?.error || `HTTP ${res?.status || 0}`,
      fundamentals: {},
      quarterlyProgress: null,
      balanceSheetMetrics: null,
      shareholding: null,
      pros: [],
      cons: [],
      events: []
    };
  }

  const $ = cheerio.load(res.body);
  const pageTitle = cleanText($('h1').first().text());
  const about = cleanText($('.company-info .about p, #top .about p').first().text()).slice(0, 500);
  const sectorLinks = [];
  $('.company-info .sub a, #peers .sub a').each((_, el) => {
    const t = cleanText($(el).text());
    if (t) sectorLinks.push(t);
  });

  const ratios = {};
  $('#top-ratios li').each((_, el) => {
    const name = cleanText($(el).find('.name').text()).toLowerCase();
    const val = cleanText($(el).find('.number, .value').first().text());
    if (!name) return;
    if (name.includes('market cap')) ratios.marketCap = cleanText($(el).find('.value').text()) || val;
    else if (name.includes('current price')) ratios.currentPrice = parseNum(val);
    else if (name.includes('high / low')) ratios.highLow = cleanText($(el).find('.value').text()) || val;
    else if (name.includes('stock p/e')) ratios.stockPE = parseNum(val);
    else if (name.includes('book value')) ratios.bookValue = parseNum(val);
    else if (name.includes('dividend yield')) ratios.dividendYield = parseNum(val);
    else if (name.includes('roce')) ratios.roce = parseNum(val);
    else if (name.includes('roe')) ratios.roe = parseNum(val);
    else if (name.includes('face value')) ratios.faceValue = parseNum(val);
  });

  if (ratios.currentPrice && ratios.bookValue && ratios.bookValue > 0) {
    ratios.priceToBook = Number((ratios.currentPrice / ratios.bookValue).toFixed(2));
  }

  // Extract 52W High / Low numbers cleanly
  if (ratios.highLow) {
    const nums = String(ratios.highLow).replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
    if (nums && nums.length >= 2) {
      const h = parseFloat(nums[0]);
      const l = parseFloat(nums[1]);
      if (h > 0 && l > 0) {
        ratios.high52W = Math.max(h, l);
        ratios.low52W = Math.min(h, l);
        if (ratios.currentPrice) {
          ratios.pctBelow52WHigh = Number((((ratios.high52W - ratios.currentPrice) / ratios.high52W) * 100).toFixed(1));
        }
      }
    }
  }

  // Extract latest 4 quarters Sales, OPM %, Net Profit & YoY % progression
  let quarterlyProgress = null;
  const qHeaders = [];
  $('#quarters table thead th').each((_, th) => {
    const t = cleanText($(th).text());
    if (t) qHeaders.push(t);
  });
  const qRows = {};
  $('#quarters table tbody tr').each((_, tr) => {
    const cells = [];
    $(tr).find('td').each((__, td) => cells.push(cleanText($(td).text())));
    if (cells.length >= 2) {
      qRows[cells[0].replace(/\s*\+$/, '').toLowerCase()] = cells.slice(1);
    }
  });

  const salesArr = qRows['sales'] || qRows['revenue'] || null;
  const profitArr = qRows['net profit'] || null;
  const opmArr = qRows['opm %'] || null;
  if (salesArr && salesArr.length > 0 && qHeaders.length > 1) {
    const periodHeaders = qHeaders.slice(1);
    const count = Math.min(4, periodHeaders.length, salesArr.length);
    const recentPeriods = periodHeaders.slice(-count);
    const recentSales = salesArr.slice(-count).map(parseNum);
    const recentProfits = profitArr ? profitArr.slice(-count).map(parseNum) : [];
    const recentOpm = opmArr ? opmArr.slice(-count).map(parseNum) : [];

    let salesYoYPercent = null;
    let profitYoYPercent = null;
    if (salesArr.length >= 5) {
      const latestS = parseNum(salesArr[salesArr.length - 1]);
      const prevYearS = parseNum(salesArr[salesArr.length - 5]);
      if (latestS !== null && prevYearS && prevYearS > 0) {
        salesYoYPercent = Number((((latestS - prevYearS) / prevYearS) * 100).toFixed(1));
      }
    }
    if (profitArr && profitArr.length >= 5) {
      const latestP = parseNum(profitArr[profitArr.length - 1]);
      const prevYearP = parseNum(profitArr[profitArr.length - 5]);
      if (latestP !== null && prevYearP && Math.abs(prevYearP) > 0) {
        profitYoYPercent = Number((((latestP - prevYearP) / Math.abs(prevYearP)) * 100).toFixed(1));
      }
    }

    quarterlyProgress = {
      periods: recentPeriods,
      sales: recentSales,
      netProfit: recentProfits,
      opmPercent: recentOpm,
      salesYoYPercent,
      profitYoYPercent
    };
  }

  // Extract Debt-to-Equity & Cash Flow Health from Balance Sheet & Cash Flow tables
  let balanceSheetMetrics = null;
  const bsRows = {};
  $('#balance-sheet table tbody tr').each((_, tr) => {
    const cells = [];
    $(tr).find('td').each((__, td) => cells.push(cleanText($(td).text())));
    if (cells.length >= 2) bsRows[cells[0].replace(/\s*\+$/, '').toLowerCase()] = cells.slice(1);
  });
  const cfRows = {};
  $('#cash-flow table tbody tr').each((_, tr) => {
    const cells = [];
    $(tr).find('td').each((__, td) => cells.push(cleanText($(td).text())));
    if (cells.length >= 2) cfRows[cells[0].replace(/\s*\+$/, '').toLowerCase()] = cells.slice(1);
  });

  const eqCapArr = bsRows['equity capital'] || [];
  const resArr = bsRows['reserves'] || [];
  const debtArr = bsRows['borrowings'] || bsRows['borrowing'] || [];
  const ocfArr = cfRows['cash from operating activity'] || [];
  const fcfArr = cfRows['free cash flow'] || [];

  const latestEqCap = eqCapArr.length ? parseNum(eqCapArr[eqCapArr.length - 1]) : null;
  const latestRes = resArr.length ? parseNum(resArr[resArr.length - 1]) : null;
  const latestDebt = debtArr.length ? parseNum(debtArr[debtArr.length - 1]) : null;
  const equityTotal = (latestEqCap || 0) + (latestRes || 0);
  const debtToEquity = (latestDebt !== null && equityTotal > 0) ? Number((latestDebt / equityTotal).toFixed(2)) : null;
  const latestOCF = ocfArr.length ? parseNum(ocfArr[ocfArr.length - 1]) : null;
  const latestFCF = fcfArr.length ? parseNum(fcfArr[fcfArr.length - 1]) : null;

  if (debtToEquity !== null || latestOCF !== null || latestFCF !== null) {
    balanceSheetMetrics = {
      borrowingsCr: latestDebt,
      reservesCr: latestRes,
      debtToEquity,
      operatingCashFlowCr: latestOCF,
      freeCashFlowCr: latestFCF
    };
    if (debtToEquity !== null) ratios.debtToEquity = debtToEquity;
  }

  // Extract 4-quarter Shareholding History (Promoters, FIIs, DIIs, Public, Shareholders Count)
  let shareholding = null;
  const shRows = {};
  const shHeaders = [];
  $('#shareholding table').first().find('thead th').each((_, th) => {
    const t = cleanText($(th).text());
    if (t) shHeaders.push(t);
  });
  $('#shareholding table').first().find('tbody tr').each((_, tr) => {
    const cells = [];
    $(tr).find('td').each((__, td) => cells.push(cleanText($(td).text())));
    if (cells.length >= 2) {
      shRows[cells[0].replace(/\s*\+$/, '').toLowerCase()] = cells.slice(1);
    }
  });

  const promArr = shRows['promoters'] || [];
  const fiiArr = shRows['fiis'] || [];
  const diiArr = shRows['diis'] || [];
  const pubArr = shRows['public'] || [];
  const countArr = shRows['no. of shareholders'] || [];

  if (promArr.length > 0 || diiArr.length > 0 || fiiArr.length > 0) {
    const numQ = Math.min(4, Math.max(promArr.length, diiArr.length), Math.max(1, shHeaders.length - 1));
    const historyPeriods = shHeaders.length > 1 ? shHeaders.slice(-numQ) : [];
    const latestProm = promArr.length ? parseNum(promArr[promArr.length - 1]) : null;
    const prevProm = promArr.length >= 2 ? parseNum(promArr[promArr.length - 2]) : null;
    const latestFii = fiiArr.length ? parseNum(fiiArr[fiiArr.length - 1]) : null;
    const prevFii = fiiArr.length >= 2 ? parseNum(fiiArr[fiiArr.length - 2]) : null;
    const latestDii = diiArr.length ? parseNum(diiArr[diiArr.length - 1]) : null;
    const prevDii = diiArr.length >= 2 ? parseNum(diiArr[diiArr.length - 2]) : null;
    const latestPub = pubArr.length ? parseNum(pubArr[pubArr.length - 1]) : null;
    const instTotal = (latestFii || 0) + (latestDii || 0) + (latestPub || 0);
    const resolvedLatestProm = (latestProm === null && (latestFii !== null || latestDii !== null) && instTotal >= 95) ? 0 : latestProm;

    shareholding = {
      period: shHeaders.length > 1 ? shHeaders[shHeaders.length - 1] : null,
      promoters: resolvedLatestProm,
      promoterDelta: (resolvedLatestProm !== null && prevProm !== null) ? Number((resolvedLatestProm - prevProm).toFixed(2)) : null,
      fii: latestFii,
      fiiDelta: (latestFii !== null && prevFii !== null) ? Number((latestFii - prevFii).toFixed(2)) : null,
      dii: latestDii,
      diiDelta: (latestDii !== null && prevDii !== null) ? Number((latestDii - prevDii).toFixed(2)) : null,
      public: latestPub,
      shareholdersCount: countArr.length ? parseNum(countArr[countArr.length - 1]) : null,
      history: {
        periods: historyPeriods,
        promoters: promArr.slice(-numQ).map(parseNum),
        fii: fiiArr.slice(-numQ).map(parseNum),
        dii: diiArr.slice(-numQ).map(parseNum),
        public: pubArr.slice(-numQ).map(parseNum)
      }
    };
  }

  const pros = [];
  $('.pros li').each((_, li) => { const t = cleanText($(li).text()); if (t) pros.push(t); });
  const cons = [];
  $('.cons li').each((_, li) => { const t = cleanText($(li).text()); if (t) cons.push(t); });

  return {
    status: 'ok',
    url: usedUrl,
    companyName: pageTitle || companyHint || cleanSym,
    sector: sectorLinks[0] || null,
    industry: sectorLinks[1] || null,
    about,
    fundamentals: ratios,
    quarterlyProgress,
    balanceSheetMetrics,
    shareholding,
    pros: pros.slice(0, 5),
    cons: cons.slice(0, 5),
    events: []
  };
}

/**
 * Scrape Trendlyne for DVM Scores (Durability/Valuation/Momentum), Promoter Entities, and exact Monthly Mutual Fund Purchasing Levels
 */
async function scrapeTrendlyneAndMutualFunds(symbol) {
  const cleanSym = String(symbol || '').toUpperCase().trim();
  const stockUrl = `https://trendlyne.com/equity/${encodeURIComponent(cleanSym)}/stock-analysis/`;
  const res = await fetchWithRetry(stockUrl, { timeoutMs: 10000, retries: 1 });

  if (!res.ok || !res.body) {
    return { status: 'unreachable', url: stockUrl, dvmScores: null, promoterHolders: [], mutualFundActivity: null };
  }

  const body = res.body;
  const $ = cheerio.load(body);

  // 1. Extract Trendlyne DVM Scores directly from hydrated JSON
  const dur = body.match(/"durability":\{"score":([\d.]+)/)?.[1];
  const val = body.match(/"valuation":\{"score":([\d.]+)/)?.[1];
  const mom = body.match(/"momentum":\{"score":([\d.]+)/)?.[1];
  const dvmScores = (dur || val || mom) ? {
    durability: dur ? Math.round(parseFloat(dur)) : null,
    valuation: val ? Math.round(parseFloat(val)) : null,
    momentum: mom ? Math.round(parseFloat(mom)) : null
  } : null;

  // 2. Extract Top Shareholders / Exact Promoter Entities from #shareholding summary table
  const promoterHolders = [];
  const institutionalHolders = [];
  $('#shareholding table tbody tr').each((_, tr) => {
    const tds = $(tr).find('td').map((__, td) => cleanText($(td).text())).get();
    if (tds.length >= 3) {
      const name = tds[0];
      const cat = tds[1] || '';
      const shares = tds[2] || '';
      const pct = tds[3] || '';
      if (/promoter/i.test(cat) || /promoter/i.test(name)) {
        promoterHolders.push({ name, category: cat, shares, percent: pct });
      } else if (/fii|dii|mutual/i.test(cat)) {
        institutionalHolders.push({ name, category: cat, shares, percent: pct });
      }
    }
  });

  // 3. Follow Monthly Mutual Fund Shareholding URL directly for exact MF buying/selling schemes!
  const mfLink = body.match(/https:\/\/trendlyne\.com\/equity\/monthly-mutual-fund-share-holding\/[^"'\s]+/i)?.[0];
  let mutualFundActivity = null;
  if (mfLink) {
    const mfRes = await fetchWithRetry(mfLink, { timeoutMs: 10000, retries: 1 });
    if (mfRes.ok && mfRes.body) {
      const $mf = cheerio.load(mfRes.body);
      const mfTitle = cleanText($mf('title').text());
      const monthMatch = mfTitle.match(/Mutual Fund\s+([A-Za-z]+\s+\d{4})/i);
      const latestPeriod = monthMatch ? monthMatch[1] : null;

      const schemes = [];
      let totalAumCr = 0;
      let netSharesChange = 0;
      let buyingSchemesCount = 0;
      let sellingSchemesCount = 0;
      let unchangedSchemesCount = 0;
      let totalSharesHeld = 0;

      $mf('table').first().find('tbody tr').each((_, tr) => {
        const cols = $mf(tr).find('td').map((__, td) => cleanText($mf(td).text())).get();
        if (cols.length < 6) return;

        const schemeName = cols[0];
        const aumCr = parseNum(cols[1]);
        const aumPercent = parseNum(cols[2]);
        const sharesHeld = parseNum(cols[3]);
        const monthChange = parseNum(cols[4]);
        const monthChangePct = parseNum(cols[5]);

        if (!schemeName) return;
        if (aumCr && aumCr > 0) totalAumCr += aumCr;
        if (sharesHeld && sharesHeld > 0) totalSharesHeld += sharesHeld;
        if (monthChange !== null) {
          netSharesChange += monthChange;
          if (monthChange > 0) buyingSchemesCount++;
          else if (monthChange < 0) sellingSchemesCount++;
          else unchangedSchemesCount++;
        }

        schemes.push({
          schemeName,
          aumCr,
          aumPercent,
          sharesHeld,
          monthChange,
          monthChangePct
        });
      });

      // Sort schemes prioritizing biggest buyers / highest AUM so top purchasing/selling MFs show cleanly
      schemes.sort((a, b) => Math.abs(b.monthChange || 0) - Math.abs(a.monthChange || 0) || (b.aumCr || 0) - (a.aumCr || 0));

      let flowVerdict = 'NEUTRAL';
      if (netSharesChange > 0 && buyingSchemesCount >= sellingSchemesCount) flowVerdict = 'NET_BUYING';
      else if (netSharesChange < 0 && sellingSchemesCount > buyingSchemesCount) flowVerdict = 'NET_SELLING';
      else if (buyingSchemesCount > 0 || sellingSchemesCount > 0) flowVerdict = 'MIXED';

      mutualFundActivity = {
        period: latestPeriod,
        sourceUrl: mfLink,
        schemesCount: schemes.length,
        buyingSchemesCount,
        sellingSchemesCount,
        unchangedSchemesCount,
        totalAumCr: Number(totalAumCr.toFixed(2)),
        totalSharesHeld,
        netSharesChange,
        flowVerdict,
        topSchemes: schemes.slice(0, 10)
      };
    }
  }

  return {
    status: 'ok',
    url: res.finalUrl || stockUrl,
    dvmScores,
    promoterHolders: promoterHolders.slice(0, 6),
    institutionalHolders: institutionalHolders.slice(0, 6),
    mutualFundActivity
  };
}

/**
 * Extract Promoter Pledge, 90-day Promoter Sales, and Retail Holding Signals from Tijori Finance (used by Zerodha)
 */
async function scrapeTijoriForStock(slug, symbol) {
  const trySlugs = Array.from(new Set([slug, symbol.toLowerCase()].filter(Boolean)));
  for (const s of trySlugs) {
    const url = `https://www.tijorifinance.com/company/${encodeURIComponent(s)}/`;
    const res = await fetchWithRetry(url, { timeoutMs: 9000, retries: 1 });
    if (!res.ok || !res.body) continue;

    const $ = cheerio.load(res.body);
    let pledgeNote = null;
    let promoterActivityNote = null;
    let retailActivityNote = null;
    const forensicsNotes = [];

    $('h1,h2,h3,h4').each((_, h) => {
      const heading = cleanText($(h).text());
      const boxText = cleanText($(h).parent().parent().text());
      const cleaned = boxText.replace(heading, '').trim().slice(0, 220);
      if (!cleaned) return;

      if (/^pledge$/i.test(heading)) pledgeNote = cleaned;
      else if (/^promoter holding$/i.test(heading)) promoterActivityNote = cleaned;
      else if (/^retail holding$/i.test(heading)) retailActivityNote = cleaned;
      else if (/^(?:depreciation|other income|contingent|revenue recognition)/i.test(heading)) {
        forensicsNotes.push(`${heading}: ${cleaned.slice(0, 130)}`);
      }
    });

    if (pledgeNote || promoterActivityNote || retailActivityNote) {
      return {
        status: 'ok',
        url: res.finalUrl || url,
        pledgeNote,
        promoterActivityNote,
        retailActivityNote,
        forensicsNotes: forensicsNotes.slice(0, 4)
      };
    }
  }
  return { status: 'partial', url: `https://www.tijorifinance.com/company/${encodeURIComponent(slug || symbol.toLowerCase())}/` };
}

/**
 * Generic custom-website extractor (for user-added research sites)
 */
async function scrapeGenericWebsiteForStock(site, ctx) {
  const url = resolveUrlTemplate(site.urlTemplate, ctx);
  const res = await fetchWithRetry(url, { timeoutMs: 8000, retries: 1 });

  if (!res.ok || !res.body) {
    return {
      siteId: site.id,
      siteName: site.name,
      category: site.category,
      url,
      status: res.status === 403 || res.status === 401 ? 'blocked' : 'unreachable',
      httpStatus: res.status || 0,
      summary: `${site.name} (HTTP ${res.status || 'timeout'})`,
      scrapedAt: new Date().toISOString()
    };
  }

  const $ = cheerio.load(res.body);
  const title = cleanText($('title').text());
  const metaDesc = cleanText($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '');
  const snippets = [];
  const detectedEvents = [];
  $('h1, h2, h3, p, li').slice(0, 50).each((_, el) => {
    const txt = cleanText($(el).text());
    if (txt.length >= 25 && txt.length <= 220) {
      const cls = classifyEventText(txt);
      if (cls && (cls.type === 'ACQUISITION' || cls.type === 'TRANSITION')) {
        detectedEvents.push({
          title: txt.slice(0, 160),
          link: url,
          source: site.name,
          type: cls.type,
          label: cls.label,
          severity: cls.severity,
          publishedAt: new Date().toISOString()
        });
      }
      if (snippets.length < 3 && /\d+%|\b(?:roe|roce|pe|revenue|profit|mutual|promoter)\b/i.test(txt)) {
        snippets.push(txt);
      }
    }
  });

  const isJsChallenge = /enable javascript|cf-browser-verification|just a moment|access denied/i.test(res.body);
  return {
    siteId: site.id,
    siteName: site.name,
    category: site.category,
    url: res.finalUrl || url,
    status: isJsChallenge ? 'blocked' : 'ok',
    httpStatus: res.status,
    title: title.slice(0, 140),
    summary: isJsChallenge
      ? `${site.name} requires interactive browser verification`
      : (metaDesc || snippets.join(' • ') || title || `${site.name} captured`).slice(0, 280),
    detectedEvents: detectedEvents.slice(0, 4),
    scrapedAt: new Date().toISOString()
  };
}

/**
 * Build Buy / Hold / Sell Readiness Scorecard + Progress Summary directly from extracted fundamentals, Promoters & MF flows
 */
function buildDecisionScorecard({ symbol, fundamentals, quarterlyProgress, balanceSheetMetrics, shareholding, promotersDetail, mutualFundActivity, dvmScores }) {
  const checks = [];
  let positiveSignals = 0;
  let cautionSignals = 0;

  // 1. Valuation & 52W Price Position
  if (fundamentals?.pctBelow52WHigh !== undefined && fundamentals?.pctBelow52WHigh !== null) {
    const drop = fundamentals.pctBelow52WHigh;
    if (drop >= 15 && drop <= 40) {
      checks.push({ area: 'Price vs 52W High', status: 'POSITIVE', text: `${drop}% below 52W high — accumulation dip zone` });
      positiveSignals++;
    } else if (drop < 5) {
      checks.push({ area: 'Price vs 52W High', status: 'NEUTRAL', text: `Near 52W high (${drop}% off peak) — stagger buys` });
    } else if (drop > 45) {
      checks.push({ area: 'Price vs 52W High', status: 'CAUTION', text: `${drop}% below 52W high — verify earnings stability before averaging` });
      cautionSignals++;
    } else {
      checks.push({ area: 'Price vs 52W High', status: 'NEUTRAL', text: `${drop}% below 52W high` });
    }
  }

  // 2. Mutual Funds & Institutional Purchasing Level
  if (mutualFundActivity && mutualFundActivity.schemesCount > 0) {
    const { buyingSchemesCount, sellingSchemesCount, netSharesChange, period } = mutualFundActivity;
    const netStr = netSharesChange >= 0 ? `+${netSharesChange.toLocaleString('en-IN')}` : netSharesChange.toLocaleString('en-IN');
    if (netSharesChange > 0 && buyingSchemesCount >= sellingSchemesCount) {
      checks.push({ area: 'Mutual Funds', status: 'POSITIVE', text: `${buyingSchemesCount} MF schemes bought vs ${sellingSchemesCount} sold (${netStr} shares${period ? ` in ${period}` : ''})` });
      positiveSignals++;
    } else if (netSharesChange < 0 && sellingSchemesCount > buyingSchemesCount) {
      checks.push({ area: 'Mutual Funds', status: 'CAUTION', text: `${sellingSchemesCount} MF schemes trimmed vs ${buyingSchemesCount} bought (${netStr} shares${period ? ` in ${period}` : ''})` });
      cautionSignals++;
    } else {
      checks.push({ area: 'Mutual Funds', status: 'NEUTRAL', text: `Mixed MF activity (${buyingSchemesCount} buying / ${sellingSchemesCount} selling, ${netStr} shares)` });
    }
  } else if (shareholding?.diiDelta !== null && shareholding?.diiDelta !== undefined) {
    if (shareholding.diiDelta > 0.2) {
      checks.push({ area: 'DII / MF Stake', status: 'POSITIVE', text: `DII stake rose +${shareholding.diiDelta}% QoQ to ${shareholding.dii}%` });
      positiveSignals++;
    } else if (shareholding.diiDelta < -0.5) {
      checks.push({ area: 'DII / MF Stake', status: 'CAUTION', text: `DII stake dropped ${shareholding.diiDelta}% QoQ (${shareholding.dii}%)` });
      cautionSignals++;
    }
  }

  // 3. Promoters Holding & Pledge Check
  if (promotersDetail?.pledgeNote || shareholding?.promoters !== undefined) {
    const pledgeBad = promotersDetail?.pledgeNote && !/not pledged/i.test(promotersDetail.pledgeNote);
    const soldRecently = promotersDetail?.promoterActivityNote && /sold/i.test(promotersDetail.promoterActivityNote) && !/not sold/i.test(promotersDetail.promoterActivityNote);
    const delta = shareholding?.promoterDelta || 0;
    if (pledgeBad || soldRecently || delta <= -2.0) {
      checks.push({
        area: 'Promoters',
        status: 'CAUTION',
        text: `Promoter ${shareholding?.promoters ?? '-'}% (${delta >= 0 ? '+' : ''}${delta}% QoQ) — ${promotersDetail?.pledgeNote || promotersDetail?.promoterActivityNote || 'Watch stake reduction'}`
      });
      cautionSignals++;
    } else {
      checks.push({
        area: 'Promoters',
        status: 'POSITIVE',
        text: `Promoter ${shareholding?.promoters ?? '-'}% (${delta >= 0 ? '+' : ''}${delta}% QoQ) | ${promotersDetail?.pledgeNote ? 'Low/Zero Pledge' : 'Stable holding'}`
      });
      positiveSignals++;
    }
  }

  // 4. Growth & Capital Efficiency
  if (quarterlyProgress?.profitYoYPercent !== null && quarterlyProgress?.profitYoYPercent !== undefined) {
    const patYoy = quarterlyProgress.profitYoYPercent;
    const salesYoy = quarterlyProgress.salesYoYPercent;
    if (patYoy >= 15 && (fundamentals?.roce === null || fundamentals?.roce === undefined || fundamentals.roce >= 12)) {
      checks.push({ area: 'Earnings Growth', status: 'POSITIVE', text: `Sales ${salesYoy !== null ? `${salesYoy >= 0 ? '+' : ''}${salesYoy}%` : '-'} YoY | PAT +${patYoy}% YoY` });
      positiveSignals++;
    } else if (patYoy < -10) {
      checks.push({ area: 'Earnings Growth', status: 'CAUTION', text: `PAT contracted ${patYoy}% YoY — wait for turnaround` });
      cautionSignals++;
    } else {
      checks.push({ area: 'Earnings Growth', status: 'NEUTRAL', text: `Sales ${salesYoy !== null ? `${salesYoy >= 0 ? '+' : ''}${salesYoy}%` : '-'} YoY | PAT ${patYoy >= 0 ? '+' : ''}${patYoy}% YoY` });
    }
  }

  // 5. Debt & Cash Flow Check
  if (balanceSheetMetrics) {
    const { debtToEquity, operatingCashFlowCr } = balanceSheetMetrics;
    if (debtToEquity !== null && debtToEquity <= 0.8 && (operatingCashFlowCr === null || operatingCashFlowCr > 0)) {
      checks.push({ area: 'Balance Sheet', status: 'POSITIVE', text: `Low Debt/Equity (${debtToEquity}x) & Positive OCF (₹${operatingCashFlowCr ?? '-'} Cr)` });
      positiveSignals++;
    } else if (debtToEquity !== null && debtToEquity > 2) {
      checks.push({ area: 'Balance Sheet', status: 'NEUTRAL', text: `Leverage ${debtToEquity}x (normal for banks/NBFCs; watch NIMs)` });
    }
  }

  let trajectory = 'STEADY';
  if (positiveSignals >= 3 && cautionSignals === 0) trajectory = 'STRONG_GROWTH';
  else if (cautionSignals >= 2 && positiveSignals <= 1) trajectory = 'MODERATING';

  const parts = [];
  if (quarterlyProgress?.salesYoYPercent !== null && quarterlyProgress?.salesYoYPercent !== undefined) {
    parts.push(`Sales ${quarterlyProgress.salesYoYPercent >= 0 ? '+' : ''}${quarterlyProgress.salesYoYPercent}% YoY`);
  }
  if (quarterlyProgress?.profitYoYPercent !== null && quarterlyProgress?.profitYoYPercent !== undefined) {
    parts.push(`PAT ${quarterlyProgress.profitYoYPercent >= 0 ? '+' : ''}${quarterlyProgress.profitYoYPercent}% YoY`);
  }
  if (fundamentals?.roce !== null && fundamentals?.roce !== undefined) parts.push(`ROCE ${fundamentals.roce}%`);
  if (fundamentals?.stockPE !== null && fundamentals?.stockPE !== undefined) parts.push(`P/E ${fundamentals.stockPE}`);
  if (mutualFundActivity?.schemesCount > 0) {
    parts.push(`MFs: ${mutualFundActivity.buyingSchemesCount} Buy / ${mutualFundActivity.sellingSchemesCount} Sell`);
  }
  if (dvmScores?.durability !== null && dvmScores?.durability !== undefined) {
    parts.push(`DVM ${dvmScores.durability}/${dvmScores.valuation}/${dvmScores.momentum}`);
  }

  return {
    progressSummary: {
      trajectory,
      headline: parts.length > 0 ? parts.join(' | ') : `${symbol} details synced`,
      salesYoYPercent: quarterlyProgress?.salesYoYPercent ?? null,
      profitYoYPercent: quarterlyProgress?.profitYoYPercent ?? null,
      criticalEventCount: 0
    },
    decisionChecks: checks
  };
}

/**
 * Scrape Screener + Trendlyne (DVM + Monthly MF Buying) + Tijori (Pledge/Promoter Activity) + Live Yahoo Quote + Custom Sites
 */
async function scrapeStockIntelligence(symbol, options = {}) {
  const cleanSym = String(symbol || '').toUpperCase().trim();
  if (!cleanSym || /^\d/.test(cleanSym)) return null;
  const fetchSym = INTEL_SYMBOL_ALIASES[cleanSym] || cleanSym;

  const existingIntel = await getStockIntel(cleanSym).catch(() => null);
  const allSignals = options.signalsList || await getAllSignals().catch(() => []);
  const sigMatch = allSignals.find(s => String(s.symbol || '').toUpperCase().trim() === cleanSym);
  const companyHint = options.companyName || existingIntel?.companyName || sigMatch?.companyName || cleanSym;
  const isGlobalNonIndia = sigMatch?.marketScope === 'GLOBAL' || (cleanSym === 'PAR' && /par\s+technology/i.test(String(companyHint || '')));

  const websites = (await getResearchWebsites()).filter(w => w.enabled !== false);
  const screenerSite = websites.find(w => w.scraperType === 'screener' || w.id === 'site_screener');
  const trendlyneSite = websites.find(w => w.id === 'site_trendlyne' || /trendlyne\.com/i.test(w.urlTemplate));
  const tijoriSite = websites.find(w => w.id === 'site_tijori' || /tijorifinance\.com/i.test(w.urlTemplate));

  // 1. Fetch Screener + Live Yahoo Quote in parallel
  const [screenerData, liveQuote] = await Promise.all([
    (!isGlobalNonIndia && screenerSite) ? scrapeScreenerForStock(fetchSym, companyHint) : Promise.resolve(null),
    getLiveQuote(fetchSym).catch(() => null)
  ]);

  const resolvedCompanyName = (screenerData?.companyName && screenerData.companyName !== fetchSym)
    ? screenerData.companyName
    : (existingIntel?.companyName && existingIntel.companyName !== cleanSym ? existingIntel.companyName : companyHint || cleanSym);
  const slug = slugifyCompanyName(resolvedCompanyName);
  const ctx = { symbol: fetchSym, companyName: resolvedCompanyName, slug };

  // 2. Fetch Trendlyne (DVM + Top Promoters + Monthly MF Purchasing Level) + Tijori (Pledge/Promoter Selling) + any Custom Websites
  const customSites = websites.filter(w =>
    !w.builtIn && w.scraperType !== 'news_rss' && w.id !== 'site_screener' && w.id !== 'site_trendlyne' && w.id !== 'site_tijori'
  );

  const [trendlyneData, tijoriData, customResults] = await Promise.all([
    (!isGlobalNonIndia && trendlyneSite !== false) ? scrapeTrendlyneAndMutualFunds(fetchSym).catch(() => null) : Promise.resolve(null),
    (!isGlobalNonIndia && tijoriSite !== false) ? scrapeTijoriForStock(slug, fetchSym).catch(() => null) : Promise.resolve(null),
    Promise.all(customSites.map(site => scrapeGenericWebsiteForStock(site, ctx).catch(() => null)))
  ]);

  // 3. Merge Fundamentals cleanly (Screener primary + Live Yahoo fallback so Price & 52W High/Low are NEVER empty!)
  const mergedFundamentals = {
    ...(existingIntel?.fundamentals || {}),
    ...(screenerData?.fundamentals || {})
  };
  if (liveQuote && liveQuote.ltp > 0) {
    if (!mergedFundamentals.currentPrice) mergedFundamentals.currentPrice = liveQuote.ltp;
    if (!mergedFundamentals.high52W && liveQuote.fiftyTwoWeekHigh) mergedFundamentals.high52W = liveQuote.fiftyTwoWeekHigh;
    if (!mergedFundamentals.low52W && liveQuote.fiftyTwoWeekLow) mergedFundamentals.low52W = liveQuote.fiftyTwoWeekLow;
    if (!mergedFundamentals.highLow && mergedFundamentals.high52W && mergedFundamentals.low52W) {
      mergedFundamentals.highLow = `₹ ${Math.round(mergedFundamentals.high52W)} / ${Math.round(mergedFundamentals.low52W)}`;
    }
    if (mergedFundamentals.high52W && mergedFundamentals.currentPrice && mergedFundamentals.pctBelow52WHigh === undefined) {
      mergedFundamentals.pctBelow52WHigh = Number((((mergedFundamentals.high52W - mergedFundamentals.currentPrice) / mergedFundamentals.high52W) * 100).toFixed(1));
    }
  }

  const shareholding = screenerData?.shareholding || existingIntel?.shareholding || null;
  const quarterlyProgress = screenerData?.quarterlyProgress || existingIntel?.quarterlyProgress || null;
  const balanceSheetMetrics = screenerData?.balanceSheetMetrics || existingIntel?.balanceSheetMetrics || null;
  const dvmScores = trendlyneData?.dvmScores || existingIntel?.dvmScores || null;
  const mutualFundActivity = trendlyneData?.mutualFundActivity || existingIntel?.mutualFundActivity || null;

  const promotersDetail = {
    holdingPercent: shareholding?.promoters ?? existingIntel?.promotersDetail?.holdingPercent ?? null,
    holdingPeriod: shareholding?.period ?? existingIntel?.promotersDetail?.holdingPeriod ?? null,
    qoqDelta: shareholding?.promoterDelta ?? existingIntel?.promotersDetail?.qoqDelta ?? null,
    pledgeNote: tijoriData?.pledgeNote || existingIntel?.promotersDetail?.pledgeNote || null,
    promoterActivityNote: tijoriData?.promoterActivityNote || existingIntel?.promotersDetail?.promoterActivityNote || null,
    retailActivityNote: tijoriData?.retailActivityNote || existingIntel?.promotersDetail?.retailActivityNote || null,
    forensicsNotes: tijoriData?.forensicsNotes || existingIntel?.promotersDetail?.forensicsNotes || [],
    topPromoters: (trendlyneData?.promoterHolders && trendlyneData.promoterHolders.length > 0)
      ? trendlyneData.promoterHolders
      : (existingIntel?.promotersDetail?.topPromoters || []),
    topInstitutions: (trendlyneData?.institutionalHolders && trendlyneData.institutionalHolders.length > 0)
      ? trendlyneData.institutionalHolders
      : (existingIntel?.promotersDetail?.topInstitutions || [])
  };

  const { progressSummary, decisionChecks } = buildDecisionScorecard({
    symbol: cleanSym,
    fundamentals: mergedFundamentals,
    quarterlyProgress,
    balanceSheetMetrics,
    shareholding,
    promotersDetail,
    mutualFundActivity,
    dvmScores
  });

  const websiteSnapshots = [];
  if (screenerSite && screenerData) {
    websiteSnapshots.push({
      siteId: screenerSite.id,
      siteName: screenerSite.name,
      category: screenerSite.category,
      url: screenerData.url,
      status: screenerData.status,
      summary: mergedFundamentals.stockPE
        ? `M.Cap ${mergedFundamentals.marketCap || '-'} | P/E ${mergedFundamentals.stockPE} | ROCE ${mergedFundamentals.roce ?? '-'}%`
        : (screenerData.error || 'Screener snapshot'),
      scrapedAt: new Date().toISOString()
    });
  }
  if (trendlyneSite && trendlyneData) {
    websiteSnapshots.push({
      siteId: trendlyneSite.id,
      siteName: trendlyneSite.name,
      category: trendlyneSite.category,
      url: trendlyneData.url,
      status: trendlyneData.status,
      summary: mutualFundActivity
        ? `MFs: ${mutualFundActivity.buyingSchemesCount} Buy / ${mutualFundActivity.sellingSchemesCount} Sell (${mutualFundActivity.period || 'Latest'})`
        : 'Trendlyne DVM & Shareholding',
      scrapedAt: new Date().toISOString()
    });
  }
  if (tijoriSite && tijoriData) {
    websiteSnapshots.push({
      siteId: tijoriSite.id,
      siteName: tijoriSite.name,
      category: tijoriSite.category,
      url: tijoriData.url,
      status: tijoriData.status,
      summary: tijoriData.pledgeNote || tijoriData.promoterActivityNote || 'Tijori Promoter & Forensics',
      scrapedAt: new Date().toISOString()
    });
  }
  customResults.filter(Boolean).forEach(r => websiteSnapshots.push(r));

  const customEvents = customResults.filter(Boolean).flatMap(r => r.detectedEvents || []).map(ev => ({
    ...ev,
    eventHash: crypto.createHash('sha1').update(`${cleanSym}|${cleanText(ev.title).toLowerCase().slice(0, 72)}`).digest('hex').slice(0, 16),
    symbol: cleanSym
  }));

  const intelRecord = {
    symbol: cleanSym,
    companyName: resolvedCompanyName,
    sector: screenerData?.sector || existingIntel?.sector || null,
    industry: screenerData?.industry || existingIntel?.industry || null,
    about: screenerData?.about || existingIntel?.about || null,
    fundamentals: mergedFundamentals,
    quarterlyProgress,
    balanceSheetMetrics,
    shareholding,
    promotersDetail,
    mutualFundActivity,
    dvmScores,
    decisionChecks,
    pros: (screenerData?.pros && screenerData.pros.length > 0) ? screenerData.pros : (existingIntel?.pros || []),
    cons: (screenerData?.cons && screenerData.cons.length > 0) ? screenerData.cons : (existingIntel?.cons || []),
    progressSummary,
    events: customEvents,
    websiteSnapshots,
    scrapedSiteCount: websiteSnapshots.filter(w => w.status === 'ok' || w.status === 'partial').length,
    totalSitesChecked: websiteSnapshots.length,
    lastScrapedAt: new Date().toISOString()
  };

  await saveStockIntel(cleanSym, intelRecord);

  if (options.updateWebsiteTimestamps) {
    const nowIso = new Date().toISOString();
    for (const site of websites) {
      saveResearchWebsite({ ...site, lastScrapedAt: nowIso }).catch(() => {});
    }
  }

  return intelRecord;
}

/**
 * Notify users & channel once if custom events trigger (kept backward-compatible with tests/CI)
 */
async function notifyCriticalIntelEvents(intelRecords = []) {
  if (!Array.isArray(intelRecords) || intelRecords.length === 0) return { notifiedCount: 0 };

  await syncIntelSeenEventsFromFirebase().catch(() => {});

  const maxAgeMs = 21 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const freshEvents = [];

  for (const intel of intelRecords) {
    if (!intel || !Array.isArray(intel.events)) continue;
    for (const ev of intel.events) {
      if (ev.type !== 'ACQUISITION' && ev.type !== 'TRANSITION') continue;
      const evTime = ev.publishedAt ? new Date(ev.publishedAt).getTime() : now;
      if (evTime && (now - evTime) > maxAgeMs) continue;
      if (!ev.eventHash || isIntelEventNotified(ev.eventHash)) continue;
      freshEvents.push({ ...ev, symbol: intel.symbol, companyName: intel.companyName || intel.symbol });
    }
  }

  if (freshEvents.length === 0) return { notifiedCount: 0 };

  for (const ev of freshEvents) {
    recordIntelEventNotified(ev.eventHash, { symbol: ev.symbol, type: ev.type, title: ev.title });
    saveNotification({
      id: `NOTIF_INTEL_${ev.symbol}_${ev.eventHash}`,
      symbol: ev.symbol,
      companyName: ev.companyName,
      type: ev.type,
      title: `${ev.type === 'ACQUISITION' ? '🤝 ACQUISITION' : '🔄 TRANSITION'}: ${ev.symbol}`,
      message: `${ev.title} (${ev.source})`,
      source: ev.source,
      timestamp: new Date().toISOString()
    }).catch(() => {});
  }

  let channelSent = false;
  const dest = resolveDestination('stocks', 'high_conviction');
  if (dest.isConfigured) {
    const lines = freshEvents.slice(0, 10).map(ev =>
      `${ev.type === 'ACQUISITION' ? '🤝' : '🔄'} *${ev.symbol}*: ${cleanMd(ev.title).slice(0, 140)} _[${cleanMd(ev.source)}]_`
    );
    const msg = `📰 *STOCK UPDATES (${freshEvents.length})*\n` + lines.join('\n');
    const res = await sendRawTelegramMessage(dest.targetChatId, msg, dest.threadId);
    channelSent = Boolean(res.success);
  }

  let dmSentCount = 0;
  try {
    const portfolios = await getAllUserPortfolios();
    for (const p of portfolios) {
      const cleanUsername = (p.telegram?.username || '').replace(/^@/, '').trim();
      const targetChatId = p.telegram?.chatId || (cleanUsername ? getTelegramChatIdForUsername(cleanUsername) : null);
      if (!targetChatId) continue;

      const userSymbols = new Set([
        ...(p.holdings || []).map(h => String(h.symbol || '').toUpperCase().trim()),
        ...(p.favorites || []).map(f => String(f || '').toUpperCase().trim())
      ]);
      const excludedSet = new Set((p.excludedStocks || []).map(s => String(s || '').toUpperCase().trim()));
      const userEvents = freshEvents.filter(ev => userSymbols.has(ev.symbol) && !excludedSet.has(ev.symbol));
      if (userEvents.length === 0) continue;

      const userLines = userEvents.slice(0, 8).map(ev => `*${ev.symbol}*: ${cleanMd(ev.title).slice(0, 120)}`);
      const dmRes = await sendRawTelegramMessage(targetChatId, `📰 *Portfolio Updates (${cleanMd(p.userId)})*\n` + userLines.join('\n'));
      if (dmRes.success) dmSentCount++;
    }
  } catch (_) {}

  return { notifiedCount: freshEvents.length, channelSent, dmSentCount };
}

/**
 * Scrape all tracked stocks sequentially with polite 1.2s pacing so Screener never rate-limits (HTTP 429)
 */
async function scrapeAllTrackedStocks(options = {}) {
  const limit = Number(options.limit || 45);
  const specificSymbol = options.symbol ? String(options.symbol).toUpperCase().trim() : null;

  const [allSignals, portfolios, existingIntelMap] = await Promise.all([
    getAllSignals().catch(() => []),
    getAllUserPortfolios().catch(() => []),
    getAllStockIntel().catch(() => ({}))
  ]);

  let symbolsToScrape = [];
  if (specificSymbol) {
    symbolsToScrape = [specificSymbol];
  } else {
    const prioritySet = new Set();
    for (const p of portfolios) {
      (p.holdings || []).forEach(h => h.symbol && prioritySet.add(String(h.symbol).toUpperCase().trim()));
      (p.favorites || []).forEach(f => f && prioritySet.add(String(f).toUpperCase().trim()));
    }
    allSignals
      .filter(s => !s.isExpired && s.symbol && !/^\d/.test(s.symbol))
      .sort((a, b) => (Number(b.rating || 0) - Number(a.rating || 0)))
      .forEach(s => prioritySet.add(String(s.symbol).toUpperCase().trim()));

    // Prioritize missing fundamentals / missing MF data / oldest scrapes FIRST!
    symbolsToScrape = Array.from(prioritySet)
      .filter(sym => sym && sym.length >= 2 && sym.length <= 15 && !/^\d/.test(sym))
      .sort((a, b) => {
        const intelA = existingIntelMap[a];
        const intelB = existingIntelMap[b];
        const incompleteA = (!intelA?.fundamentals?.stockPE || !intelA?.mutualFundActivity) ? 0 : 1;
        const incompleteB = (!intelB?.fundamentals?.stockPE || !intelB?.mutualFundActivity) ? 0 : 1;
        if (incompleteA !== incompleteB) return incompleteA - incompleteB;
        const tA = new Date(intelA?.lastScrapedAt || 0).getTime();
        const tB = new Date(intelB?.lastScrapedAt || 0).getTime();
        return tA - tB;
      })
      .slice(0, limit);
  }

  logger.info(`🌐 Starting paced multi-website scrape for ${symbolsToScrape.length} stock(s)...`);

  const results = [];
  for (let i = 0; i < symbolsToScrape.length; i++) {
    const sym = symbolsToScrape[i];
    try {
      const r = await scrapeStockIntelligence(sym, {
        signalsList: allSignals,
        notifyNewEvents: false,
        updateWebsiteTimestamps: i === 0
      });
      if (r) results.push(r);
    } catch (err) {
      logger.warn(`Failed scraping intel for ${sym}:`, { error: err.message });
    }
    if (i < symbolsToScrape.length - 1) {
      await sleep(1250); // Polite pacing keeps Screener HTTP 200 without 429 blocks
    }
  }

  const notifyRes = await notifyCriticalIntelEvents(results).catch(() => ({ notifiedCount: 0 }));

  return {
    scrapedCount: results.length,
    symbols: results.map(r => r.symbol),
    notifiedEvents: notifyRes.notifiedCount || 0,
    completedAt: new Date().toISOString()
  };
}

module.exports = {
  scrapeStockIntelligence,
  scrapeAllTrackedStocks,
  notifyCriticalIntelEvents,
  classifyEventText,
  resolveUrlTemplate,
  slugifyCompanyName
};
