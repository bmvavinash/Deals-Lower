const crypto = require('crypto');
const { listChromeTargets, connectCdpSocket } = require('./chromeCdpHelper');
const { parseStockMessage, generateSignalId } = require('./stockSignalParser');
const { resolveSignalTickerAndQuote } = require('./marketQuoteService');
const {
  saveRawMessage,
  saveSignals,
  saveNotification,
  saveWhatsAppScrapeStatus,
  getWhatsAppScrapeStatus,
  memoryDB
} = require('../database/stocksMultiDB');
const { dispatchWhatsAppAdvisoryAlert } = require('./genericTelegramDispatcher');
const { generateBestInsights } = require('./stockInsightsAggregator');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('whatsappLiveExtractor');

const DEFAULT_WHATSAPP_TARGET_GROUPS = ['SOIC 3yr Research', 'Watchlist model'];

/**
 * Parse WhatsApp Web `data-pre-plain-text` header (e.g. "[10:30 am, 10/11/2026] SOIC Research: ")
 * into an accurate ISO timestamp (IST +05:30) + sender name, with domIndex ms tie-breaker so
 * newer chat rows always sort strictly ahead of older ones in the same minute.
 */
function parseWhatsAppHeader(headerStr, domIndex = 0, existingTimestamp = null, totalMessages = 1) {
  let sender = null;
  let parsedMs = null;

  if (headerStr && typeof headerStr === 'string') {
    const bracketMatch = headerStr.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (bracketMatch) {
      const dtPart = bracketMatch[1].trim();
      const rawSender = (bracketMatch[2] || '').replace(/:\s*$/, '').trim();
      if (rawSender) sender = rawSender;

      // Expected dtPart formats:
      // "10:30 am, 10/11/2026" | "14:05, 10/11/2026" | "10/11/2026, 10:30 am" | "10:30 am, 10/11/26"
      const timeMatch = dtPart.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
      const dateMatch = dtPart.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);

      if (timeMatch && dateMatch) {
        let hours = parseInt(timeMatch[1], 10);
        const minutes = parseInt(timeMatch[2], 10);
        const seconds = timeMatch[3] ? parseInt(timeMatch[3], 10) : 0;
        const ampm = timeMatch[4] ? timeMatch[4].toLowerCase() : null;

        if (ampm === 'pm' && hours < 12) hours += 12;
        if (ampm === 'am' && hours === 12) hours = 0;

        const p1 = parseInt(dateMatch[1], 10);
        const p2 = parseInt(dateMatch[2], 10);
        let year = parseInt(dateMatch[3], 10);
        if (year < 100) year += 2000;

        const buildIstMs = (y, m, d) => {
          if (m < 1 || m > 12 || d < 1 || d > 31) return NaN;
          const pad = n => String(n).padStart(2, '0');
          return Date.parse(`${y}-${pad(m)}-${pad(d)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}+05:30`);
        };

        // When both DD/MM and MM/DD are valid and <= now + 24h, choose the one closest to today (handles US & India WA locales)
        const nowPlusDay = Date.now() + 24 * 60 * 60 * 1000;
        const ddmmyyyy = buildIstMs(year, p2, p1);
        const mmddyyyy = buildIstMs(year, p1, p2);
        const candidates = [ddmmyyyy, mmddyyyy].filter(ms => !isNaN(ms) && ms <= nowPlusDay);

        if (candidates.length > 0) {
          parsedMs = Math.max(...candidates);
        } else if (!isNaN(ddmmyyyy)) {
          parsedMs = ddmmyyyy;
        } else if (!isNaN(mmddyyyy)) {
          parsedMs = mmddyyyy;
        }
      }
    }
  }

  if (parsedMs && !isNaN(parsedMs)) {
    // Sub-second domIndex ordering keeps same-minute messages strictly ordered bottom-to-top
    return {
      timestamp: new Date(parsedMs + (domIndex % 900)).toISOString(),
      sender
    };
  }

  // Fallback for headerless DOM messages: preserve prior stored timestamp so old messages don't jump to top
  if (existingTimestamp) {
    return { timestamp: existingTimestamp, sender };
  }
  const offsetBackMs = Math.max(0, (totalMessages - domIndex)) * 1000;
  return {
    timestamp: new Date(Date.now() - offsetBackMs).toISOString(),
    sender
  };
}

