'use strict';

/**
 * WhatsApp Channel Notification Service
 * Supports broadcasting deal alerts to a configured WhatsApp Channel once enabled.
 *
 * Strictly obeys 512MB Render cloud memory budget & distributed execution rules:
 * - No Selenium/Chrome imports at module load time (lazy-loaded only when invoked locally/daemon).
 * - If invoked in cloud (`process.env.RENDER === 'true'`) without a webhookUrl, queues the job
 *   to Firebase `commandsQueue` for Oracle/local daemon execution.
 */

const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('whatsapp-channel-service');

/**
 * Validates whether WhatsApp Channel delivery is enabled and properly configured.
 */
function getWhatsAppConfigStatus(config = {}) {
  const wa = config || {};
  if (wa.enabled !== true) {
    return { ready: false, reason: 'disabled_pending_config' };
  }

  const hasWebhook = typeof wa.webhookUrl === 'string' && wa.webhookUrl.trim().startsWith('http');
  const hasChannelUrl = typeof wa.channelUrl === 'string' && wa.channelUrl.trim().startsWith('http');
  const hasChannelId = typeof wa.channelId === 'string' && wa.channelId.trim().length > 0;
  const hasChannelName = typeof wa.channelName === 'string' && wa.channelName.trim().length > 0;

  if (!hasWebhook && !hasChannelUrl && !hasChannelId && !hasChannelName) {
    return { ready: false, reason: 'missing_channel_target' };
  }

  return {
    ready: true,
    mode: hasWebhook ? 'webhook' : 'whatsapp_web'
  };
}

/**
 * Formats a concise, readable WhatsApp message for a deal/slot broadcast.
 */
function formatWhatsAppDealMessage({
  title = '',
  body = '',
  link = 'https://lowerdeal.com',
  label = '',
  deals = [],
  date = ''
} = {}) {
  const lines = [];
  if (title) {
    lines.push(`🔥 *${title.replace(/\s*\|\s*LowerDeal$/i, '').trim()}*`);
  } else if (label) {
    lines.push(`🔥 *${label} ARE LIVE!*`);
  }

  if (date) {
    lines.push(`📅 *Date:* ${date}`);
  }
  if (body) {
    lines.push('');
    lines.push(body);
  }

  if (Array.isArray(deals) && deals.length > 0) {
    lines.push('');
    lines.push('*Top Deals:*');
    deals.slice(0, 4).forEach((d, idx) => {
      const cleanTitle = String(d.title || 'Deal').slice(0, 52).trim();
      const priceStr = d.price ? `₹${d.price}` : '';
      const discStr = d.discount || d.discountPercentage ? ` (${d.discount || d.discountPercentage}% OFF)` : '';
      lines.push(`${idx + 1}. ${cleanTitle}${priceStr ? ` — *${priceStr}*` : ''}${discStr}`);
    });
  }

  lines.push('');
  lines.push(`👉 *Grab deals now:* ${link || 'https://lowerdeal.com'}`);
  return lines.join('\n');
}

/**
 * Resolves Firebase default DB cleanly without importing heavy modules.
 */
function getPrimaryDb() {
  try {
    const app = admin.apps.find(a => a.name === '[DEFAULT]');
    if (app) return app.database();
  } catch (_) {}
  return null;
}

/**
 * Dispatches WhatsApp Channel alert via an external webhook endpoint if configured.
 */
async function sendViaWebhook(waConfig, payload) {
  const res = await fetch(waConfig.webhookUrl.trim(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channelId: waConfig.channelId || null,
      channelName: waConfig.channelName || null,
      channelUrl: waConfig.channelUrl || null,
      title: payload.title || '',
      text: payload.text,
      link: payload.link || 'https://lowerdeal.com',
      imageUrl: payload.imageUrl || ''
    })
  });

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Webhook HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
  }

  return {
    success: true,
    mode: 'webhook',
    status: res.status
  };
}

/**
 * Queues a WhatsApp Channel broadcast to Firebase commandsQueue when running in cloud container.
 */
