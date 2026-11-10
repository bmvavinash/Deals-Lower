'use strict';

/**
 * WhatsApp Channel Notification Service
 * Supports nested domain/topic WhatsApp Channels (mirroring telegramTopicsConfig.json)
 * and routes WhatsApp Web automation strictly to the local Chrome debugging port 9222.
 *
 * - Remote environments (GitHub Actions, Render Cloud, Oracle VM) enqueue jobs to Firebase
 *   RTDB `commandsQueue` with `targetDaemon: 'local'`.
 * - Local daemon executes queued jobs against the authenticated WhatsApp Web session on 127.0.0.1:9222.
 * - Zero Selenium/Chrome imports at module load time (512MB Render memory budget compliant).
 */

const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('whatsapp-channel-service');

const WHATSAPP_CONFIG_PATH = path.join(__dirname, '../config/whatsappChannelsConfig.json');

function loadWhatsAppChannelsConfigFile() {
  try {
    if (fs.existsSync(WHATSAPP_CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(WHATSAPP_CONFIG_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn('Could not read whatsappChannelsConfig.json:', { error: err.message });
  }
  return {};
}

function hasChannelTarget(target = {}) {
  if (!target || typeof target !== 'object') return false;
  return Boolean(
    (typeof target.channelUrl === 'string' && target.channelUrl.trim().startsWith('http')) ||
    (typeof target.channelId === 'string' && target.channelId.trim().length > 0) ||
    (typeof target.name === 'string' && target.name.trim().length > 0) ||
    (typeof target.channelName === 'string' && target.channelName.trim().length > 0)
  );
}

/**
 * Resolves all matching nested WhatsApp Channel destinations (e.g. amazon, flipkart, slot_deals, general)
 * for a given domain ('deals' or 'stocks') and attributes, plus flat top-level fallback.
 */
function resolveWhatsAppDestinations({
  domain = 'deals',
  category = '',
  platform = '',
  slot = '',
  topicKey = ''
} = {}, rawConfig = {}) {
  const fileCfg = loadWhatsAppChannelsConfigFile();
  const waCfg = rawConfig || {};
  const domainBlock = {
    ...(fileCfg[domain] || {}),
    ...(waCfg[domain] || {})
  };
  const nestedChannels = {
    ...(fileCfg[domain]?.channels || {}),
    ...(waCfg[domain]?.channels || {})
  };

  const globalEnabled = waCfg.enabled === true || domainBlock.enabled === true;
  if (!globalEnabled) {
    return { enabled: false, reason: 'disabled_pending_config', targets: [] };
  }

  const webhookUrl = typeof waCfg.webhookUrl === 'string' ? waCfg.webhookUrl.trim() : '';
  const hasWebhook = webhookUrl.startsWith('http');

  const candidateKeys = [];
  if (topicKey) candidateKeys.push(String(topicKey).toLowerCase().trim());
  if (platform) candidateKeys.push(String(platform).toLowerCase().trim());
  if (category) candidateKeys.push(String(category).toLowerCase().trim().replace(/[\s&]+/g, '_'));
  if (slot) candidateKeys.push('slot_deals');
  candidateKeys.push(domainBlock.defaultChannel || 'general');

  const uniqueKeys = [...new Set(candidateKeys.filter(Boolean))];
  const resolvedTargets = [];
  const seenSignatures = new Set();

  for (const key of uniqueKeys) {
    const ch = nestedChannels[key];
    if (!ch || ch.enabled === false) continue;
    // Allow channel if explicitly enabled OR inherited when target fields are configured
    const isChannelActive = ch.enabled === true || (waCfg.enabled === true && hasChannelTarget(ch));
    if (!isChannelActive || !hasChannelTarget(ch)) continue;

    const sig = `${ch.channelUrl || ''}|${ch.channelId || ''}|${ch.name || ch.channelName || ''}`;
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      resolvedTargets.push({
        key,
        name: (ch.name || ch.channelName || '').trim(),
        channelId: (ch.channelId || '').trim(),
        channelUrl: (ch.channelUrl || '').trim()
      });
    }
  }

  // Fallback to top-level flat target if no nested channels matched
  if (resolvedTargets.length === 0 && hasChannelTarget(waCfg)) {
    resolvedTargets.push({
      key: 'general',
      name: (waCfg.channelName || '').trim(),
      channelId: (waCfg.channelId || '').trim(),
      channelUrl: (waCfg.channelUrl || '').trim()
    });
  }

  if (resolvedTargets.length === 0 && !hasWebhook) {
    return { enabled: true, reason: 'missing_channel_target', targets: [] };
  }

  return {
    enabled: true,
    mode: hasWebhook ? 'webhook' : 'local_9222',
    debuggerPort: Number(domainBlock.debuggerPort || waCfg.debuggerPort || 9222),
    delayMs: Number(domainBlock.delayMs || waCfg.delayMs || 4000),
    webhookUrl,
    targets: resolvedTargets
  };
}

/**
 * Backwards-compatible status helper evaluating overall WhatsApp Channel readiness.
 */
function getWhatsAppConfigStatus(config = {}, context = {}) {
  const resolution = resolveWhatsAppDestinations(context, config);
  if (!resolution.enabled) {
    return { ready: false, reason: 'disabled_pending_config' };
  }
  if (resolution.reason === 'missing_channel_target') {
    return { ready: false, reason: 'missing_channel_target' };
  }
  return {
    ready: true,
    mode: resolution.mode,
    targets: resolution.targets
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

function getPrimaryDb() {
  try {
    const app = admin.apps.find(a => a.name === '[DEFAULT]');
    if (app) return app.database();
  } catch (_) {}
  return null;
}

function isRemoteRunnerEnvironment() {
  return Boolean(
    process.env.RENDER === 'true' ||
    process.env.DISABLE_BROWSER === 'true' ||
    process.env.CI === 'true' ||
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.DAEMON_TYPE === 'oracle'
  );
}

async function isLocalChromeDebuggerAlive(port = 9222) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
    clearTimeout(timer);
    return Boolean(res && res.ok);
  } catch (_) {
    return false;
  }
}

async function sendViaWebhook(webhookUrl, target, payload) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channelKey: target?.key || 'general',
      channelId: target?.channelId || null,
      channelName: target?.name || null,
      channelUrl: target?.channelUrl || null,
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
    channelKey: target?.key || 'general',
    status: res.status
  };
}

