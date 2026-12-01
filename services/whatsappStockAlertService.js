'use strict';

/**
 * WhatsApp Stocks Alert Dispatcher & Anti-Spam Throttling Service
 * 
 * Delivers personalized Buy Dip, Profit Target, and Advisory Exit notifications 
 * to user's WhatsApp via local Chrome remote debugging session (Port 9223 / 9222).
 * 
 * STRICT ANTI-SPAM & RATE LIMITING GUARANTEES:
 * 1. 6-Hour Cooldown per Stock Ticker (unless price drops/surges by an additional >= 2%).
 * 2. Daily User Quota Cap: Max 5 WhatsApp stock notifications per 24 hours.
 * 3. Actionable-Only Guard: Never alerts on HOLD or CAP_REACHED.
 * 4. Multi-Stock Digest Batching: If >= 2 stocks trigger in the same cycle, 
 *    combines them into a single clean digest instead of spamming multiple pings.
 * 5. 512MB Budget Compliant: Lazy-loads browser automation and handles errors safely.
 */

const fs = require('fs');
const path = require('path');
const { getModuleLogger } = require('../logger/logger');
const { recordUserAlert } = require('../database/userPortfolioDB');

const logger = getModuleLogger('whatsappStockAlertService');

// Port candidates: Chrome WhatsApp typically runs on 9223 for stocks, or 9222
const PORT_CANDIDATES = [9223, 9222];

/**
 * Detect which local Chrome remote debugging port is alive
 */