/**
 * Helper to select chat/group via WhatsApp Web Lists filter pills (at top below search bar on Left).
 * Avoids disruptive typing into the search input.
 */
async function selectChatViaListOrClick(waCdp, targetChatName) {
  if (!targetChatName) return false;

  try {
    // 0. Primary Fast-Path: Use WhatsApp Web's internal ChatCollection + Cmd.openChatAt (100% resilient)
    const directSelect = await waCdp.evaluate(async (q) => {
      try {
        const Cmd = window.require?.('WAWebCmd')?.Cmd;
        const ChatCollection = window.require?.('WAWebChatCollection')?.ChatCollection;
        if (!Cmd || !ChatCollection) return { success: false, reason: 'No Cmd/ChatCollection' };

        const knownJids = {
          'soic 3yr research': '120363265236697761@g.us',
          'watchlist model': '120363428049446259@g.us'
        };
        const jid = knownJids[q.toLowerCase().trim()];
        let chat = null;
        if (jid && ChatCollection.get) chat = ChatCollection.get(jid);
        if (!chat && ChatCollection.models) {
          chat = ChatCollection.models.find(c => {
            const name = (c.name || c.formattedTitle || '').toLowerCase();
            return name.includes(q.toLowerCase());
          });
        }
        if (!chat && jid && ChatCollection.find) {
          chat = await ChatCollection.find(jid);
        }

        if (chat && Cmd) {
          Cmd.openChatAt({ chat });
          return { success: true, chatName: chat.name || chat.formattedTitle };
        }
        return { success: false, reason: 'Chat not found' };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }, targetChatName);

    if (directSelect?.success) {
      logger.info(`Successfully opened chat "${directSelect.chatName}" using WhatsApp internal Cmd.`);
      await new Promise(r => setTimeout(r, 1500));
      return true;
    }

    // 1. Check if target chat is already open in #main
    const isAlreadyOpen = await waCdp.evaluate((q) => {
      const headerTitle = document.querySelector('#main header span[dir="auto"]')?.innerText.toLowerCase() || '';
      return headerTitle.includes(q.toLowerCase());
    }, targetChatName);

    if (isAlreadyOpen) {
      logger.info(`Target chat "${targetChatName}" is already active in #main.`);
      return true;
    }

    // 2. Ensure "Stock" list tab (or custom list) is active in top list filter bar
    await waCdp.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('#side button[role="tab"], #side div[role="tab"]'));
      const stockTab = tabs.find(t => (t.innerText || '').trim().toLowerCase() === 'stock');
      if (stockTab && stockTab.getAttribute('aria-selected') !== 'true') {
        stockTab.click();
      }
    });
    await new Promise(r => setTimeout(r, 600));

    // 3. Look for target chat in #pane-side
    let clickTarget = await waCdp.evaluate((q) => {
      const pane = document.querySelector('#pane-side');
      if (!pane) return null;
      const spans = Array.from(pane.querySelectorAll('span[title]'));
      const match = spans.find(s => (s.getAttribute('title') || '').toLowerCase().includes(q.toLowerCase()));
      if (match) {
        const r = match.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: match.getAttribute('title') };
        }
      }
      return null;
    }, targetChatName);

    // 4. If not found under Stock list, try "All" list tab
    if (!clickTarget) {
      await waCdp.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll('#side button[role="tab"], #side div[role="tab"]'));
        const allTab = tabs.find(t => (t.innerText || '').trim().toLowerCase() === 'all');
        if (allTab && allTab.getAttribute('aria-selected') !== 'true') {
          allTab.click();
        }
      });
      await new Promise(r => setTimeout(r, 600));

      clickTarget = await waCdp.evaluate((q) => {
        const pane = document.querySelector('#pane-side');
        if (!pane) return null;
        const spans = Array.from(pane.querySelectorAll('span[title]'));
        const match = spans.find(s => (s.getAttribute('title') || '').toLowerCase().includes(q.toLowerCase()));
        if (match) {
          const r = match.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: match.getAttribute('title') };
          }
        }
        return null;
      }, targetChatName);
    }

    // 5. If found via list item, click directly
    if (clickTarget) {
      logger.info(`Found chat "${clickTarget.title}" via WhatsApp List. Clicking point (${Math.round(clickTarget.x)}, ${Math.round(clickTarget.y)})...`);
      await waCdp.clickPoint(clickTarget.x, clickTarget.y);
      await new Promise(r => setTimeout(r, 2000));

      const isConfirmed = await waCdp.evaluate((q) => {
        const headerTitle = document.querySelector('#main header span[dir="auto"]')?.innerText.toLowerCase() || '';
        return headerTitle.includes(q.toLowerCase());
      }, targetChatName);

      if (isConfirmed) {
        logger.info(`Successfully switched to "${targetChatName}" using Lists.`);
        return true;
      }
    }

    // 6. Resilient fallback: search bar
    logger.info(`Chat "${targetChatName}" not immediately clickable in Lists; falling back to search.`);
    return await searchAndSelectChat(waCdp, targetChatName);

  } catch (err) {
    logger.warn(`selectChatViaListOrClick failed for "${targetChatName}":`, { error: err.message });
    return false;
  }
}

