#!/usr/bin/env node
'use strict';

/**
 * CLI runner executed on Local Daemon (connected to Chrome Web WhatsApp on port 9222)
 * to deliver queued or manual WhatsApp Channel deal notifications.
 */

require('dotenv').config();
require('../actions/setup-firebase');
const admin = require('firebase-admin');
const { sendWhatsAppChannelAlert } = require('../services/whatsappChannelService');
const { notifyNotificationFailure } = require('../services/notificationFailureAlertService');

async function main() {
  const args = process.argv.slice(2);
  const jobIdArg = args.find(a => a.startsWith('--jobId='));
  const titleArg = args.find(a => a.startsWith('--title='));
  const textArg = args.find(a => a.startsWith('--text='));
  const domainArg = args.find(a => a.startsWith('--domain='));
  const topicArg = args.find(a => a.startsWith('--topic='));
  const force = args.includes('--force');

  const db = admin.apps.length > 0 ? admin.database() : null;

  if (jobIdArg && db) {
    const jobId = jobIdArg.split('=')[1];
    const snap = await db.ref(`whatsapp_channel_jobs/${jobId}`).once('value');
    const job = snap.val();
    if (!job || !job.payload) {
      const errMsg = `WhatsApp job "${jobId}" not found or missing payload`;
      await notifyNotificationFailure({ channel: 'WhatsApp Channel (Local 9222)', context: jobId, error: errMsg });
      console.error(errMsg);
      process.exit(1);
    }

    const targets = Array.isArray(job.targets) ? job.targets : [];
    const jobConfig = {
      enabled: true,
      executionTarget: 'local',
      debuggerPort: job.debuggerPort || 9222,
      delayMs: job.delayMs || 4000,
      deals: {
        enabled: true,
        channels: Object.fromEntries(
          targets.map(t => [t.key || 'general', { enabled: true, name: t.name, channelId: t.channelId, channelUrl: t.channelUrl }])
        )
      }
    };

    const res = await sendWhatsAppChannelAlert({
      ...job.payload,
      topicKey: targets[0]?.key || 'general',
      config: jobConfig
    });

    await db.ref(`whatsapp_channel_jobs/${jobId}`).update({
      status: res.success ? 'completed' : 'failed',
      completedAt: new Date().toISOString(),
      result: res
    });

    if (!res.success && !res.skipped) {
      await notifyNotificationFailure({
        channel: 'WhatsApp Channel (Local 9222)',
        context: job.payload.title || jobId,
        error: res.error || 'Delivery failed'
      });
    }

    console.log('WhatsApp Channel job result:', JSON.stringify(res, null, 2));
    process.exit(res.success ? 0 : 1);
  }

  const localConfig = require('../config/dealNotificationChannels.json').whatsappChannel || {};
  if (force) localConfig.enabled = true;

  const res = await sendWhatsAppChannelAlert({
    title: titleArg ? titleArg.replace('--title=', '') : 'LowerDeal Alert',
    text: textArg ? textArg.replace('--text=', '') : undefined,
    domain: domainArg ? domainArg.replace('--domain=', '') : 'deals',
    topicKey: topicArg ? topicArg.replace('--topic=', '') : 'general',
    config: localConfig
  });

  if (!res.success && !res.skipped) {
    await notifyNotificationFailure({
      channel: 'WhatsApp Channel (Local 9222)',
      context: titleArg || 'Manual CLI Trigger',
      error: res.error || 'Delivery failed'
    });
  }

  console.log('WhatsApp Channel manual result:', JSON.stringify(res, null, 2));
  process.exit(res.success || res.skipped ? 0 : 1);
}

main().catch(async err => {
  console.error('❌ sendWhatsappChannelAlert failed:', err);
  await notifyNotificationFailure({
    channel: 'WhatsApp Channel (Local 9222)',
    context: 'sendWhatsappChannelAlert CLI',
    error: err.message
  });
  process.exit(1);
});
