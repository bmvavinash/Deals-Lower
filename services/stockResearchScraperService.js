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
  const m = String(str || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function classifyEventText(text = '') {
  const clean = cleanText(text);
  if (!clean) return null;
  for (const rule of EVENT_RULES) {
    if (rule.pattern.test(clean)) {
      return {
        type: rule.type,
        label: rule.label,
        severity: rule.severity
      };
    }
  }
  return null;
}

function fetchUrlText(targetUrl, options = {}) {
  const timeoutMs = options.timeoutMs || 9000;
  const maxRedirects = options.maxRedirects ?? 3;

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
          if (body.length < 1500000) body += chunk;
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

function resolveUrlTemplate(template, ctx) {
  return String(template || '')
    .replace(/\{SYMBOL\}/g, encodeURIComponent(ctx.symbol))
    .replace(/\{LOWER_SYMBOL\}/g, encodeURIComponent(ctx.symbol.toLowerCase()))
    .replace(/\{NAME\}/g, encodeURIComponent(ctx.companyName || ctx.symbol))
    .replace(/\{QUERY\}/g, encodeURIComponent(`"${ctx.companyName || ctx.symbol}"`))
    .replace(/\{SLUG\}/g, encodeURIComponent(ctx.slug || ctx.symbol.toLowerCase()));
}

/**
 * Scrape rich fundamentals, quarterly progress, shareholding shifts & announcements from Screener.in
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
    const attempt = await fetchUrlText(url, { timeoutMs: 9000 });
    if (attempt.ok && attempt.body && attempt.body.includes('top-ratios')) {
      const $chk = cheerio.load(attempt.body);
      const hasNumericRatio = /\d/.test($chk('#top-ratios .number').first().text() || '');
      if (hasNumericRatio) {
        res = attempt;
        usedUrl = attempt.finalUrl || url;
        break;
      }
      // Remember consolidated response only as fallback if standalone also lacks numbers
      if (!res) {
        res = attempt;
        usedUrl = attempt.finalUrl || url;
      }
    }
  }

  // Search Screener API if symbol path didn't directly match (e.g. GVT&D or renamed NSE ticker)
  if (!res) {
    const query = encodeURIComponent(companyHint || cleanSym);
    const searchRes = await fetchUrlText(`https://www.screener.in/api/company/search/?q=${query}`, { timeoutMs: 7000 });
    if (searchRes.ok && searchRes.body) {
      try {
        const list = JSON.parse(searchRes.body);
        if (Array.isArray(list) && list.length > 0 && list[0].url) {
          usedUrl = `https://www.screener.in${list[0].url}`;
          const pageRes = await fetchUrlText(usedUrl, { timeoutMs: 9000 });
          if (pageRes.ok && pageRes.body) res = pageRes;
        }
      } catch (_) {}
    }
  }

  if (!res || !res.ok || !res.body) {
    return {
      status: 'blocked',
      url: candidates[0],
      error: res?.error || `HTTP ${res?.status || 0}`,
      fundamentals: {},
      quarterlyProgress: null,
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

  // Extract latest 4 quarters Sales & Net Profit progression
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
      const label = cells[0].replace(/\s*\+$/, '').toLowerCase();
      qRows[label] = cells.slice(1);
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

  // Extract Shareholding Pattern & Promoter/Institutional delta
  let shareholding = null;
  const shRows = {};
  const shHeaders = [];
  $('#shareholding table thead th').each((_, th) => {
    const t = cleanText($(th).text());
    if (t) shHeaders.push(t);
  });
  $('#shareholding table tbody tr').each((_, tr) => {
    const cells = [];
    $(tr).find('td').each((__, td) => cells.push(cleanText($(td).text())));
    if (cells.length >= 2) {
      const label = cells[0].replace(/\s*\+$/, '').toLowerCase();
      shRows[label] = cells.slice(1);
    }
  });
  const promArr = shRows['promoters'] || null;
  if (promArr && promArr.length > 0) {
    const latestProm = parseNum(promArr[promArr.length - 1]);
    const prevProm = promArr.length >= 2 ? parseNum(promArr[promArr.length - 2]) : null;
    const fiiArr = shRows['fiis'] || [];
    const diiArr = shRows['diis'] || [];
    shareholding = {
      period: shHeaders.length > 1 ? shHeaders[shHeaders.length - 1] : null,
      promoters: latestProm,
      promoterDelta: (latestProm !== null && prevProm !== null) ? Number((latestProm - prevProm).toFixed(2)) : null,
      fii: fiiArr.length ? parseNum(fiiArr[fiiArr.length - 1]) : null,
      dii: diiArr.length ? parseNum(diiArr[diiArr.length - 1]) : null
    };
  }

  const pros = [];
  $('.pros li').each((_, li) => {
    const t = cleanText($(li).text());
    if (t) pros.push(t);
  });
  const cons = [];
  $('.cons li').each((_, li) => {
    const t = cleanText($(li).text());
    if (t) cons.push(t);
  });

  // Extract Screener recent announcements/documents for acquisition/transition signals
  const docEvents = [];
  $('#documents a').slice(0, 12).each((_, a) => {
    const title = cleanText($(a).text());
    const href = $(a).attr('href');
    const cls = classifyEventText(title);
    if (title && cls && cls.type !== 'EARNINGS') {
      docEvents.push({
        title,
        link: href ? new URL(href, 'https://www.screener.in').toString() : usedUrl,
        source: 'Screener Documents',
        type: cls.type,
        label: cls.label,
        severity: cls.severity,
        publishedAt: new Date().toISOString()
      });
    }
  });

  if (shareholding && shareholding.promoterDelta !== null && Math.abs(shareholding.promoterDelta) >= 0.5) {
    docEvents.push({
      title: `Promoter holding ${shareholding.promoterDelta > 0 ? 'increased' : 'reduced'} by ${Math.abs(shareholding.promoterDelta)}% to ${shareholding.promoters}% (${shareholding.period || 'Latest Qtr'})`,
      link: usedUrl,
      source: 'Screener Shareholding',
      type: 'TRANSITION',
      label: 'Promoter Stake Shift',
      severity: 'HIGH',
      publishedAt: new Date().toISOString()
    });
  }

  return {
    status: 'ok',
    url: usedUrl,
    companyName: pageTitle || companyHint || cleanSym,
    sector: sectorLinks[0] || null,
    industry: sectorLinks[1] || null,
    about,
    fundamentals: ratios,
    quarterlyProgress,
    shareholding,
    pros: pros.slice(0, 5),
    cons: cons.slice(0, 5),
    events: docEvents
  };
}

/**
 * Fetch recent corporate announcements & news (acquisitions, transitions, capex, earnings) via Google News RSS
 */
async function scrapeNewsTransitionsForStock(symbol, companyName = '', customUrl = null) {
  const ctx = {
    symbol,
    companyName: companyName || symbol,
    slug: slugifyCompanyName(companyName || symbol)
  };
  const url = customUrl
    ? resolveUrlTemplate(customUrl, ctx)
    : resolveUrlTemplate('https://news.google.com/rss/search?q={QUERY}+acquisition+OR+merger+OR+CEO+OR+CFO+OR+order+OR+results+stock&hl=en-IN&gl=IN&ceid=IN:en', ctx);

  const res = await fetchUrlText(url, { timeoutMs: 9000 });
  if (!res.ok || !res.body) {
    return { status: 'blocked', url, events: [], error: res.error || `HTTP ${res.status}` };
  }

  const events = [];
  const $ = cheerio.load(res.body, { xmlMode: true });
  $('item').slice(0, 12).each((_, item) => {
    const title = cleanText($(item).find('title').text());
    const link = cleanText($(item).find('link').text());
    const pubDate = cleanText($(item).find('pubDate').text());
    const source = cleanText($(item).find('source').text()) || 'Corporate News';
    if (!title) return;

    // Ensure the headline reasonably relates to the company or ticker
    const lowerTitle = title.toLowerCase();
    const symLower = symbol.toLowerCase();
    const firstWord = cleanText(companyName || '').toLowerCase().split(' ').find(w => w.length >= 4) || symLower;
    if (!lowerTitle.includes(symLower) && !lowerTitle.includes(firstWord)) return;

    const cls = classifyEventText(title) || { type: 'NEWS', label: 'News Update', severity: 'INFO' };
    events.push({
      title,
      link: link || url,
      source,
      type: cls.type,
      label: cls.label,
      severity: cls.severity,
      publishedAt: pubDate ? new Date(pubDate).toISOString() : new Date().toISOString()
    });
  });

  return {
    status: events.length > 0 ? 'ok' : 'partial',
    url,
    events
  };
}

/**
 * Scrape generic or custom research website (Tijori, Trendlyne, Tickertape, NSE, or user-added URLs)
 */
async function scrapeGenericWebsiteForStock(site, ctx) {
  const url = resolveUrlTemplate(site.urlTemplate, ctx);
  const res = await fetchUrlText(url, { timeoutMs: 8000 });

  if (!res.ok || !res.body) {
    return {
      siteId: site.id,
      siteName: site.name,
      category: site.category,
      url,
      status: res.status === 403 || res.status === 401 ? 'blocked' : 'unreachable',
      httpStatus: res.status || 0,
      summary: `${site.name} page linked (live scrape blocked/HTTP ${res.status || 'timeout'})`,
      detectedEvents: [],
      scrapedAt: new Date().toISOString()
    };
  }

  const $ = cheerio.load(res.body);
  const title = cleanText($('title').text());
  const metaDesc = cleanText($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '');

  // Scan headings & summary paragraphs for progress snippets or M&A/transition mentions
  const snippets = [];
  const detectedEvents = [];
  $('h1, h2, h3, .card, .summary, p, li').slice(0, 60).each((_, el) => {
    const txt = cleanText($(el).text());
    if (txt.length >= 25 && txt.length <= 240) {
      const cls = classifyEventText(txt);
      if (cls && (cls.type === 'ACQUISITION' || cls.type === 'TRANSITION' || cls.type === 'CAPEX_ORDER')) {
        detectedEvents.push({
          title: txt.slice(0, 180),
          link: url,
          source: site.name,
          type: cls.type,
          label: cls.label,
          severity: cls.severity,
          publishedAt: new Date().toISOString()
        });
      }
      if (snippets.length < 4 && /\d+%|\b(?:roe|roce|pe|revenue|profit|margin|order|growth)\b/i.test(txt)) {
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
      ? `${site.name} requires interactive browser verification; direct stock link attached.`
      : (metaDesc || snippets.join(' • ') || title || `${site.name} snapshot captured`).slice(0, 320),
    highlights: snippets.slice(0, 3),
    detectedEvents: detectedEvents.slice(0, 5),
    scrapedAt: new Date().toISOString()
  };
}

/**
 * Compute normalized progress health headline from fundamentals + quarterly progression + events
 */
function buildProgressSummary(symbol, screenerData, events) {
  const qp = screenerData?.quarterlyProgress;
  const f = screenerData?.fundamentals || {};
  const parts = [];

  if (qp?.salesYoYPercent !== null && qp?.salesYoYPercent !== undefined) {
    parts.push(`Sales ${qp.salesYoYPercent >= 0 ? '+' : ''}${qp.salesYoYPercent}% YoY`);
  }
  if (qp?.profitYoYPercent !== null && qp?.profitYoYPercent !== undefined) {
    parts.push(`PAT ${qp.profitYoYPercent >= 0 ? '+' : ''}${qp.profitYoYPercent}% YoY`);
  }
  if (f.roce !== null && f.roce !== undefined) parts.push(`ROCE ${f.roce}%`);
  if (f.stockPE !== null && f.stockPE !== undefined) parts.push(`P/E ${f.stockPE}`);

  const highEvents = events.filter(e => e.type === 'ACQUISITION' || e.type === 'TRANSITION');
  if (highEvents.length > 0) {
    parts.push(`${highEvents.length} Transition/M&A alert${highEvents.length > 1 ? 's' : ''}`);
  }

  let trajectory = 'STEADY';
  if ((qp?.profitYoYPercent >= 20 && (qp?.salesYoYPercent ?? 0) >= 12) || (f.roce >= 18 && (qp?.profitYoYPercent ?? 0) > 10)) {
    trajectory = 'STRONG_GROWTH';
  } else if ((qp?.profitYoYPercent !== null && qp?.profitYoYPercent < -10) || (qp?.salesYoYPercent !== null && qp?.salesYoYPercent < -5)) {
    trajectory = 'MODERATING';
  }

  return {
    trajectory,
    headline: parts.length > 0 ? parts.join(' | ') : `${symbol} profile synced`,
    salesYoYPercent: qp?.salesYoYPercent ?? null,
    profitYoYPercent: qp?.profitYoYPercent ?? null,
    criticalEventCount: highEvents.length
  };
}

/**
 * Scrape all enabled research websites for a single stock and persist into Multi-DB
 */
async function scrapeStockIntelligence(symbol, options = {}) {
  const cleanSym = String(symbol || '').toUpperCase().trim();
  if (!cleanSym || /^\d/.test(cleanSym)) return null;

  const existingIntel = await getStockIntel(cleanSym).catch(() => null);
  const allSignals = options.signalsList || await getAllSignals().catch(() => []);
  const sigMatch = allSignals.find(s => String(s.symbol || '').toUpperCase().trim() === cleanSym);
  const companyHint = options.companyName || existingIntel?.companyName || sigMatch?.companyName || cleanSym;

  const websites = (await getResearchWebsites()).filter(w => w.enabled !== false);
  const screenerSite = websites.find(w => w.scraperType === 'screener' || w.id === 'site_screener');

  // 1. Always scrape Screener first (if enabled) so resolved canonical companyName/slug enriches Tijori & Tickertape URLs
  let screenerData = null;
  if (screenerSite) {
    screenerData = await scrapeScreenerForStock(cleanSym, companyHint);
  }

  const resolvedCompanyName = screenerData?.companyName || companyHint || cleanSym;
  const ctx = {
    symbol: cleanSym,
    companyName: resolvedCompanyName,
    slug: slugifyCompanyName(resolvedCompanyName)
  };

  const websiteSnapshots = [];
  const rawEvents = [...(screenerData?.events || [])];

  if (screenerSite && screenerData) {
    websiteSnapshots.push({
      siteId: screenerSite.id,
      siteName: screenerSite.name,
      category: screenerSite.category,
      url: screenerData.url,
      status: screenerData.status,
      summary: screenerData.about || (screenerData.fundamentals?.stockPE ? `P/E ${screenerData.fundamentals.stockPE} | ROCE ${screenerData.fundamentals.roce || '-'}%` : 'Screener profile'),
      scrapedAt: new Date().toISOString()
    });
  }

  // 2. Scrape remaining enabled websites in parallel (News RSS + Tijori + Trendlyne + Tickertape + Custom user sites)
  const otherSites = websites.filter(w => !screenerSite || w.id !== screenerSite.id);
  const otherResults = await Promise.all(otherSites.map(async (site) => {
    try {
      if (site.scraperType === 'news_rss' || /news\.google\.com\/rss/i.test(site.urlTemplate)) {
        const newsRes = await scrapeNewsTransitionsForStock(cleanSym, resolvedCompanyName, site.urlTemplate);
        rawEvents.push(...(newsRes.events || []));
        return {
          siteId: site.id,
          siteName: site.name,
          category: site.category,
          url: newsRes.url,
          status: newsRes.status,
          summary: newsRes.events.length > 0 ? newsRes.events[0].title : 'No recent major news matched',
          eventCount: newsRes.events.length,
          scrapedAt: new Date().toISOString()
        };
      }
      const genRes = await scrapeGenericWebsiteForStock(site, ctx);
      if (Array.isArray(genRes.detectedEvents) && genRes.detectedEvents.length > 0) {
        rawEvents.push(...genRes.detectedEvents);
      }
      return genRes;
    } catch (err) {
      return {
        siteId: site.id,
        siteName: site.name,
        category: site.category,
        url: resolveUrlTemplate(site.urlTemplate, ctx),
        status: 'error',
        summary: err.message,
        scrapedAt: new Date().toISOString()
      };
    }
  }));
  websiteSnapshots.push(...otherResults);

  // Deduplicate & sort events (newest & highest severity first)
  const seenEventTitles = new Set();
  const dedupedEvents = [];
  for (const ev of rawEvents) {
    const key = cleanText(ev.title || '').toLowerCase().slice(0, 72);
    if (!key || seenEventTitles.has(key)) continue;
    seenEventTitles.add(key);
    const eventHash = crypto.createHash('sha1').update(`${cleanSym}|${key}`).digest('hex').slice(0, 16);
    dedupedEvents.push({
      ...ev,
      eventHash,
      symbol: cleanSym
    });
  }

  const sevRank = { HIGH: 1, MEDIUM: 2, INFO: 3, LOW: 4 };
  dedupedEvents.sort((a, b) => {
    const sa = sevRank[a.severity] || 5;
    const sb = sevRank[b.severity] || 5;
    if (sa !== sb) return sa - sb;
    return new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0);
  });

  const progressSummary = buildProgressSummary(cleanSym, screenerData, dedupedEvents);

  const intelRecord = {
    symbol: cleanSym,
    companyName: resolvedCompanyName,
    sector: screenerData?.sector || existingIntel?.sector || null,
    industry: screenerData?.industry || existingIntel?.industry || null,
    about: screenerData?.about || existingIntel?.about || null,
    fundamentals: (screenerData && Object.keys(screenerData.fundamentals || {}).length > 0)
      ? screenerData.fundamentals
      : (existingIntel?.fundamentals || {}),
    quarterlyProgress: screenerData?.quarterlyProgress || existingIntel?.quarterlyProgress || null,
    shareholding: screenerData?.shareholding || existingIntel?.shareholding || null,
    pros: (screenerData?.pros && screenerData.pros.length > 0) ? screenerData.pros : (existingIntel?.pros || []),
    cons: (screenerData?.cons && screenerData.cons.length > 0) ? screenerData.cons : (existingIntel?.cons || []),
    progressSummary,
    events: dedupedEvents.slice(0, 15),
    websiteSnapshots,
    scrapedSiteCount: websiteSnapshots.filter(w => w.status === 'ok' || w.status === 'partial').length,
    totalSitesChecked: websiteSnapshots.length,
    lastScrapedAt: new Date().toISOString()
  };

  await saveStockIntel(cleanSym, intelRecord);

  // Update lastScrapedAt stamp on enabled websites
  if (options.updateWebsiteTimestamps) {
    const nowIso = new Date().toISOString();
    for (const site of websites) {
      saveResearchWebsite({ ...site, lastScrapedAt: nowIso }).catch(() => {});
    }
  }

  if (options.notifyNewEvents !== false) {
    await notifyCriticalIntelEvents([intelRecord]).catch(err => {
      logger.debug('Intel notification dispatch note:', { error: err.message });
    });
  }

  return intelRecord;
}

/**
 * Notify users & @dealsequity channel once when NEW Acquisitions or Transitions are detected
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

      freshEvents.push({
        ...ev,
        symbol: intel.symbol,
        companyName: intel.companyName || intel.symbol
      });
    }
  }

  if (freshEvents.length === 0) return { notifiedCount: 0 };

  // Mark seen immediately so concurrent runs don't duplicate
  for (const ev of freshEvents) {
    recordIntelEventNotified(ev.eventHash, {
      symbol: ev.symbol,
      type: ev.type,
      title: ev.title
    });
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

  // 1. Dispatch 1 concise channel digest
  let channelSent = false;
  const dest = resolveDestination('stocks', 'high_conviction');
  if (dest.isConfigured) {
    const lines = freshEvents.slice(0, 12).map(ev => {
      const icon = ev.type === 'ACQUISITION' ? '🤝' : '🔄';
      return `${icon} *${ev.symbol}* (${ev.label}): ${cleanMd(ev.title).slice(0, 140)} _[${cleanMd(ev.source)}]_`;
    });
    const extra = freshEvents.length > 12 ? `\n_+${freshEvents.length - 12} more events_` : '';
    const msg = `📰 *STOCK TRANSITIONS & ACQUISITIONS (${freshEvents.length})*\n` + lines.join('\n') + extra;
    const res = await sendRawTelegramMessage(dest.targetChatId, msg, dest.threadId);
    channelSent = Boolean(res.success);
  }

  // 2. Dispatch concise personal DMs ONLY to users with linked chatId who hold or favorite the stock
  let dmSentCount = 0;
  try {
    const portfolios = await getAllUserPortfolios();
    for (const p of portfolios) {
      const rawUsername = p.telegram?.username || '';
      const cleanUsername = rawUsername.replace(/^@/, '').trim();
      const targetChatId = p.telegram?.chatId || (cleanUsername ? getTelegramChatIdForUsername(cleanUsername) : null);
      if (!targetChatId) continue;

      const userSymbols = new Set([
        ...(p.holdings || []).map(h => String(h.symbol || '').toUpperCase().trim()),
        ...(p.favorites || []).map(f => String(f || '').toUpperCase().trim())
      ]);
      const excludedSet = new Set((p.excludedStocks || []).map(s => String(s || '').toUpperCase().trim()));
      const userEvents = freshEvents.filter(ev => userSymbols.has(ev.symbol) && !excludedSet.has(ev.symbol));

      if (userEvents.length === 0) continue;

      const userLines = userEvents.slice(0, 10).map(ev => {
        const icon = ev.type === 'ACQUISITION' ? '🤝' : '🔄';
        return `${icon} *${ev.symbol}*: ${cleanMd(ev.title).slice(0, 130)} _(${cleanMd(ev.source)})_`;
      });
      const dmText = `📰 *Portfolio Stock Transitions / M&A (${cleanMd(p.userId)})*\n` + userLines.join('\n');
      const dmRes = await sendRawTelegramMessage(targetChatId, dmText);
      if (dmRes.success) dmSentCount++;
    }
  } catch (e) {
    logger.warn('Personal transition DM check note:', { error: e.message });
  }

  return {
    notifiedCount: freshEvents.length,
    channelSent,
    dmSentCount
  };
}

/**
 * Collect distinct tracked symbols across Signals, User Holdings & Favorites and scrape in batches
 */
async function scrapeAllTrackedStocks(options = {}) {
  const limit = Number(options.limit || 60);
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
    // Priority 1: Portfolio holdings & favorites + active WhatsApp signals
    for (const p of portfolios) {
      (p.holdings || []).forEach(h => h.symbol && prioritySet.add(String(h.symbol).toUpperCase().trim()));
      (p.favorites || []).forEach(f => f && prioritySet.add(String(f).toUpperCase().trim()));
    }
    allSignals
      .filter(s => !s.isExpired && s.symbol && !/^\d/.test(s.symbol))
      .sort((a, b) => (Number(b.rating || 0) - Number(a.rating || 0)))
      .forEach(s => prioritySet.add(String(s.symbol).toUpperCase().trim()));

    // Prioritize stale or never-scraped symbols first so every stock gets covered timely
    symbolsToScrape = Array.from(prioritySet)
      .filter(sym => sym && sym.length >= 2 && sym.length <= 15 && !/^\d/.test(sym))
      .sort((a, b) => {
        const tA = new Date(existingIntelMap[a]?.lastScrapedAt || 0).getTime();
        const tB = new Date(existingIntelMap[b]?.lastScrapedAt || 0).getTime();
        return tA - tB;
      })
      .slice(0, limit);
  }

  logger.info(`🌐 Starting multi-website research scrape for ${symbolsToScrape.length} tracked stock(s)...`);

  const results = [];
  const CHUNK_SIZE = 3;
  for (let i = 0; i < symbolsToScrape.length; i += CHUNK_SIZE) {
    const chunk = symbolsToScrape.slice(i, i + CHUNK_SIZE);
    const chunkRes = await Promise.all(chunk.map(sym =>
      scrapeStockIntelligence(sym, {
        signalsList: allSignals,
        notifyNewEvents: false,
        updateWebsiteTimestamps: i === 0
      }).catch(err => {
        logger.warn(`Failed scraping intel for ${sym}:`, { error: err.message });
        return null;
      })
    ));
    results.push(...chunkRes.filter(Boolean));
  }

  // Send 1 batched transition/acquisition alert across all freshly scraped stocks
  const notifyRes = await notifyCriticalIntelEvents(results).catch(() => ({ notifiedCount: 0 }));

  return {
    scrapedCount: results.length,
    symbols: results.map(r => r.symbol),
    notifiedEvents: notifyRes.notifiedCount || 0,
    channelSent: Boolean(notifyRes.channelSent),
    dmSentCount: notifyRes.dmSentCount || 0,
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