/**
 * Enqueues a WhatsApp Channel broadcast to Firebase `commandsQueue` strictly targeted to `local`,
 * so GitHub Actions, Render Cloud, or Oracle VM offload delivery to local Chrome port 9222.
 */
async function enqueueWhatsAppChannelJob(targets, resolution, payload) {
  const db = getPrimaryDb();
  if (!db) {
    throw new Error('Firebase unavailable to queue WhatsApp local 9222 job');
  }

  const jobId = `wa_ch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await db.ref(`whatsapp_channel_jobs/${jobId}`).set({
    id: jobId,
    status: 'pending',
    executionTarget: 'local',
    debuggerPort: resolution.debuggerPort || 9222,
    delayMs: resolution.delayMs || 4000,
    targets,
    createdAt: new Date().toISOString(),
    payload: {
      title: payload.title || '',
      text: payload.text,
      link: payload.link || 'https://lowerdeal.com',
      imageUrl: payload.imageUrl || ''
    }
  });

  await db.ref('commandsQueue').push({
    id: jobId,
    name: `WhatsApp Local 9222 Alert: ${payload.title || 'Deal Drop'}`,
    command: `node scripts/sendWhatsappChannelAlert.js --jobId=${jobId}`,
    targetDaemon: 'local',
    priority: 2,
    triggeredBy: 'deal-notification-dispatcher',
    status: 'pending',
    createdAt: new Date().toISOString()
  });

  logger.info(`📥 Queued local Chrome 9222 WhatsApp job "${jobId}" (${targets.length} channel target(s)).`);
  return {
    success: true,
    queued: true,
    targetDaemon: 'local',
    debuggerPort: resolution.debuggerPort || 9222,
    jobId,
    targets: targets.map(t => t.key)
  };
}

/**
 * Attaches exclusively to the local Chrome debugger at 127.0.0.1:9222 (where Web WhatsApp is logged in)
 * and delivers the message to each resolved WhatsApp Channel target.
 */
async function sendViaLocalChrome9222(targets, resolution, text) {
  const port = Number(resolution.debuggerPort || 9222);
  const alive = await isLocalChromeDebuggerAlive(port);
  if (!alive) {
    throw new Error(`Local Chrome Web WhatsApp debugger at 127.0.0.1:${port} is unreachable`);
  }

  const { Builder, By, Key, until } = require('selenium-webdriver');
  const chrome = require('selenium-webdriver/chrome');
  require('chromedriver');

  const options = new chrome.Options();
  options.options_['debuggerAddress'] = `127.0.0.1:${port}`;

  const driver = await new Builder()
    .forBrowser('chrome')
    .setChromeOptions(options)
    .build();

  const perTargetResults = [];

  for (const target of targets) {
    try {
      const targetUrl = target.channelUrl ||
        (target.channelId ? `https://web.whatsapp.com/channel/${target.channelId}` : 'https://web.whatsapp.com');

      await driver.get(targetUrl);
      await driver.sleep(Number(resolution.delayMs || 4000));

      if (!target.channelUrl && !target.channelId && target.name) {
        const channelsBtn = await driver.wait(
          until.elementLocated(By.css('[aria-label*="Channels" i], [title*="Channels" i], [data-icon="newsletter-outline"]')),
          15000
        );
        await channelsBtn.click();
        await driver.sleep(1500);

        const channelNameEscaped = target.name.replace(/'/g, "\\'");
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

      logger.info(`✅ WhatsApp Channel alert delivered via Chrome ${port} (${target.key}).`);
      perTargetResults.push({ key: target.key, success: true });
    } catch (targetErr) {
      logger.error(`❌ WhatsApp Channel send failed for "${target.key}":`, { error: targetErr.message });
      perTargetResults.push({ key: target.key, success: false, error: targetErr.message });
    }
  }

  const anySuccess = perTargetResults.some(r => r.success);
  const failedTargets = perTargetResults.filter(r => !r.success);
  return {
    success: anySuccess && failedTargets.length === 0,
    partialSuccess: anySuccess && failedTargets.length > 0,
    mode: `chrome_${port}`,
    results: perTargetResults,
    error: failedTargets.length > 0 ? failedTargets.map(f => `${f.key}: ${f.error}`).join('; ') : undefined
  };
}