async function enqueueWhatsAppChannelJob(waConfig, payload) {
  const db = getPrimaryDb();
  if (!db) {
    return { success: false, skipped: true, reason: 'firebase_unavailable_for_queue' };
  }

  const jobId = `wa_ch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await db.ref(`whatsapp_channel_jobs/${jobId}`).set({
    id: jobId,
    status: 'pending',
    createdAt: new Date().toISOString(),
    config: {
      channelName: waConfig.channelName || '',
      channelId: waConfig.channelId || '',
      channelUrl: waConfig.channelUrl || ''
    },
    payload: {
      title: payload.title || '',
      text: payload.text,
      link: payload.link || 'https://lowerdeal.com',
      imageUrl: payload.imageUrl || ''
    }
  });

  await db.ref('commandsQueue').push({
    id: jobId,
    name: `WhatsApp Channel Alert: ${payload.title || 'Deal Drop'}`,
    command: `node scripts/sendWhatsappChannelAlert.js --jobId=${jobId}`,
    targetDaemon: 'all',
    triggeredBy: 'deal-notification-dispatcher',
    status: 'pending',
    createdAt: new Date().toISOString()
  });

  logger.info(`📥 Queued WhatsApp Channel alert job "${jobId}" for local/Oracle daemon execution.`);
  return {
    success: true,
    queued: true,
    jobId
  };
}

/**
 * Opens the target WhatsApp Channel in Chrome (port 9222 or profile) and sends the text message.
 * Uses lazy-loaded Selenium WebDriver so cloud API processes carry zero overhead.
 */
async function sendViaWhatsAppWeb(waConfig, text) {
  const { Builder, By, Key, until } = require('selenium-webdriver');
  const chrome = require('selenium-webdriver/chrome');
  require('chromedriver');

  const port = Number(waConfig.debuggerPort || 9222);
  const options = new chrome.Options();

  let attachedToExisting = false;
  if (waConfig.useExistingChrome !== false) {
    try {
      const checkRes = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (checkRes.ok) {
        options.options_['debuggerAddress'] = `127.0.0.1:${port}`;
        attachedToExisting = true;
      }
    } catch (_) {
      logger.warn(`Chrome debugger port ${port} not active; falling back to Chrome profile launch.`);
    }
  }

  if (!attachedToExisting) {
    options.addArguments('--headless=new', '--no-sandbox', '--disable-dev-shm-usage');
  }

  const driver = await new Builder()
    .forBrowser('chrome')
    .setChromeOptions(options)
    .build();

  try {
    const targetUrl = (waConfig.channelUrl && waConfig.channelUrl.trim()) ||
      (waConfig.channelId ? `https://web.whatsapp.com/channel/${waConfig.channelId.trim()}` : 'https://web.whatsapp.com');

    await driver.get(targetUrl);
    await driver.sleep(Number(waConfig.delayMs || 4000));

    // If only channelName was given without direct channelUrl/channelId, search under Channels tab
    if (!waConfig.channelUrl && !waConfig.channelId && waConfig.channelName) {
      const channelsBtn = await driver.wait(
        until.elementLocated(By.css('[aria-label*="Channels" i], [title*="Channels" i], [data-icon="newsletter-outline"]')),
        15000
      );
      await channelsBtn.click();
      await driver.sleep(1500);

      const channelNameEscaped = waConfig.channelName.replace(/'/g, "\\'");
      const targetEl = await driver.wait(
        until.elementLocated(By.xpath(`//span[contains(@title, '${channelNameEscaped}') or contains(text(), '${channelNameEscaped}')]`)),
        15000
      );
      await targetEl.click();
      await driver.sleep(1500);
    }

    const composer = await driver.wait(
      until.elementLocated(By.css('footer div[contenteditable="true"], div[contenteditable="true"][data-tab="10"]')),
      25000
    );
    await composer.click();

    const lines = String(text || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await composer.sendKeys(lines[i]);
      }
      if (i < lines.length - 1) {
        await composer.sendKeys(Key.chord(Key.SHIFT, Key.ENTER));
      }
    }

    await driver.sleep(500);
    await composer.sendKeys(Key.RETURN);
    await driver.sleep(1500);

    logger.info('✅ WhatsApp Channel message dispatched via WhatsApp Web.');
    return {
      success: true,
      mode: attachedToExisting ? 'chrome_9222' : 'selenium_headless'
    };
  } finally {
    // Never quit the user's persistent debugger browser
    if (!attachedToExisting) {
      try { await driver.quit(); } catch (_) {}
    }
  }
}

/**
 * Main entry point for dispatching a WhatsApp Channel broadcast.
 */
async function sendWhatsAppChannelAlert({
  text = '',
  title = '',
  body = '',
  link = 'https://lowerdeal.com',
  label = '',
  deals = [],
  date = '',
  imageUrl = '',
  config = {}
} = {}) {
  const status = getWhatsAppConfigStatus(config);
  if (!status.ready) {
    return {
      success: false,
      skipped: true,
      reason: status.reason
    };
  }

  const messageText = text || formatWhatsAppDealMessage({ title, body, link, label, deals, date });

  if (status.mode === 'webhook') {
    return await sendViaWebhook(config, { title, text: messageText, link, imageUrl });
  }

  const isCloud = process.env.RENDER === 'true' || process.env.DISABLE_BROWSER === 'true';
  if (isCloud) {
    return await enqueueWhatsAppChannelJob(config, { title, text: messageText, link, imageUrl });
  }

  return await sendViaWhatsAppWeb(config, messageText);
}

module.exports = {
  getWhatsAppConfigStatus,
  formatWhatsAppDealMessage,
  sendWhatsAppChannelAlert
};
