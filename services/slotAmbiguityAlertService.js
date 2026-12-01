'use strict';

/**
 * Slot Deals Ambiguity Alert Service
 * Dispatches alerts to Telegram channel @notifyavi when:
 * 1. A slot deal sale (3pm, 5pm, 8pm, 9pm, etc.) has 0 deals tagged or query timed out.
 * 2. A user or client requested a slot and emergency live fallback had to be engaged.
 * 3. A scheduled deal sale runner found 0 deals and skipped broadcast.
 *
 * Implements in-memory debouncing (15 minutes per slot/issue) to prevent spam.
 */

const { notifyNotificationFailure } = require('./notificationFailureAlertService');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('slot-ambiguity-alert');

const alertDebounceMap = new Map();
const DEBOUNCE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Dispatches an ambiguity alert to @notifyavi
 * @param {Object} options
 * @param {string} options.slot - Slot name (e.g. '8pm', '3pm', '5pm')
 * @param {string} [options.date] - Date string (YYYY-MM-DD)
 * @param {string} options.ambiguityType - Short issue code (e.g. 'ZERO_DEALS_FOR_SLOT', 'SLOT_QUERY_TIMEOUT', 'FALLBACK_SERVED')
 * @param {string} options.details - Human readable description
 * @param {number} [options.dealCount=0] - Number of deals found
 * @param {boolean} [options.resolvedWithFallback=false] - Whether live fallback deals were provided
 */
async function notifySlotAmbiguityAlert({
  slot = 'unknown',
  date = new Date().toISOString().slice(0, 10),
  ambiguityType = 'DEAL_AMBIGUITY',
  details = '',
  dealCount = 0,
  resolvedWithFallback = false
} = {}) {
  const normSlot = String(slot).toLowerCase().trim();
  const alertKey = `${date}_${normSlot}_${ambiguityType}`;
  const now = Date.now();
  const lastSent = alertDebounceMap.get(alertKey) || 0;

  if (now - lastSent < DEBOUNCE_WINDOW_MS) {
    logger.debug(`[DEBOUNCE] Skipping duplicate slot ambiguity alert for key: ${alertKey}`);
    return { success: true, debounced: true };
  }

  alertDebounceMap.set(alertKey, now);

  const errorSummary = `[AMBIGUITY] ${normSlot.toUpperCase()} Deals: ${ambiguityType}`;
  const context = `Slot Sale: ${normSlot.toUpperCase()} (${date} IST)`;
  const detailedText = `${details} | Deals count: ${dealCount} | Fallback served: ${resolvedWithFallback ? 'YES' : 'NO'}`;

  logger.warn(`🚨 Dispatching Slot Deals Ambiguity Alert to @notifyavi for slot=${normSlot}, issue=${ambiguityType}`);

  try {
    const result = await notifyNotificationFailure({
      channel: `Slot Deals (${normSlot.toUpperCase()})`,
      context,
      error: errorSummary,
      details: detailedText
    });
    return result;
  } catch (err) {
    logger.error('Failed to dispatch slot ambiguity alert to @notifyavi:', { error: err.message });
    return { success: false, error: err.message };
  }
}

module.exports = {
  notifySlotAmbiguityAlert
};
