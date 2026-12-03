const { getModuleLogger } = require('../logger/logger');
const {
  saveNotification,
  getNotifications,
  syncAlertCooldownsFromFirebase,
  isAlertOnCooldown,
  recordAlertSent,
  updateSignal
} = require('../database/stocksMultiDB');
const { sendSingleAlert, dispatchGroupedTradeAlerts } = require('./genericTelegramDispatcher');

const logger = getModuleLogger('stockAlertNotificationService');

// 12-hour persistent cooldown per stock condition to eliminate spam
const COOLDOWN_MS = 12 * 60 * 60 * 1000;
// 1.5% boundary hysteresis prevents rapid NEUTRAL <-> BUY_ZONE / SELL_ZONE flip-flopping on flat ticks
const ZONE_HYSTERESIS = 0.015;

/**
 * Determine canonical zone for a signal with hysteresis around boundaries.
 * Returns: { zone: 'BUY_ZONE' | 'SELL_ZONE' | 'NEUTRAL' | 'EXPIRED', notificationType, level }
 */
function computeSignalZone(signal, cmp) {
  const action = (signal.action || '').toUpperCase();
  const currentStatus = signal.status;
  const lastZone = signal.lastNotifiedZone || null;
  const isExpired = signal.isExpired === true || currentStatus === 'EXPIRED';

  if (isExpired) {
    return { zone: 'EXPIRED', notificationType: 'ADVISORY_EXPIRED', level: Number(signal.entryPrice || 0) };
  }

  // 1. Sell / Exit / Target / Stop-Loss Zones
  if (currentStatus === 'TGT1_HIT' || currentStatus === 'TGT2_HIT') {
    const tgtLevel = currentStatus === 'TGT2_HIT' ? Number(signal.target2 || signal.target1 || 0) : Number(signal.target1 || 0);
    return { zone: 'SELL_ZONE', notificationType: currentStatus, level: tgtLevel };
  }

  if (currentStatus === 'SL_HIT') {
    return { zone: 'SELL_ZONE', notificationType: 'SL_HIT', level: Number(signal.stopLoss || 0) };
  }

  if (currentStatus === 'TRIGGERED' || action.includes('SELL') || action.includes('EXIT')) {
    const exitLevel = Number(signal.entryPrice || signal.entryMin || signal.target1 || 0);
    const exitThreshold = lastZone === 'SELL_ZONE' ? exitLevel * (1 - ZONE_HYSTERESIS) : exitLevel;
    if (exitLevel > 0 && cmp >= exitThreshold) {
      return { zone: 'SELL_ZONE', notificationType: 'EXIT_TRIGGERED', level: exitLevel };
    }
    if (action.includes('COMPLETE_EXIT') || action.includes('REMOVED') || action === 'EXIT') {
      return { zone: 'SELL_ZONE', notificationType: 'EXIT_TRIGGERED', level: exitLevel || cmp };
    }
    return { zone: 'NEUTRAL', notificationType: null, level: exitLevel };
  }

  // 2. Buy Zone (only high/medium conviction >= 3★ or WhatsApp Source of Truth)
  if (currentStatus === 'IN_BUY_RANGE' || action === 'BUY' || action === 'REINITIATE') {
    const rating = Number(signal.rating || 0);
    const isQualified = rating >= 3 || signal.isSourceOfTruth;
    const buyCeiling = Number(signal.entryMax || signal.entryPrice || 0);
    if (isQualified && buyCeiling > 0) {
      const upperBound = lastZone === 'BUY_ZONE' ? buyCeiling * (1 + ZONE_HYSTERESIS) : buyCeiling;
      if (cmp <= upperBound || currentStatus === 'IN_BUY_RANGE') {
        return { zone: 'BUY_ZONE', notificationType: 'BUY_ZONE_ENTERED', level: buyCeiling };
      }
    }
  }

  return { zone: 'NEUTRAL', notificationType: null, level: Number(signal.entryMax || signal.entryPrice || signal.target1 || 0) };
}

/**
 * Check a signal against CMP and trigger ONLY on genuine zone transition (NON_BUY -> BUY_ZONE or NON_SELL -> SELL_ZONE).
 * Never repeats while price remains inside the same Buy or Sell zone.
 */
