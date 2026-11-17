const admin = require('firebase-admin');
const path = require('path');
const os = require('os');
const fs = require('fs');
const config = require('../../config/constants');
const { getModuleLogger } = require('../../logger/logger');

const logger = getModuleLogger('portalNotificationDB');

// Ensure Firebase Admin is initialized
if (!admin.apps.length) {
  const candidatePaths = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    path.join(os.homedir(), 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json'),
    path.join('C:', 'Users', 'anila', 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json')
  ].filter(Boolean);

  let serviceAccount = null;
  for (const cp of candidatePaths) {
    if (fs.existsSync(cp)) {
      try {
        serviceAccount = require(cp);
        break;
      } catch (_) {}
    }
  }

  if (serviceAccount) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: config.DATABASE_CONFIG?.DATABASE_URL || 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
    });
  }
}

const db = admin.database();
const notificationsRef = db.ref('portal_notifications');

class PortalNotificationDB {
  /**
   * Adds or updates a portal notification in Firebase RTDB
   * @param {Object} notification
   */
  async addNotification(notification) {
    try {
      const id = notification.id || `notif_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const payload = {
        id,
        type: notification.type || 'info',
        title: notification.title || 'System Notification',
        message: notification.message || '',
        source: notification.source || 'Daemon Watchdog',
        page: notification.page || 'Dashboard',
        timestamp: notification.timestamp || Date.now(),
        read: notification.read === true,
        resolved: notification.resolved === true,
        target: notification.target || 'general',
        meta: notification.meta || null,
        updatedAt: new Date().toISOString()
      };

      await notificationsRef.child(id).set(payload);
      logger.info(`Saved portal notification ${id}: [${payload.type}] ${payload.title}`);
      return { success: true, notification: payload };
    } catch (err) {
      logger.error('Error saving portal notification:', { error: err.message });
      return { success: false, error: err.message };
    }
  }

  /**
   * Get all notifications, sorted by timestamp descending
   * @param {number} limit 
   */
  async getNotifications(limit = 50) {
    try {
      const snap = await notificationsRef.orderByChild('timestamp').limitToLast(limit).once('value');
      const data = snap.val() || {};
      const list = Object.values(data);
      list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      return { success: true, data: list, count: list.length };
    } catch (err) {
      logger.error('Error fetching portal notifications:', { error: err.message });
      return { success: false, error: err.message, data: [] };
    }
  }

  /**
   * Mark a notification as read
   * @param {string} id 
   */
  async markAsRead(id) {
    try {
      await notificationsRef.child(id).update({
        read: true,
        readAt: new Date().toISOString()
      });
      return { success: true };
    } catch (err) {
      logger.error(`Error marking notification ${id} as read:`, { error: err.message });
      return { success: false, error: err.message };
    }
  }

  /**
   * Resolve a notification (e.g. when daemon recovers)
   * @param {string} id 
   */
  async resolveNotification(id) {
    try {
      await notificationsRef.child(id).update({
        resolved: true,
        resolvedAt: new Date().toISOString()
      });
      return { success: true };
    } catch (err) {
      logger.error(`Error resolving notification ${id}:`, { error: err.message });
      return { success: false, error: err.message };
    }
  }

  /**
   * Clear all resolved or all notifications
   * @param {boolean} onlyResolved 
   */
  async clearNotifications(onlyResolved = false) {
    try {
      if (onlyResolved) {
        const snap = await notificationsRef.once('value');
        const data = snap.val() || {};
        const updates = {};
        for (const [id, notif] of Object.entries(data)) {
          if (notif.resolved) {
            updates[id] = null;
          }
        }
        if (Object.keys(updates).length > 0) {
          await notificationsRef.update(updates);
        }
      } else {
        await notificationsRef.remove();
      }
      return { success: true };
    } catch (err) {
      logger.error('Error clearing portal notifications:', { error: err.message });
      return { success: false, error: err.message };
    }
  }
}

const portalNotificationDB = new PortalNotificationDB();
module.exports = { portalNotificationDB };
