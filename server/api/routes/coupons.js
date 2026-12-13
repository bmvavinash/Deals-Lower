'use strict';

const express = require('express');
const router = express.Router();
const { getModuleLogger } = require('../../../logger/logger');
const { couponDB } = require('../../../database/firebaseDB/couponDB');

const logger = getModuleLogger('coupons-api');

/**
 * GET /api/coupons
 * Query params: store, platform, category, type (code|clip|deal), search, activeOnly (true/false), limit, page
 */
router.get('/', async (req, res) => {
  try {
    const {
      store = '',
      platform = '',
      category = '',
      type = '',
      search = '',
      q = '',
      activeOnly = 'true',
      limit = '200',
      page = '1'
    } = req.query;

    const [result, meta] = await Promise.all([
      couponDB.getCoupons({
        activeOnly: activeOnly !== 'false',
        store,
        platform,
        category,
        type,
        search: search || q,
        limit,
        page
      }),
      couponDB.getMeta()
    ]);

    return res.json({
      success: true,
      count: result.coupons.length,
      total: result.total,
      page: result.page,
      limit: result.limit,
      meta,
      coupons: result.coupons
    });
  } catch (error) {
    logger.error('Error in GET /api/coupons:', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/coupons/meta
 * Returns coupon extraction metadata and counts
 */
router.get('/meta', async (req, res) => {
  try {
    const meta = await couponDB.getMeta();
    return res.json({ success: true, meta });
  } catch (error) {
    logger.error('Error in GET /api/coupons/meta:', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/coupons/extract
 * Triggers coupon extraction. Lazy-loads extractor so server boot stays lightweight (<512MB RAM).
 * On Render cloud (process.env.RENDER), extracts Cuelinks + Catalog immediately and optionally queues browser extraction to local/oracle daemon.
 */
router.post('/extract', async (req, res) => {
  try {
    const {
      sources = 'all',
      skipBrowser = false,
      notifyTelegram = true,
      sync = true
    } = req.body || {};

    const isCloudRender = process.env.RENDER === 'true';
    const { extractAndSyncCoupons } = require('../../../services/couponExtractorService');

    // If on Render and browser sources are requested, also enqueue a commandsQueue job for local/oracle daemon
    let queuedCommandId = null;
    if (isCloudRender && !skipBrowser) {
      try {
        const db = couponDB.getDb();
        if (db) {
          const cmdRef = db.ref('commandsQueue').push();
          queuedCommandId = cmdRef.key;
          await cmdRef.set({
            id: queuedCommandId,
            name: 'Coupons Extraction (Full Browser + API)',
            command: 'node actions/coupons-runner.js --direct',
            target: 'all',
            priority: 1,
            status: 'pending',
            createdAt: new Date().toISOString(),
            origin: 'api/coupons/extract'
          });
        }
      } catch (qErr) {
        logger.warn('Failed to enqueue browser coupons job from Render:', { error: qErr.message });
      }
    }

    if (!sync) {
      extractAndSyncCoupons({
        sources,
        skipBrowser: Boolean(skipBrowser) || isCloudRender,
        notifyTelegram: Boolean(notifyTelegram)
      }).catch((err) => {
        logger.error('Background coupon extraction failed:', { error: err.message });
      });

      return res.json({
        success: true,
        started: true,
        queuedCommandId,
        message: 'Coupon extraction started in background.'
      });
    }

    const result = await extractAndSyncCoupons({
      sources,
      skipBrowser: Boolean(skipBrowser) || isCloudRender,
      notifyTelegram: Boolean(notifyTelegram)
    });

    return res.json({
      ...result,
      queuedCommandId
    });
  } catch (error) {
    logger.error('Error in POST /api/coupons/extract:', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/coupons/:id
 * Toggle active state or update coupon fields
 */
router.patch('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const allowedFields = ['isActive', 'title', 'description', 'couponCode', 'discountText', 'category', 'endDate', 'affiliateUrl'];
    const patch = {};
    for (const field of allowedFields) {
      if (req.body && req.body[field] !== undefined) {
        patch[field] = req.body[field];
      }
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, error: 'No valid update fields provided' });
    }

    const result = await couponDB.updateCoupon(id, patch);
    return res.json(result);
  } catch (error) {
    logger.error('Error in PATCH /api/coupons/:id:', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/coupons/:id
 * Remove a coupon record
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await couponDB.deleteCoupon(id);
    return res.json(result);
  } catch (error) {
    logger.error('Error in DELETE /api/coupons/:id:', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