async function checkAndTriggerSignalNotification(signal, options = { sendImmediately: false }) {
  if (!signal || !signal.currentCMP || !signal.symbol) {
    return null;
  }

  const symbol = signal.symbol.toUpperCase();
  const cmp = Number(signal.currentCMP);
  const currentStatus = signal.status;
  const prevStatus = signal.previousStatus || null;
  const lastNotifiedZone = signal.lastNotifiedZone || null;
  const sourceLabel = signal.source || (signal.isSourceOfTruth ? 'WhatsApp Research' : 'Advisory');

  const { zone: currentZone, notificationType, level } = computeSignalZone(signal, cmp);

  // If price exited BUY_ZONE/SELL_ZONE back to NEUTRAL cleanly (past hysteresis), reset lastNotifiedZone silently
  if (currentZone === 'NEUTRAL') {
    if (lastNotifiedZone && lastNotifiedZone !== 'NEUTRAL') {
      signal.lastNotifiedZone = 'NEUTRAL';
      updateSignal(signal.id, { lastNotifiedZone: 'NEUTRAL' }).catch(() => {});
    }
    return null;
  }

  // Handle EXPIRED only when WhatsApp conflict invalidated a multi-source buy
  if (currentZone === 'EXPIRED') {
    if (lastNotifiedZone === 'EXPIRED' || !signal.hasMultipleSources) {
      return null;
    }
  }

  // =========================================================================
  // STRICT STATE-TRANSITION GUARD:
  // If signal is already in the exact same notified zone (BUY_ZONE / SELL_ZONE),
  // stay silent even on subsequent CMP updates.
  // =========================================================================
  if (lastNotifiedZone === currentZone) {
    return null;
  }

  if (!notificationType) {
    return null;
  }

  let alertTitle = '';
  let alertMessage = '';
  if (currentZone === 'BUY_ZONE') {
    alertTitle = `${symbol} BUY @ ₹${level} | CMP ₹${cmp}`;
    alertMessage = `*${symbol}* | Buy Upto: ₹${level} | CMP: ₹${cmp} | Src: ${sourceLabel}`;
  } else if (currentZone === 'SELL_ZONE') {
    alertTitle = `${symbol} SELL/EXIT @ ₹${level || cmp} | CMP ₹${cmp}`;
    alertMessage = `*${symbol}* | ${notificationType}: ₹${level || cmp} | CMP: ₹${cmp} | Src: ${sourceLabel}`;
  } else {
    alertTitle = `${symbol} ADVISORY EXPIRED`;
    alertMessage = `*${symbol}* | Expired (CMP ₹${cmp}) | Src: ${sourceLabel}`;
  }

  // Persistent Cooldown Check (Firebase + local disk): prevents duplicate trigger across restarts/cloud
  const cooldownKey = `${symbol}_${currentZone}_${notificationType}`;
  if (isAlertOnCooldown(cooldownKey, COOLDOWN_MS)) {
    logger.debug(`Notification for ${cooldownKey} suppressed by 12h persistent cooldown.`);
    return null;
  }

  // Lock cooldown immediately to prevent concurrent triggers
  recordAlertSent(cooldownKey);

  // Persist zone state so subsequent CMP ticks stay silent while in the same zone
  signal.lastNotifiedZone = currentZone;
  signal.lastNotifiedStatus = currentStatus;
  signal.lastNotifiedAt = new Date().toISOString();
  if (prevStatus) signal.previousStatus = prevStatus;

  updateSignal(signal.id, {
    lastNotifiedZone: currentZone,
    lastNotifiedStatus: currentStatus,
    lastNotifiedAt: signal.lastNotifiedAt,
    previousStatus: prevStatus
  }).catch(() => {});

  const notificationRecord = {
    id: `NOTIF_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
    signalId: signal.id,
    symbol,
    companyName: signal.companyName || symbol,
    type: notificationType,
    zone: currentZone,
    title: alertTitle,
    message: alertMessage,
    currentCMP: cmp,
    action: signal.action,
    level: level || signal.entryPrice || signal.entryMax || signal.target1 || null,
    rating: signal.rating || null,
    isSourceOfTruth: Boolean(signal.isSourceOfTruth),
    source: sourceLabel,
    previousStatus: prevStatus,
    newStatus: currentStatus,
    timestamp: new Date().toISOString(),
    channelSent: false
  };

  logger.info(`🚨 [ZONE TRANSITION] ${symbol}: ${lastNotifiedZone || 'NONE'} ➔ ${currentZone} (${notificationType}, CMP: ₹${cmp}, Src: ${sourceLabel})`);

  if (options.sendImmediately) {
    try {
      const res = await sendSingleAlert(notificationRecord, 'stocks');
      notificationRecord.channelSent = Boolean(res.success);
    } catch (tgErr) {
      logger.warn(`Could not dispatch single Telegram alert: ${tgErr.message}`);
    }
  }

  await saveNotification(notificationRecord);
  return notificationRecord;
}

/**
 * Scan all signals against latest CMP, evaluate zone transitions, and dispatch max 1-2 concise digests
 */
async function evaluateAndDispatchBatch(signals, domain = 'stocks') {
  if (!Array.isArray(signals) || signals.length === 0) return { triggeredCount: 0, dispatchedBatches: 0 };

  await syncAlertCooldownsFromFirebase().catch(() => {});

  const triggeredMap = new Map();

  for (const sig of signals) {
    try {
      const notif = await checkAndTriggerSignalNotification(sig, { sendImmediately: false });
      if (notif) {
        const key = `${notif.symbol}_${notif.zone || notif.type}`;
        if (!triggeredMap.has(key)) {
          triggeredMap.set(key, notif);
        }
      }
    } catch (e) {
      logger.warn(`Error evaluating alert for ${sig.symbol}:`, { error: e.message });
    }
  }

  const triggered = Array.from(triggeredMap.values());
  if (triggered.length === 0) {
    return { triggeredCount: 0, dispatchedBatches: 0 };
  }

  logger.info(`Batch evaluation generated ${triggered.length} zone-transition alerts. Dispatching consolidated digests...`);

  const dispatchRes = await dispatchGroupedTradeAlerts(triggered, domain);

  return {
    triggeredCount: triggered.length,
    dispatchedBatches: dispatchRes.batchesSent || 0,
    details: dispatchRes
  };
}

async function evaluateAllSignalAlerts(signals) {
  return await evaluateAndDispatchBatch(signals, 'stocks');
}

async function getTriggeredNotifications(limit = 50) {
  return await getNotifications(limit);
}

module.exports = {
  computeSignalZone,
  checkAndTriggerSignalNotification,
  evaluateAndDispatchBatch,
  evaluateAllSignalAlerts,
  getTriggeredNotifications,
  COOLDOWN_MS
};