/**
 * Fallback helper to auto-search and open a specific WhatsApp chat/group
 */
async function searchAndSelectChat(waCdp, searchQuery) {
  if (!searchQuery) return false;
  try {
    const isTargetAlreadyOpen = await waCdp.evaluate((q) => {
      const headerTitle = document.querySelector('#main header span[dir="auto"]')?.innerText.toLowerCase() || '';
      return headerTitle.includes(q.toLowerCase());
    }, searchQuery);

    if (isTargetAlreadyOpen) {
      logger.info(`Target chat matching "${searchQuery}" is already active in #main.`);
      return true;
    }

    logger.info(`Searching for chat matching "${searchQuery}" in WhatsApp...`);
    const searchFound = await waCdp.evaluate((query) => {
      const input = document.querySelector('input[placeholder*="Search"]') ||
                    document.querySelector('input[aria-label*="Search"]') ||
                    document.querySelector('input[role="textbox"]');
      if (!input) return false;
      input.focus();
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, searchQuery);

    if (searchFound) {
      await new Promise(r => setTimeout(r, 2000));

      const matchRect = await waCdp.evaluate((q) => {
        const nodes = document.querySelectorAll('span[title], div[data-testid="cell-frame-container"], div[role="listitem"]');
        for (const el of nodes) {
          const text = el.getAttribute('title') || el.innerText || '';
          if (text.toLowerCase().includes(q.toLowerCase())) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }
          }
        }
        return null;
      }, searchQuery);

      if (matchRect) {
        await waCdp.clickPoint(matchRect.x, matchRect.y);
      } else {
        await waCdp.pressKey('ArrowDown');
        await new Promise(r => setTimeout(r, 500));
        await waCdp.pressKey('Enter');
      }

      await new Promise(r => setTimeout(r, 2500));
      logger.info(`Successfully selected search result for "${searchQuery}".`);
      return true;
    }
  } catch (err) {
    logger.warn('Could not auto-search chat in WhatsApp:', { error: err.message });
  }
  return false;
}

/**
 * Extract rows & parse signals from the currently active chat in #main
 */