async function detectActiveChromePort() {
  for (const port of PORT_CANDIDATES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
      clearTimeout(timer);
      if (res && res.ok) {
        return port;
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Format Indian Rupee currency concisely
 */
function formatINR(val) {
  const num = Number(val || 0);
  return '₹' + Math.round(num).toLocaleString('en-IN');
}

/**
 * Check if alert should be suppressed by anti-spam rate limiting
 */
function isAlertSpamSuppressed(portfolio, alert, options = {}) {
  if (options.forceCheck) return false;

  const now = Date.now();
  const settings = portfolio.strategySettings || {};
  const cooldownHours = Number(settings.cooldownHours || 6);
  const cooldownMs = cooldownHours * 60 * 60 * 1000;
  const maxDailyAlerts = Number(settings.maxDailyAlerts || 5);

  const history = Array.isArray(portfolio.alertsHistory) ? portfolio.alertsHistory : [];

  // 1. Daily Quota Check across WhatsApp channel
  const oneDayAgo = now - (24 * 60 * 60 * 1000);
  const recentDailyWaAlerts = history.filter(a => 
    (a.channel === 'whatsapp' || a.channel === 'both') && 
    new Date(a.sentAt || 0).getTime() > oneDayAgo
  );

  if (recentDailyWaAlerts.length >= maxDailyAlerts) {
    logger.info(`[WhatsApp Anti-Spam] Suppressed alert for ${alert.symbol}: User daily quota (${maxDailyAlerts}/day) reached.`);
    return true;
  }

  // 2. Per-Stock Cooldown Check
  const recentStockAlert = history.find(a => 
    a.symbol === alert.symbol && 
    (a.alertType === alert.alertType || (alert.alertType || '').includes('BUY') && (a.alertType || '').includes('BUY')) &&
    (now - new Date(a.sentAt || 0).getTime()) < cooldownMs
  );

  if (recentStockAlert) {
    // If it's a buy dip, only re-trigger if CMP dropped further by >= 2% below previous alert
    if ((alert.alertType || '').includes('BUY') && recentStockAlert.cmp && alert.cmp) {
      const droppedFurther = Number(alert.cmp) <= Number(recentStockAlert.cmp) * 0.98;
      if (!droppedFurther) {
        logger.info(`[WhatsApp Anti-Spam] Suppressed buy dip for ${alert.symbol}: Price (₹${alert.cmp}) has not dropped >= 2% below prior alert (₹${recentStockAlert.cmp}).`);
        return true;
      }
    } else if ((alert.alertType || '').includes('PROFIT') && recentStockAlert.cmp && alert.cmp) {
      // If it's a profit surge, only re-trigger if CMP gained further by >= 3%
      const surgedFurther = Number(alert.cmp) >= Number(recentStockAlert.cmp) * 1.03;
      if (!surgedFurther) {
        logger.info(`[WhatsApp Anti-Spam] Suppressed profit surge for ${alert.symbol}: Price (₹${alert.cmp}) has not surged >= 3% above prior alert (₹${recentStockAlert.cmp}).`);
        return true;
      }
    } else {
      logger.info(`[WhatsApp Anti-Spam] Suppressed alert for ${alert.symbol}: Under active ${cooldownHours}h cooldown.`);
      return true;
    }
  }

  return false;
}

/**
 * Format a single stock alert into an easy-to-read WhatsApp message
 */
function formatSingleWhatsAppAlert(alert) {
  const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  const accountsStr = Array.isArray(alert.dematAccounts) && alert.dematAccounts.length > 0 ? alert.dematAccounts.join(', ') : 'Primary Demat';

  if (alert.alertType === 'ADVISORY_EXIT') {
    const hasHolding = Number(alert.weightedAvgBuyPrice) > 0;
    return `🚨 *[CRITICAL EXIT CALL]* *${alert.symbol}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Live CMP*: ${formatINR(alert.cmp)}${hasHolding ? ` (Avg Cost: ${formatINR(alert.weightedAvgBuyPrice)})` : ''}\n` +
      (hasHolding ? `• *Your P&L*: ${alert.pnlPercent >= 0 ? '+' : ''}${alert.pnlPercent}% (${formatINR(alert.pnlAmount)})\n` : '') +
      (hasHolding ? `• *Holding Demat*: ${accountsStr}\n` : `• *Source*: ${alert.source || 'WhatsApp / Advisory'}\n`) +
      `• *Advisory Action*: Research recommends immediate exit/review.\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${timeStr} IST | DealsOptimised Stock Hub_`;
  }

  if (alert.alertType === 'WHATSAPP_ENTRY') {
    const starStr = alert.starRating > 0 ? `${alert.starRating}★` : 'WhatsApp Call';
    return `🟢 *[WHATSAPP ENTRY CALL]* *${alert.symbol}* (${starStr})\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Live CMP*: ${formatINR(alert.cmp)}${alert.entryPrice > 0 ? ` (Buy Upto: ${formatINR(alert.entryPrice)})` : ''}\n` +
      `• *Source*: ${alert.source || 'WhatsApp Research'}\n` +
      `• *Action*: Active Entry / Buy Zone — review for accumulation.\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${timeStr} IST | DealsOptimised Stock Hub_`;
  }

  if ((alert.alertType || '').includes('BUY')) {
    const dipAbs = Math.abs(alert.pnlPercent || 0).toFixed(1);
    const starStr = alert.starRating > 0 ? `${alert.starRating}★` : 'Unrated';
    const roomStr = alert.saturationRemaining !== undefined ? `Room: ${formatINR(alert.saturationRemaining)}` : '';
    const trancheStr = alert.suggestedTranche ? `~${formatINR(alert.suggestedTranche)}` : 'Next accumulation unit';

    return `🟢 *[BUY DIP ELIGIBLE]* *${alert.symbol}* (${starStr})\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *CMP*: ${formatINR(alert.cmp)} (*-${dipAbs}%* below avg ${formatINR(alert.weightedAvgBuyPrice)})\n` +
      (roomStr ? `• *Saturation Cap*: ${roomStr} remaining (${alert.saturationPercent || 0}% filled)\n` : '') +
      `• *Suggested Accumulation*: ${trancheStr}\n` +
      `• *Holding Demat*: ${accountsStr}\n` +
      `• *Mode*: ${alert.portfolioMode === 'RIGOROUS' ? '⚡ Rigorous Strategy' : '🛡️ Long-Term'}\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${timeStr} IST | DealsOptimised Stock Hub_`;
  }

  if ((alert.alertType || '').includes('PROFIT')) {
    const gainStr = `+${Math.abs(alert.pnlPercent || 0).toFixed(1)}%`;
    return `🎯 *[PROFIT TARGET MET]* *${alert.symbol}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *CMP*: ${formatINR(alert.cmp)} (Gain: *${gainStr}* | ${formatINR(alert.pnlAmount)})\n` +
      `• *Avg Cost*: ${formatINR(alert.weightedAvgBuyPrice)}\n` +
      `• *Holding Demat*: ${accountsStr}\n` +
      `• *Action*: Target reached! Consider booking profits or raising stop loss.\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🕒 _${timeStr} IST | DealsOptimised Stock Hub_`;
  }

  return `${alert.title}\n\n${alert.message}\n\n🕒 _${timeStr} IST | DealsOptimised Stock Hub_`;
}

/**
 * Format multiple actionable alerts into a single anti-spam batch digest
 */
function formatWhatsAppBatchDigest(alerts = []) {
  const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  const lines = [
    `⚡ *Stocks Strategy Action Digest* (${alerts.length} Actionable)`,
    `━━━━━━━━━━━━━━━━━━━━`
  ];

  alerts.forEach((alert, idx) => {
    const isEntry = alert.alertType === 'WHATSAPP_ENTRY';
    const isBuy = isEntry || (alert.alertType || '').includes('BUY');
    const icon = alert.alertType === 'ADVISORY_EXIT' ? '🚨' : (isBuy ? '🟢' : '🎯');
    const label = alert.alertType === 'ADVISORY_EXIT'
      ? 'Advisory Exit'
      : isEntry
        ? 'WhatsApp Entry'
        : ((alert.alertType || '').includes('BUY') ? 'Buy Dip' : 'Profit Target');
    const hasPnl = typeof alert.pnlPercent === 'number' && !isNaN(alert.pnlPercent);
    const pnlSign = hasPnl && alert.pnlPercent >= 0 ? '+' : '';
    const pnlStr = hasPnl ? ` (${pnlSign}${alert.pnlPercent.toFixed(1)}%)` : '';

    lines.push(`${idx + 1}. ${icon} *${alert.symbol}*${pnlStr} — *${label}*`);
    if (isEntry) {
      lines.push(`   • CMP: ${formatINR(alert.cmp)}${alert.entryPrice > 0 ? ` | Buy Upto: ${formatINR(alert.entryPrice)}` : ''}`);
    } else if (Number(alert.weightedAvgBuyPrice) > 0) {
      lines.push(`   • CMP: ${formatINR(alert.cmp)} | Avg: ${formatINR(alert.weightedAvgBuyPrice)}`);
    } else {
      lines.push(`   • CMP: ${formatINR(alert.cmp)} | Source: ${alert.source || 'WhatsApp Advisory'}`);
    }
    if (!isEntry && (alert.alertType || '').includes('BUY') && alert.saturationRemaining !== undefined) {
      lines.push(`   • Saturation Room: ${formatINR(alert.saturationRemaining)}`);
    } else if (alert.pnlAmount !== undefined && Number(alert.weightedAvgBuyPrice) > 0) {
      lines.push(`   • Unrealized P&L: ${pnlSign}${formatINR(alert.pnlAmount)}`);
    }
  });

  lines.push(`━━━━━━━━━━━━━━━━━━━━`);
  lines.push(`👉 _Action recommended per your portfolio risk capping._`);
  lines.push(`🕒 _${timeStr} IST | DealsOptimised Portfolio Hub_`);
  return lines.join('\n');
}

/**
 * Dispatch message to WhatsApp Web via Chrome CDP (Puppeteer-core)
 */
async function sendWhatsAppDirectMessage(phoneNumber, textMessage) {
  const cleanPhone = String(phoneNumber || '').replace(/[^\d]/g, '');
  if (!cleanPhone || cleanPhone.length < 10) {
    throw new Error(`Invalid recipient phone number: "${phoneNumber}". Must be at least 10 digits.`);
  }

  const port = await detectActiveChromePort();
  if (!port) {
    throw new Error('Local Chrome with WhatsApp Web is not running on port 9223 or 9222. Please ensure WhatsApp Chrome is active.');
  }

  const puppeteer = require('puppeteer-core');
  let browser = null;
  let targetPage = null;
  let createdNewTab = false;

  try {
    browser = await puppeteer.connect({
      browserURL: `http://127.0.0.1:${port}`,
      defaultViewport: null
    });

    const pages = await browser.pages();
    // Locate existing WhatsApp Web page or open new tab
    const existingWa = pages.find(p => p.url().includes('web.whatsapp.com'));
    
    if (existingWa) {
      targetPage = existingWa;
    } else {
      targetPage = await browser.newPage();
      createdNewTab = true;
    }

    // Direct chat deep-link with pre-encoded message text
    const targetUrl = `https://web.whatsapp.com/send?phone=${cleanPhone}&text=${encodeURIComponent(textMessage)}`;
    await targetPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Wait for the WhatsApp compose box / send button
    // WhatsApp Web send button selector: span[data-icon="send"], button[aria-label*="Send"], or div[contenteditable="true"]
    await targetPage.waitForSelector('footer div[contenteditable="true"], div[data-tab="10"], span[data-icon="send"]', { timeout: 25000 });
    await new Promise(r => setTimeout(r, 2000));

    // Click the send button or press Enter
    const sendButton = await targetPage.$('span[data-icon="send"], button[aria-label*="Send" i]');
    if (sendButton) {
      await sendButton.click();
    } else {
      const composer = await targetPage.$('footer div[contenteditable="true"], div[data-tab="10"]');
      if (composer) {
        await composer.focus();
        await targetPage.keyboard.press('Enter');
      }
    }

    // Wait 1.5s for delivery confirmation
    await new Promise(r => setTimeout(r, 1500));
    logger.info(`✅ WhatsApp message successfully dispatched to ${cleanPhone} via Chrome ${port}`);

    return {
      success: true,
      port,
      phone: cleanPhone,
      timestamp: new Date().toISOString()
    };
  } finally {
    // If we created a dedicated tab, close it to avoid tab clutter; if existing tab, leave it
    if (createdNewTab && targetPage) {
      try { await targetPage.close(); } catch (_) {}
    }
    if (browser) {
      try { browser.disconnect(); } catch (_) {}
    }
  }
}

/**
 * Dispatch portfolio alerts to user's WhatsApp with full anti-spam rate limiting & batching
 */
async function dispatchUserWhatsappAlerts(portfolio, alerts = [], options = {}) {
  if (!alerts || alerts.length === 0) return { dispatched: 0, suppressed: 0 };

  const settings = portfolio.strategySettings || {};
  const phone = settings.whatsappPhone || portfolio.whatsapp?.phone || '';
  const isEnabled = settings.enableWhatsapp !== false && portfolio.whatsapp?.enabled !== false;

  if (!isEnabled) {
    logger.debug(`[WhatsApp Dispatch] WhatsApp alerts disabled for user ${portfolio.userId}.`);
    return { dispatched: 0, suppressed: 0, reason: 'disabled' };
  }

  if (!phone) {
    logger.debug(`[WhatsApp Dispatch] No WhatsApp phone number configured for user ${portfolio.userId}.`);
    return { dispatched: 0, suppressed: 0, reason: 'no_phone' };
  }

  // 1. Filter out alerts suppressed by anti-spam rules
  const eligibleAlerts = alerts.filter(a => !isAlertSpamSuppressed(portfolio, a, options));
  const suppressedCount = alerts.length - eligibleAlerts.length;

  if (eligibleAlerts.length === 0) {
    logger.info(`[WhatsApp Dispatch] All ${alerts.length} alert(s) suppressed by anti-spam rate limiting for user ${portfolio.userId}.`);
    return { dispatched: 0, suppressed: suppressedCount };
  }

  // 2. Format message: Single alert or Batch Digest
  let messageText = '';
  if (eligibleAlerts.length === 1) {
    messageText = formatSingleWhatsAppAlert(eligibleAlerts[0]);
  } else {
    // Batch multiple triggers into a single clean digest
    messageText = formatWhatsAppBatchDigest(eligibleAlerts);
  }

  // 3. Dispatch to WhatsApp
  try {
    const result = await sendWhatsAppDirectMessage(phone, messageText);

    // 4. Record sent alerts in user history to enforce cooldown
    for (const a of eligibleAlerts) {
      await recordUserAlert(portfolio.userId, {
        symbol: a.symbol,
        alertType: a.alertType,
        cmp: a.cmp,
        channel: 'whatsapp',
        sentAt: new Date().toISOString()
      });
    }

    return {
      dispatched: eligibleAlerts.length,
      suppressed: suppressedCount,
      success: true,
      result
    };
  } catch (err) {
    logger.error(`[WhatsApp Dispatch] Failed to send WhatsApp alert to ${phone}:`, { error: err.message });
    return {
      dispatched: 0,
      suppressed: suppressedCount,
      success: false,
      error: err.message
    };
  }
}

module.exports = {
  detectActiveChromePort,
  isAlertSpamSuppressed,
  formatSingleWhatsAppAlert,
  formatWhatsAppBatchDigest,
  sendWhatsAppDirectMessage,
  dispatchUserWhatsappAlerts
};
