/**
 * scripts/backfillProductNumbersMeta.js
 * Enriches all records in Firebase RTDB /productNumbers with photo, title, price, mrp, discount, storeType, and inStock from /deals.
 */

'use strict';

const admin = require('firebase-admin');
const path = require('path');
const serviceAccount = require('C:/Users/anila/keys/lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
  });
}

const db = admin.database();

async function backfill() {
  console.log('Fetching /productNumbers...');
  const snap = await db.ref('productNumbers').once('value');
  const items = snap.val() || {};
  const entries = Object.entries(items);
  console.log(`Found ${entries.length} productNumbers entries.`);

  let updatedCount = 0;
  const BATCH_SIZE = 25;

  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const batch = entries.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async ([numKey, item]) => {
      if (!item || !item.productCode) return;
      const code = item.productCode;

      let deal = null;
      try {
        const dSnap = await db.ref(`deals/${code}`).once('value');
        if (dSnap.exists()) deal = dSnap.val();
      } catch (_) {}

      if (!deal) {
        try {
          const pSnap = await db.ref(`productdeals/${code}`).once('value');
          if (pSnap.exists()) deal = pSnap.val();
        } catch (_) {}
      }

      if (!deal) return;

      const photo = deal.photo || deal.image || (Array.isArray(deal.images) && deal.images[0]) || '';
      const title = deal.title || item.title || '';
      const price = deal.price || item.price || '';
      const mrp = deal.mrp || deal.originalPrice || '';
      const discount = deal.discount || '';
      const storeType = deal.storeType || item.storeType || 'Store';
      const inStock = deal.inStock !== false && !deal.isOutOfStock && deal.productStatus !== 'outOfStock';

      const updates = {};
      if (photo && item.photo !== photo) updates.photo = photo;
      if (title && (!item.title || item.title.length < 5)) updates.title = title;
      if (price && !item.price) updates.price = price;
      if (mrp && !item.mrp) updates.mrp = mrp;
      if (discount && !item.discount) updates.discount = discount;
      if (storeType && !item.storeType) updates.storeType = storeType;
      if (typeof inStock === 'boolean') updates.inStock = inStock;

      if (Object.keys(updates).length > 0) {
        await db.ref(`productNumbers/${numKey}`).update(updates);
        updatedCount++;
      }
    }));

    if ((i + BATCH_SIZE) % 100 === 0 || i + BATCH_SIZE >= entries.length) {
      console.log(`Processed ${Math.min(i + BATCH_SIZE, entries.length)}/${entries.length} entries (Updated: ${updatedCount})...`);
    }
  }

  console.log(`\n✅ Backfill complete! Total updated: ${updatedCount}`);
  process.exit(0);
}

backfill().catch(err => {
  console.error('Fatal backfill error:', err);
  process.exit(1);
});
