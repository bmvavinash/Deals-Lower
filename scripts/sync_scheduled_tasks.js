require('../database/firebaseDB/productDealsDB');
const admin = require('firebase-admin');
const { initializeScheduledTasks } = require('../services/distributedSchedulerService');

async function syncAndClean() {
  const db = admin.database();
  console.log('🔄 Cleaning legacy tasks and syncing scheduledTasks in Firebase RTDB...');
  
  // Remove legacy keys
  await db.ref('scheduledTasks/active_deals_tracking').remove().catch(() => {});
  await db.ref('scheduledTasks/amazon_promo_cards_extraction').remove().catch(() => {});
  await db.ref('scheduledTasks/telegram_bot_processing').remove().catch(() => {});
  await db.ref('scheduledTasks/slot___deal_web_notifier').remove().catch(() => {});

  await initializeScheduledTasks(db);

  const snap = await db.ref('scheduledTasks').once('value');
  const tasks = snap.val() || {};
  console.log('\n=== CURRENT ACTIVE SCHEDULED TASKS ===');
  for (const [id, t] of Object.entries(tasks)) {
    console.log(`Task: ${id} | Name: ${t.name} | Interval: ${t.intervalMinutes}m | Status: ${t.status}`);
    console.log(`  PriorityChain:`, JSON.stringify(t.priorityChain));
  }

  process.exit(0);
}

syncAndClean().catch(err => {
  console.error(err);
  process.exit(1);
});
