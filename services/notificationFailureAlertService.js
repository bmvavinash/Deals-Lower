'use strict';

/**
 * Notification Failure Alert Service
 * Dispatches concise failure alerts to @notifyavi Telegram channel whenever any
 * notification channel (Web Push, In-App, Telegram General, WhatsApp Channel 9222)
 * or scheduled notifier runner encounters a genuine delivery error.
 *
 * Strictly rate-limited globally (via Firebase RTDB `alerts_cooldown`) to ~1 alert
 * per hour per channel/context so transient errors never flood @notifyavi.
 */

const constants = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');
const {
  tryAcquireAlertCooldown,
  getISTScheduleContext,
  DEFAULT_ALERT_COOLDOWN_MS
} = require('./executionPriorityService');

const logger = getModuleLogger('notification-failure-alert');

function escapeMarkdown(str) {
  return String(str || '').replace(/([_*`\[])/g, '\\$1');
}

function detectEnvironmentLabel() {
  if (process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true') return 'GitHub Actions';
  if (process.env.RENDER === 'true') return 'Render Cloud';
  if (process.env.DAEMON_TYPE === 'oracle') return 'Oracle VM';
  return 'Local';
}

/**
 * Sends a notification failure alert to @notifyavi Telegram channel.
 * Enforces an hourly cooldown per channel/context across all instances unless bypassCooldown=true.
 */
async function notifyNotificationFailure({
  channel = 'unknown',
  context = 'Deal Notification',
  error = 'Unknown error',
  details = '',
  bypassCooldown = false,
  cooldownMs = DEFAULT_ALERT_COOLDOWN_MS
} = {}) {
  const schedule = getISTScheduleContext();
  const channelLower = String(channel || '').toLowerCase();

  // During nighttime IST, suppress alerts specifically caused by Local Daemon/Chrome 9222 being intentionally off
  if (!schedule.isDaytimeIST && (channelLower.includes('9222') || channelLower.includes('local'))) {
    logger.debug(`Suppressing nighttime local-channel alert (${channel}) during night IST.`);
    return { success: true, skipped: true, reason: 'nighttime_local_suppressed' };
  }

  const cooldownKey = `notif_fail_${channelLower.replace(/[^a-z0-9]+/g, '_')}`;
  if (!bypassCooldown) {
    const lock = await tryAcquireAlertCooldown(cooldownKey, cooldownMs, { channel, context });
    if (!lock.allowed) {
      logger.debug(`Suppressed duplicate notification failure alert for "${channel}" (hourly cooldown active).`);
      return { success: true, skipped: true, reason: lock.reason };
    }
  }

  const botToken =
    process.env.TELEGRAM_ALERT_BOT_TOKEN ||
    process.env.BOT_TOKEN ||
    process.env.TELEGRAM_BOT_KEY ||
    constants.TelegramBotKey;

  const chatId = process.env.NOTIFICATION_FAILURE_TELEGRAM_CHAT_ID ||
    process.env.TELEGRAM_ALERT_CHAT_ID ||
    '@notifyavi';

  if (!botToken) {
    logger.warn('Cannot send notification failure alert to @notifyavi: bot token missing.');
    return { success: false, reason: 'missing_bot_token' };
  }

  const timeIST = schedule.timeStringIST || new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const envLabel = detectEnvironmentLabel();

  const lines = [
    `🚨 *NOTIFICATION FAILURE ALERT*`,
    `• *Channel:* ${escapeMarkdown(channel)}`,
    `• *Context:* ${escapeMarkdown(context)}`,
    `• *Environment:* ${escapeMarkdown(envLabel)}`,
    `• *Error:* ${escapeMarkdown(String(error).slice(0, 300))}`,
    ...(details ? [`• *Details:* ${escapeMarkdown(String(details).slice(0, 300))}`] : []),
    `🕒 _${timeIST} IST (Max 1 alert/hour per channel)_`
  ];

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'Markdown'
      }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json();
    if (data.ok) {
      logger.info(`📨 Sent notification failure alert to ${chatId} (${channel})`);
      return { success: true, chatId, messageId: data.result?.message_id };
    }
    logger.warn(`Failed to send failure alert to ${chatId}: ${data.description}`);
    return { success: false, chatId, error: data.description };
  } catch (err) {
    logger.error(`Error dispatching failure alert to ${chatId}:`, { error: err.message });
    return { success: false, chatId, error: err.message };
  }
}

module.exports = {
  notifyNotificationFailure
};
