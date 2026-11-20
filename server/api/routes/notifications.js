const express = require('express');
const router = express.Router();
const { getModuleLogger } = require('../../../logger/logger');
const { notificationTrackingDB } = require('../../../database/firebaseDB/notificationTrackingDB');

const logger = getModuleLogger('notifications-api');

/**
 * GET /api/notifications/platform-status
 * Get platform notification statuses
 * Query params: platform, dealType, success
 */
router.get('/platform-status', async (req, res, next) => {
  try {
    const { platform, dealType, success } = req.query;
    
    const filters = {};
    if (platform) filters.platform = platform;
    if (dealType) filters.dealType = dealType;
    if (success !== undefined) filters.success = success === 'true';
    
    const statuses = await notificationTrackingDB.getAllNotificationStatuses(filters);
    
    res.json({
      success: true,
      data: statuses,
      count: statuses.length
    });
  } catch (error) {
    logger.error('Error fetching platform statuses', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/deal/:productCode
 * Get notification history for a specific deal
 */
router.get('/deal/:productCode', async (req, res, next) => {
  try {
    const { productCode } = req.params;
    const status = await notificationTrackingDB.getNotificationStatus(productCode);
    
    if (!status) {
      return res.status(404).json({
        success: false,
        error: 'No notification status found for this product'
      });
    }

    res.json({
      success: true,
      data: status
    });
  } catch (error) {
    logger.error('Error fetching notification status', { 
      productCode: req.params.productCode, 
      error: error.message 
    });
    next(error);
  }
});

/**
 * GET /api/notifications/failed
 * Get all failed notifications
 */
router.get('/failed', async (req, res, next) => {
  try {
    const failed = await notificationTrackingDB.getFailedNotifications();
    
    res.json({
      success: true,
      data: failed,
      count: failed.length
    });
  } catch (error) {
    logger.error('Error fetching failed notifications', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/stats
 * Get notification statistics by platform
 */
router.get('/stats', async (req, res, next) => {
  try {
    const stats = await notificationTrackingDB.getPlatformStats();
    
    res.json({
      success: true,
      data: stats
    });
  } catch (error) {
    logger.error('Error fetching notification stats', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/config
 * Get notification configuration for frontend
 */
router.get('/config', (req, res, next) => {
  try {
    const constants = require('../../../config/constants');
    const notifs = constants.notifications || {};
    
    res.json({
      success: true,
      data: {
        enableWhatsapp: !!notifs.enableWhatsapp,
        enableTelegram: !!notifs.enableTelegram,
        enableFavoritesService: !!notifs.enableFavoritesService
      }
    });
  } catch (error) {
    logger.error('Error fetching notification config', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/webpush/subscribers
 * Get count and summary of users subscribed to Web Push notifications
 */
router.get('/webpush/subscribers', async (req, res, next) => {
  try {
    const { getWebPushSubscribers } = require('../../../services/webPushService');
    const data = await getWebPushSubscribers();
    res.json({
      success: true,
      totalUsers: data.totalUsers,
      subscribersCount: data.subscribersCount,
      subscribers: data.subscribers,
      allUsers: data.allUsers
    });
  } catch (error) {
    logger.error('Error fetching Web Push subscribers', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/webpush/broadcast
 * Broadcast a Web Push notification to all active subscribers (e.g. Sale Live event)
 */
router.post('/webpush/broadcast', async (req, res, next) => {
  try {
    const { broadcastWebPush } = require('../../../services/webPushService');
    const { title, body, link, icon, badge, extraData } = req.body;
    
    const result = await broadcastWebPush({
      title,
      body,
      link,
      icon,
      badge,
      extraData
    });

    res.json(result);
  } catch (error) {
    logger.error('Error broadcasting Web Push notification', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/sale-live/broadcast
 * Broadcast a live sale alert across Web Push, Telegram, and In-App notifications
 */
router.post('/sale-live/broadcast', async (req, res, next) => {
  try {
    const { triggerSaleLiveNotifications } = require('../../../services/saleLiveNotificationService');
    const { card, title, badge, platform, force } = req.body;
    
    let saleCard = card;
    if (!saleCard) {
      if (title) {
        saleCard = {
          id: 'manual_' + Date.now(),
          title,
          badge: badge || 'Live Now',
          platform: platform || 'Amazon'
        };
      } else {
        // Pick top active live card from database/amazon_promo_cards.json
        const fs = require('fs');
        const path = require('path');
        const jsonPath = path.join(__dirname, '../../../database/amazon_promo_cards.json');
        if (fs.existsSync(jsonPath)) {
          const cards = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          saleCard = cards.find(c => c.isActive !== false && (
            c.title?.toLowerCase().includes('live') ||
            c.badge?.toLowerCase().includes('live') ||
            c.dealType === 'live_sale'
          )) || cards[0];
        }
      }
    }

    if (!saleCard) {
      return res.status(400).json({ success: false, error: 'No promotional card found to broadcast.' });
    }

    const result = await triggerSaleLiveNotifications(saleCard, { force: force !== undefined ? !!force : true });
    res.json(result);
  } catch (error) {
    logger.error('Error broadcasting sale live notifications', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/deal-channels
 * Retrieve merged channel configuration for deal alerts
 * (webPush & inAppGlobal enabled now; telegramGeneralTopic & whatsappChannel configurable for later)
 */
router.get('/deal-channels', async (req, res, next) => {
  try {
    const { getDealNotificationChannelsConfig } = require('../../../services/dealNotificationDispatcher');
    const config = await getDealNotificationChannelsConfig();
    res.json({
      success: true,
      config
    });
  } catch (error) {
    logger.error('Error reading deal notification channels config', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/deal-channels
 * Configure deal notification channels (e.g., enable telegramGeneralTopic + threadId or whatsappChannel later)
 */
router.post('/deal-channels', async (req, res, next) => {
  try {
    const { saveDealNotificationChannelsConfig } = require('../../../services/dealNotificationDispatcher');
    const updates = req.body || {};
    const config = await saveDealNotificationChannelsConfig(updates);
    res.json({
      success: true,
      config
    });
  } catch (error) {
    logger.error('Error updating deal notification channels config', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/slot-deals/trigger
 * Trigger notifications for a specific deal/slot ('3pm', '5pm', custom name) or all today's active deals
 */
router.post('/slot-deals/trigger', async (req, res, next) => {
  try {
    const {
      checkAndNotifySlotDeals,
      checkAndNotifyAllTodayDeals
    } = require('../../../services/slotDealsNotificationService');
    const { slot, label, date, force, all, allowAutoCurate, channelOverrides } = req.body || {};

    const result = (all === true || slot === 'all')
      ? await checkAndNotifyAllTodayDeals({
          date,
          force: force === true,
          channelOverrides
        })
      : await checkAndNotifySlotDeals({
          slot: slot || 'auto',
          label,
          date,
          force: force === true,
          allowAutoCurate: allowAutoCurate !== false,
          channelOverrides
        });

    res.json(result);
  } catch (error) {
    logger.error('Error triggering slot deals notification', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/portal
 * Returns multi-device synchronized portal notifications from Firebase RTDB
 */
router.get('/portal', async (req, res, next) => {
  try {
    const { portalNotificationDB } = require('../../../database/firebaseDB/portalNotificationDB');
    const limit = parseInt(req.query.limit, 10) || 50;
    const result = await portalNotificationDB.getNotifications(limit);
    res.json(result);
  } catch (error) {
    logger.error('Error fetching portal notifications', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/portal/:id/read
 * Mark a portal notification as read
 */
router.post('/portal/:id/read', async (req, res, next) => {
  try {
    const { portalNotificationDB } = require('../../../database/firebaseDB/portalNotificationDB');
    const result = await portalNotificationDB.markAsRead(req.params.id);
    res.json(result);
  } catch (error) {
    logger.error('Error marking portal notification as read', { error: error.message });
    next(error);
  }
});

/**
 * DELETE /api/notifications/portal
 * Clear all portal notifications or only resolved ones
 */
router.delete('/portal', async (req, res, next) => {
  try {
    const { portalNotificationDB } = require('../../../database/firebaseDB/portalNotificationDB');
    const onlyResolved = req.query.onlyResolved === 'true';
    const result = await portalNotificationDB.clearNotifications(onlyResolved);
    res.json(result);
  } catch (error) {
    logger.error('Error clearing portal notifications', { error: error.message });
    next(error);
  }
});

/**
 * GET /api/notifications/daemon-status
 * Get real-time status of local daemon, upcoming sale slots & multi-device peers
 */
router.get('/daemon-status', async (req, res, next) => {
  try {
    const { daemonWatchdogService } = require('../../../services/daemonWatchdogService');
    const status = await daemonWatchdogService.getStatus();
    res.json({ success: true, data: status });
  } catch (error) {
    logger.error('Error fetching daemon status', { error: error.message });
    next(error);
  }
});

/**
 * POST /api/notifications/watchdog-check
 * Trigger an immediate watchdog evaluation check
 */
router.post('/watchdog-check', async (req, res, next) => {
  try {
    const { daemonWatchdogService } = require('../../../services/daemonWatchdogService');
    const result = await daemonWatchdogService.performCheck();
    res.json(result);
  } catch (error) {
    logger.error('Error performing watchdog check', { error: error.message });
    next(error);
  }
});

module.exports = router;

















