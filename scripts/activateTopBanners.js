const admin = require('firebase-admin');
const path = require('path');
const os = require('os');
const fs = require('fs');
const config = require('../config/constants');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('activateTopBanners');

if (!admin.apps.length) {
  const candidatePaths = [
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    path.join(os.homedir(), 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json'),
    path.join('C:', 'Users', 'anila', 'keys', 'lowerdealhub-firebase-adminsdk-fbsvc-fa13fd2614.json')
  ].filter(Boolean);

  let serviceAccount = null;
  for (const cp of candidatePaths) {
    if (fs.existsSync(cp)) {
      serviceAccount = require(cp);
      break;
    }
  }

  if (serviceAccount) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: config.DATABASE_CONFIG?.DATABASE_URL || 'https://lowerdealhub-default-rtdb.asia-southeast1.firebasedatabase.app'
    });
  } else {
    throw new Error('Service account key file not found');
  }
}

const db = admin.database();

async function activateTopBanners(countPerPlatform = 20) {
  logger.info(`Starting activation of top ${countPerPlatform} banners per platform...`);
  const bannersRef = db.ref('banners');
  
  const snapshot = await bannersRef.once('value');
  const banners = snapshot.val() || {};
  
  const platforms = ['amazon', 'flipkart', 'myntra', 'ajio'];
  const platformBanners = {
    amazon: [],
    flipkart: [],
    myntra: [],
    ajio: []
  };

  for (const [id, b] of Object.entries(banners)) {
    if (!b || !b.url) continue;
    const plat = (b.platform || '').toLowerCase().trim();
    if (platformBanners[plat]) {
      // Ignore if marked as product image or invalid
      if (b.isProductImage === true || b.isValid === false) continue;
      platformBanners[plat].push({ id, ...b });
    }
  }

  const updates = {};
  let totalActivated = 0;

  for (const plat of platforms) {
    const list = platformBanners[plat];
    // Sort descending by creationTimestamp or updateTimestamp (newest first)
    list.sort((a, b) => {
      const timeA = new Date(a.creationTimestamp || a.updateTimestamp || 0).getTime();
      const timeB = new Date(b.creationTimestamp || b.updateTimestamp || 0).getTime();
      return timeB - timeA;
    });

    const toActivate = list.slice(0, countPerPlatform);
    for (const item of toActivate) {
      updates[`${item.id}/isActive`] = true;
      updates[`${item.id}/updateTimestamp`] = new Date().toISOString();
      totalActivated++;
    }
    logger.info(`Platform ${plat}: Selected ${toActivate.length} newest valid banners for activation out of ${list.length}`);
  }

  if (Object.keys(updates).length > 0) {
    await bannersRef.update(updates);
    logger.info(`Successfully activated ${totalActivated} banners across all platforms!`);
  } else {
    logger.warn('No banners matched criteria for activation.');
  }

  return { success: true, totalActivated, perPlatform: countPerPlatform };
}

if (require.main === module) {
  activateTopBanners(25)
    .then(res => {
      console.log('Result:', JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch(err => {
      console.error('Error:', err);
      process.exit(1);
    });
}

module.exports = { activateTopBanners };
