'use strict';

const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const { couponDB } = require('../database/firebaseDB/couponDB');
const { tryAcquireAlertCooldown } = require('./executionPriorityService');

const logger = getModuleLogger('coupon-notification-service');

const BLOCKED_STOCKS_CHANNELS = new Set(['@dealsequity', '-1004332585915']);

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function getNotificationConfig() {
  const defaults = {
    enabled: process.env.COUPONS_TELEGRAM_ENABLED !== 'false',
    channelId: process.env.COUPONS_TELEGRAM_CHAT_ID || '@dealshubglobal',
    maxPerDigest: 5,
    cooldownMinutes: 60
  };

  const db = couponDB.getDb();
  if (!db) return defaults;

  try {
    const snap = await Promise.race([
      db.ref('config/couponNotifications').once('value'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
    ]);
    const val = snap.val();
    if (val && typeof val === 'object') {
      return { ...defaults, ...val };
    }
  } catch (_) {}

  return defaults;
}

function rankCouponsForAlert(coupons) {
  const priorityStores = new Set(['amazon', 'flipkart', 'myntra', 'ajio']);
  return [...coupons].sort((a, b) => {
    const aCode = a.couponCode ? 2 : 0;
    const bCode = b.couponCode ? 2 : 0;
    const aPri = priorityStores.has((a.platformKey || '').toLowerCase()) ? 1 : 0;
    const bPri = priorityStores.has((b.platformKey || '').toLowerCase()) ? 1 : 0;
    return (bCode + bPri) - (aCode + aPri);
  });
}

async function sendTelegramHtmlMessage(chatId, text) {
  if (BLOCKED_STOCKS_CHANNELS.has(String(chatId))) {
    logger.error(`[AIR-TIGHT BLOCKED] Refusing to send coupon alert to stocks channel ${chatId}`);
    return { ok: false, error: 'blocked_channel' };
  }

  const botToken =
    process.env.DEALS_GLOBAL_BOT_KEY ||
    process.env.TELEGRAM_BOT_KEY ||
    constants.DealsGlobalBotKey ||
    constants.TelegramBotKey;

  if (!botToken) {
    return { ok: false, error: 'missing_bot_token' };
  }

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    }),
    signal: AbortSignal.timeout(10000)
  });

  return await res.json();
}

/**
 * Dispatches a clean, deduplicated Telegram digest for newly discovered coupons.
 */
async function notifyNewCoupons(newCoupons = [], { totalActive = 0, force = false } = {}) {
  const candidates = (Array.isArray(newCoupons) ? newCoupons : [])
    .filter((c) => c && c.isActive !== false && !c.notifiedAt && (c.couponCode || c.couponType === 'clip'));

  if (candidates.length === 0) {
    return { sent: false, reason: 'no_new_notifiable_coupons', count: 0 };
  }

  const cfg = await getNotificationConfig();
  if (!cfg.enabled && !force) {
    return { sent: false, reason: 'disabled_in_config', count: candidates.length };
  }

  if (!force) {
    const cooldownMs = Math.max(5, Number(cfg.cooldownMinutes) || 60) * 60 * 1000;
    const lock = await tryAcquireAlertCooldown('coupons_telegram_digest', cooldownMs, {
      candidateCount: candidates.length
    });
    if (!lock.allowed) {
      logger.info(`Coupon Telegram digest skipped (${lock.reason}).`);
      return { sent: false, reason: lock.reason, count: candidates.length };
    }
  }

  const ranked = rankCouponsForAlert(candidates);
  const top = ranked.slice(0, Math.max(1, Number(cfg.maxPerDigest) || 5));

  const lines = [
    `🎟️ <b>Fresh Verified Coupons &amp; Offers</b> (${candidates.length} new${totalActive ? ` • ${totalActive} active` : ''})`,
    ''
  ];

  for (const c of top) {
    const store = escapeHtml(c.store || 'Store');
    const title = escapeHtml((c.title || '').slice(0, 90));
    const discount = escapeHtml(c.discountText || 'Special Offer');
    const link = c.affiliateUrl || c.url || 'https://lowerdeal.com/coupons';
    const codePart = c.couponCode
      ? `Code: <code>${escapeHtml(c.couponCode)}</code>`
      : 'Clip Coupon on Page';

    lines.push(`🏷️ <b>${store}</b> — <b>${discount}</b>`);
    lines.push(`${title}`);
    lines.push(`🔑 ${codePart} • <a href="${escapeHtml(link)}">Grab Deal</a>`);
    lines.push('');
  }

  lines.push(`🌐 Browse all coupons: https://lowerdeal.com/coupons`);

  const response = await sendTelegramHtmlMessage(cfg.channelId, lines.join('\n'));
  if (response && response.ok) {
    // Mark all candidate coupons from this batch as notified so subsequent runs only alert on genuinely new ones
    await couponDB.markCouponsNotified(candidates.map((c) => c.id));
    logger.info(`Dispatched coupon Telegram digest (${top.length} featured / ${candidates.length} marked notified) to ${cfg.channelId}.`);
    return { sent: true, featured: top.length, markedNotified: candidates.length, channelId: cfg.channelId };
  }

  logger.warn('Coupon Telegram digest failed:', response);
  return { sent: false, reason: 'telegram_api_error', details: response };
}

module.exports = {
  notifyNewCoupons,
  getNotificationConfig
};
