'use strict';

const assert = require('assert');
const {
  getISTScheduleContext,
  DEFAULT_ALERT_COOLDOWN_MS
} = require('../services/executionPriorityService');
const { DaemonWatchdogService } = require('../services/daemonWatchdogService');

function runTests() {
  console.log('Running Execution Priority & Watchdog Schedule Tests...');

  // 1. Test IST Daytime (10:30 AM IST = 05:00 UTC)
  const dayDate = new Date('2026-12-01T05:00:00.000Z');
  const dayCtx = getISTScheduleContext(dayDate);
  assert.strictEqual(dayCtx.hourIST, 10, '10:30 IST hour should be 10');
  assert.strictEqual(dayCtx.isDaytimeIST, true, '10:30 IST should be Daytime');
  assert.strictEqual(dayCtx.isNighttimeIST, false, '10:30 IST should not be Nighttime');
  assert.deepStrictEqual(dayCtx.expectedOrder, ['local', 'oracle', 'render']);

  // 2. Test IST Evening (9:59 PM IST = 16:29 UTC) -> still daytime before 22:00
  const eveDate = new Date('2026-12-01T16:29:00.000Z');
  const eveCtx = getISTScheduleContext(eveDate);
  assert.strictEqual(eveCtx.hourIST, 21, '21:59 IST hour should be 21');
  assert.strictEqual(eveCtx.isDaytimeIST, true, '21:59 IST should be Daytime');

  // 3. Test IST Nighttime (11:15 PM IST = 17:45 UTC)
  const nightDate = new Date('2026-12-01T17:45:00.000Z');
  const nightCtx = getISTScheduleContext(nightDate);
  assert.strictEqual(nightCtx.hourIST, 23, '23:15 IST hour should be 23');
  assert.strictEqual(nightCtx.isDaytimeIST, false, '23:15 IST should be Nighttime');
  assert.strictEqual(nightCtx.isNighttimeIST, true, '23:15 IST should be Nighttime');
  assert.deepStrictEqual(nightCtx.expectedOrder, ['oracle', 'render']);

  // 4. Test Early Morning (6:00 AM IST = 00:30 UTC) -> still nighttime before 08:00
  const earlyDate = new Date('2026-12-01T00:30:00.000Z');
  const earlyCtx = getISTScheduleContext(earlyDate);
  assert.strictEqual(earlyCtx.hourIST, 6, '06:00 IST hour should be 6');
  assert.strictEqual(earlyCtx.isDaytimeIST, false, '06:00 IST should be Nighttime');

  // 5. Test Hourly Cooldown Constant
  assert.strictEqual(DEFAULT_ALERT_COOLDOWN_MS, 60 * 60 * 1000, 'Default cooldown should be 1 hour (3600000ms)');

  // 6. Watchdog IST helper parity check
  const wd = new DaemonWatchdogService();
  const wdIst = wd.getISTDate();
  assert.strictEqual(typeof wdIst.isDaytimeIST, 'boolean');
  assert.strictEqual(typeof wdIst.hours, 'number');

  console.log('✅ All Execution Priority & Schedule tests passed!');
}

runTests();
process.exit(0);
