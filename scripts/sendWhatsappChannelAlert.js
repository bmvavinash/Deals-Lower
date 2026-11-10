#!/usr/bin/env node
'use strict';

/**
 * CLI runner to execute queued or manual WhatsApp Channel deal notifications.
 * Usage:
 *   node scripts/sendWhatsappChannelAlert.js --jobId=<firebaseJobId>
 *   node scripts/sendWhatsappChannelAlert.js --title="3PM Deals" --text="..."
 */

require('dotenv').config();
require('../actions/setup-firebase');
const admin = require('firebase-admin');
const { sendWhatsAppChannelAlert } = require('../services/whatsappChannelService');

async function main() {
  const args = process.argv.slice(2);
  const jobIdArg = args.find(a => a.startsWith('--jobId='));
  const titleArg = args.find(a => a.startsWith('--title='));
  const textArg = args.find(a => a.startsWith('--text='));
  const force = args.includes('--force');

  const db = admin.apps.length > 0 ? admin.database() : null;

  if (jobIdArg && db) {
    const jobId = jobIdArg.split('=')[1];
    const snap = await db.ref(`whatsapp_channel_jobs/${jobId}`).once('value');
    const job = snap.val();
    if (!job || !job.payload) {
      console.error(`Job ${jobId} not found or empty.`);
      process.exit(1);
    }

    const res = await sendWhatsAppChannelAlert({
      ...job.payload,
      config: { ...(job.config || {}), enabled: true }
    });

    await db.ref(`whatsapp_channel_jobs/${jobId}`).update({
      status: res.success ? 'completed' : 'failed',
      completedAt: new Date().toISOString(),
      result: res
    });

    console.log('WhatsApp Channel job result:', JSON.stringify(res, null, 2));
    process.exit(res.success ? 0 : 1);
  }

  const localConfig = require('../config/dealNotificationChannels.json').whatsappChannel || {};
  if (force) localConfig.enabled = true;

  const res = await sendWhatsAppChannelAlert({
    title: titleArg ? titleArg.replace('--title=', '') : 'LowerDeal Alert',
    text: textArg ? textArg.replace('--text=', '') : undefined,
    config: localConfig
  });

  console.log('WhatsApp Channel manual result:', JSON.stringify(res, null, 2));
  process.exit(res.success || res.skipped ? 0 : 1);
}

main().catch(err => {
  console.error('❌ sendWhatsappChannelAlert failed:', err);
  process.exit(1);
});