/**
 * Main entry point for dispatching WhatsApp Channel broadcasts across one or more nested channels.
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
  domain = 'deals',
  category = '',
  platform = '',
  slot = '',
  topicKey = '',
  config = {}
} = {}) {
  const resolution = resolveWhatsAppDestinations({ domain, category, platform, slot, topicKey }, config);
  if (!resolution.enabled) {
    return {
      success: false,
      skipped: true,
      reason: 'disabled_pending_config'
    };
  }
  if (resolution.reason === 'missing_channel_target') {
    return {
      success: false,
      skipped: true,
      reason: 'missing_channel_target'
    };
  }

  const messageText = text || formatWhatsAppDealMessage({ title, body, link, label, deals, date });

  try {
    if (resolution.mode === 'webhook') {
      const targetsToSend = resolution.targets.length > 0 ? resolution.targets : [{ key: 'webhook' }];
      const webhookResults = [];
      for (const target of targetsToSend) {
        webhookResults.push(await sendViaWebhook(resolution.webhookUrl, target, { title, text: messageText, link, imageUrl }));
      }
      return {
        success: webhookResults.every(r => r.success),
        mode: 'webhook',
        results: webhookResults
      };
    }

    // Remote environments (GitHub Actions / Render / Oracle) delegate strictly to local Chrome 9222 daemon
    if (isRemoteRunnerEnvironment() || config.forceQueue === true) {
      return await enqueueWhatsAppChannelJob(resolution.targets, resolution, {
        title,
        text: messageText,
        link,
        imageUrl
      });
    }

    return await sendViaLocalChrome9222(resolution.targets, resolution, messageText);
  } catch (err) {
    logger.error('WhatsApp Channel dispatch failed:', { error: err.message });
    return {
      success: false,
      error: err.message
    };
  }
}

module.exports = {
  WHATSAPP_CONFIG_PATH,
  loadWhatsAppChannelsConfigFile,
  resolveWhatsAppDestinations,
  getWhatsAppConfigStatus,
  formatWhatsAppDealMessage,
  isLocalChromeDebuggerAlive,
  sendWhatsAppChannelAlert
};