async function extractChatMessagesFromCdp(waCdp, defaultChatTitle = 'WhatsApp Chat') {
  const chatData = await waCdp.evaluate(() => {
    const mainEl = document.querySelector('#main');
    if (!mainEl) {
      return {
        hasMain: false,
        error: 'No active chat open. Please click a group or chat in WhatsApp Web.'
      };
    }

    // Chat Title
    const headerEl = mainEl.querySelector('header');
    let chatTitle = 'Active WhatsApp Chat';
    if (headerEl) {
      const titleSpan = headerEl.querySelector('span[dir="auto"]');
      if (titleSpan && titleSpan.innerText.trim()) {
        chatTitle = titleSpan.innerText.trim();
      }
    }

    // Extract rows from #main
    const rows = mainEl.querySelectorAll('div[role="row"]');
    const messages = [];

    rows.forEach((r, idx) => {
      const copyable = r.querySelector('[data-pre-plain-text]') || r.querySelector('.copyable-text');
      const timeHeader = copyable ? copyable.getAttribute('data-pre-plain-text') : null;
      const textSpan = r.querySelector('span.selectable-text');
      const text = textSpan ? textSpan.innerText : (copyable ? copyable.innerText : '');
      const authorHintEl = r.querySelector('span[dir="auto"][aria-label]') || r.querySelector('span._ahx_');
      const authorHint = authorHintEl ? authorHintEl.innerText?.trim() : null;

      if (text && text.trim().length > 0) {
        messages.push({
          header: timeHeader,
          text: text.trim(),
          authorHint,
          domIndex: idx
        });
      }
    });

    // Also merge messages from internal ChatCollection model to ensure zero loss from DOM virtualization
    try {
      const ChatCollection = window.require?.('WAWebChatCollection')?.ChatCollection;
      if (ChatCollection) {
        const activeChat = ChatCollection.models?.find(c => (c.name || c.formattedTitle || '').toLowerCase() === chatTitle.toLowerCase());
        if (activeChat && activeChat.msgs?._models) {
          activeChat.msgs._models.forEach((m, idx) => {
            const body = m.body || m.caption || m.__x_body || m.__x_caption;
            if (body && typeof body === 'string' && body.trim().length > 0) {
              const alreadyHas = messages.some(existing => existing.text.trim() === body.trim());
              if (!alreadyHas) {
                const author = m.author ? (m.author._serialized || m.author) : null;
                const d = m.t ? new Date(m.t * 1000) : new Date();
                const pad = n => String(n).padStart(2, '0');
                const timeHeader = `[${pad(d.getHours())}:${pad(d.getMinutes())}, ${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()}] ${author || chatTitle}: `;
                messages.push({
                  header: timeHeader,
                  text: body.trim(),
                  authorHint: author,
                  domIndex: 1000 + idx
                });
              }
            }
          });
        }
      }
    } catch (_) {}

    return {
      hasMain: true,
      chatTitle,
      messages
    };
  });

  if (!chatData || !chatData.hasMain) {
    logger.warn(chatData?.error || 'Failed to read chat #main');
    return { success: false, message: chatData?.error, extractedSignals: [] };
  }

  const effectiveChatTitle = chatData.chatTitle || defaultChatTitle;
  logger.info(`Extracted ${chatData.messages.length} messages from "${effectiveChatTitle}"`);

  const rawSaved = [];
  const totalMsgs = chatData.messages.length;
  const candidateSignals = [];

  for (let i = 0; i < totalMsgs; i++) {
    const msg = chatData.messages[i];
    const { timestamp: realTimestamp, sender } = parseWhatsAppHeader(
      msg.header,
      msg.domIndex ?? i,
      null,
      totalMsgs
    );
    const effectiveSender = sender || msg.authorHint || effectiveChatTitle;
    const minuteIso = realTimestamp ? realTimestamp.slice(0, 16) : '';
    const normText = (msg.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const msgHashId = 'WA_MSG_' + crypto
      .createHash('sha1')
      .update(`${effectiveChatTitle.toLowerCase()}|${effectiveSender.toLowerCase()}|${minuteIso}|${normText}`)
      .digest('hex')
      .slice(0, 16);

    const prevRaw = memoryDB.rawMessages ? memoryDB.rawMessages[msgHashId] : null;
    const canonicalTimestamp = prevRaw?.timestamp || realTimestamp;

    const parseResult = parseStockMessage(msg.text, {
      source: `WhatsApp: ${effectiveChatTitle}`,
      sender: effectiveSender,
      rawHeader: msg.header,
      timestamp: canonicalTimestamp
    });

    const matchedSymbols = [...new Set(
      (parseResult.signals || []).map(s => s.symbol).filter(Boolean)
    )];

    const rawRecord = await saveRawMessage({
      id: msgHashId,
      source: `WhatsApp: ${effectiveChatTitle}`,
      sourceType: 'whatsapp',
      chatTitle: effectiveChatTitle,
      header: msg.header,
      sender: effectiveSender,
      text: msg.text,
      timestamp: canonicalTimestamp,
      domIndex: msg.domIndex ?? i,
      matchedSymbols,
      isTradeSignal: Boolean(parseResult.isTradeSignal)
    });
    rawSaved.push(rawRecord);

    if (parseResult.isTradeSignal && parseResult.signals.length > 0) {
      for (const sig of parseResult.signals) {
        const resolvedSig = sig.requiresClarification
          ? await resolveSignalTickerAndQuote(sig)
          : sig;
        candidateSignals.push({
          ...resolvedSig,
          sender: effectiveSender,
          rawHeader: msg.header || resolvedSig.rawHeader || null,
          timestamp: canonicalTimestamp
        });
      }
    }
  }

  // Deduplicate: retain only the latest advisory per symbol in this chat
  const latestBySymbol = new Map();
  for (const sig of candidateSignals) {
    latestBySymbol.set(sig.symbol.toUpperCase(), sig);
  }

  // Enrich with CMP & notify on genuine updates
  const extractedSignals = [];
  for (const [sym, sig] of latestBySymbol.entries()) {
    const id = generateSignalId(sig.symbol, sig.action, sig.entryPrice, sig.timestamp, sig.source || `WhatsApp: ${effectiveChatTitle}`);
    const truthSig = {
      ...sig,
      id,
      sourcePriority: 1,
      isSourceOfTruth: true,
      sourceLabel: `WhatsApp: ${effectiveChatTitle} (Source of Truth)`
    };

    const evaluated = await resolveSignalTickerAndQuote(truthSig);
    const existing = memoryDB.signals ? memoryDB.signals[id] : null;
    const msgHash = `${truthSig.symbol}_${truthSig.action}_${truthSig.entryPrice || truthSig.entryMax}_${truthSig.rating || 0}_${(truthSig.rawText || '').trim()}`;

    const isNewOrUpdatedWA = !existing ||
      !existing.lastNotifiedMsgHash ||
      (existing.lastNotifiedMsgHash !== msgHash && (
        existing.action !== truthSig.action ||
        existing.entryPrice !== truthSig.entryPrice ||
        existing.rating !== truthSig.rating ||
        existing.rawText !== truthSig.rawText
      ));

    if (isNewOrUpdatedWA) {
      evaluated.lastNotifiedMsgHash = msgHash;
      evaluated.lastNotifiedStatus = evaluated.status;
      evaluated.lastNotifiedAt = new Date().toISOString();

      logger.info(`📢 New/Updated WhatsApp advisory detected for ${evaluated.symbol} from "${effectiveChatTitle}". Dispatching alert...`);
      dispatchWhatsAppAdvisoryAlert(evaluated).catch(err => {
        logger.warn('Failed to dispatch WhatsApp advisory alert:', { error: err.message });
      });

      const isExitCall = ['SELL', 'EXIT', 'COMPLETE_EXIT', 'PARTIAL_EXIT'].includes((evaluated.action || '').toUpperCase());
      await saveNotification({
        id: `NOTIF_WA_${evaluated.symbol}_${crypto.createHash('sha1').update(msgHash).digest('hex').slice(0, 8)}`,
        signalId: id,
        symbol: evaluated.symbol,
        companyName: evaluated.companyName || evaluated.symbol,
        type: isExitCall ? 'TARGET_EXIT' : 'WHATSAPP_ADVISORY',
        action: evaluated.action,
        status: evaluated.status,
        currentCMP: evaluated.currentCMP,
        entryMax: evaluated.entryMax || evaluated.entryPrice,
        targetLevel: evaluated.target1 || evaluated.entryMax || evaluated.entryPrice,
        sender: evaluated.sender,
        rawHeader: evaluated.rawHeader || null,
        rawText: evaluated.rawText,
        source: evaluated.source,
        message: `WhatsApp (${evaluated.sender || 'Advisor'}): ${evaluated.action} ${evaluated.symbol}${evaluated.entryMax || evaluated.entryPrice ? ' @ ₹' + (evaluated.entryMax || evaluated.entryPrice) : ''}`,
        timestamp: evaluated.timestamp || new Date().toISOString()
      });
    } else if (existing) {
      evaluated.lastNotifiedMsgHash = existing.lastNotifiedMsgHash;
      evaluated.lastNotifiedStatus = existing.lastNotifiedStatus;
      evaluated.lastNotifiedAt = existing.lastNotifiedAt;
    }

    extractedSignals.push(evaluated);
  }

  if (extractedSignals.length > 0) {
    await saveSignals(extractedSignals);
    logger.info(`Saved ${extractedSignals.length} stock signals from "${effectiveChatTitle}" to database.`);
  }

  const latestMessageText = chatData.messages.length > 0
    ? chatData.messages[chatData.messages.length - 1].text
    : null;

  return {
    success: true,
    chatTitle: effectiveChatTitle,
    totalMessagesScanned: chatData.messages.length,
    signalsFound: extractedSignals.length,
    extractedSignals,
    latestMessageText
  };
}

/**
 * Scrape multiple WhatsApp groups (e.g. ['SOIC 3yr Research', 'Watchlist model'])
 * in a single connected session, updating the per-group scrape status in stocksMultiDB.
 */
async function extractMultipleWhatsAppChats(options = {}) {
  const port = options.port || parseInt(process.env.STOCKS_CHROME_PORT || process.env.CHROME_DEBUGGER_PORT || '9223', 10);
  const targetGroups = options.groups && options.groups.length > 0
    ? options.groups
    : DEFAULT_WHATSAPP_TARGET_GROUPS;

  logger.info(`Connecting via CDP to Chrome port ${port} for multi-group WhatsApp extraction (${targetGroups.join(', ')})...`);

  let waCdp;
  const groupResults = {};
  const allExtractedSignals = [];

  try {
    const targets = await listChromeTargets(port);
    const pageTargets = targets.filter(t => t.type === 'page');
    const waTarget = pageTargets.find(t => (t.url || '').includes('web.whatsapp.com') && t.title && t.title.toLowerCase().includes('whatsapp')) ||
                     pageTargets.find(t => (t.url || '').includes('web.whatsapp.com') && t.title && t.title.trim().length > 0) ||
                     pageTargets.find(t => (t.url || '').includes('web.whatsapp.com'));

    if (!waTarget?.webSocketDebuggerUrl) {
      throw new Error(`WhatsApp Web tab not found among ${pageTargets.length} Chrome page tab(s) on port ${port}.`);
    }

    waCdp = await connectCdpSocket(waTarget.webSocketDebuggerUrl, 20000);
    const pageTitle = await waCdp.evaluate(() => document.title).catch(() => 'WhatsApp');
    logger.info(`Attached to WhatsApp Web page: "${pageTitle}" for ${targetGroups.length} groups.`);

    for (const groupName of targetGroups) {
      try {
        logger.info(`--- Scraping WhatsApp group: "${groupName}" ---`);
        const isSelected = await selectChatViaListOrClick(waCdp, groupName);
        if (!isSelected) {
          groupResults[groupName] = {
            groupName,
            lastScrapedAt: new Date().toISOString(),
            status: 'chat_not_found',
            totalMessagesScanned: 0,
            signalsFound: 0,
            lastError: `Could not open chat "${groupName}" via Lists or Search`
          };
          continue;
        }

        // Wait 1.5s for DOM to settle
        await new Promise(r => setTimeout(r, 1500));

        // Extract messages from #main
        const chatExtract = await extractChatMessagesFromCdp(waCdp, groupName);
        if (chatExtract.success) {
          groupResults[groupName] = {
            groupName: chatExtract.chatTitle || groupName,
            lastScrapedAt: new Date().toISOString(),
            status: 'success',
            totalMessagesScanned: chatExtract.totalMessagesScanned || 0,
            signalsFound: chatExtract.signalsFound || 0,
            lastError: null,
            latestMessage: chatExtract.latestMessageText ? chatExtract.latestMessageText.slice(0, 80) : null
          };
          if (chatExtract.extractedSignals?.length > 0) {
            allExtractedSignals.push(...chatExtract.extractedSignals);
          }
        } else {
          groupResults[groupName] = {
            groupName,
            lastScrapedAt: new Date().toISOString(),
            status: 'error',
            totalMessagesScanned: 0,
            signalsFound: 0,
            lastError: chatExtract.error || chatExtract.message || 'Failed to extract messages'
          };
        }

        // Small delay between switching groups
        await new Promise(r => setTimeout(r, 1200));

      } catch (groupErr) {
        logger.error(`Error scraping group "${groupName}":`, { error: groupErr.message });
        groupResults[groupName] = {
          groupName,
          lastScrapedAt: new Date().toISOString(),
          status: 'error',
          totalMessagesScanned: 0,
          signalsFound: 0,
          lastError: groupErr.message
        };
      }
    }

    await waCdp.close();
    waCdp = null;

    // Persist per-group scrape status
    await saveWhatsAppScrapeStatus(groupResults);

    // If new signals found across groups, regenerate insights
    if (allExtractedSignals.length > 0) {
      generateBestInsights().catch(err => {
        logger.warn('Failed to regenerate insights after multi-group WhatsApp sync:', { error: err.message });
      });
    }

    const totalScanned = Object.values(groupResults).reduce((sum, g) => sum + (g.totalMessagesScanned || 0), 0);
    const totalSignals = Object.values(groupResults).reduce((sum, g) => sum + (g.signalsFound || 0), 0);

    return {
      success: true,
      groupsScraped: Object.keys(groupResults),
      groupsStatus: groupResults,
      totalMessagesScanned: totalScanned,
      totalSignalsFound: totalSignals,
      extractedSignals: allExtractedSignals
    };

  } catch (err) {
    if (waCdp) {
      try { await waCdp.close(); } catch (_) {}
    }
    logger.error('Multi-group WhatsApp extraction failed:', { error: err.message });
    return {
      success: false,
      error: err.message,
      groupsStatus: groupResults,
      extractedSignals: []
    };
  }
}

/**
 * Backwards-compatible single-chat or multi-chat extraction wrapper
 */
async function extractActiveWhatsAppChat(options = {}) {
  if (options.chatQuery && !['SOIC', 'SOIC Research', 'SOIC 3yr Research'].includes(options.chatQuery)) {
    return extractMultipleWhatsAppChats({ ...options, groups: [options.chatQuery] });
  }
  return extractMultipleWhatsAppChats(options);
}

module.exports = {
  extractActiveWhatsAppChat,
  extractMultipleWhatsAppChats,
  selectChatViaListOrClick,
  searchAndSelectChat,
  DEFAULT_WHATSAPP_TARGET_GROUPS
};
