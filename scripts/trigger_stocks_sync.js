/**
 * Local-to-Server Real-Time Trigger Utility
 * Used by local scrapers (Chrome 9223 WhatsApp/Sheets extractors) to notify
 * the cloud server / Oracle VM backend whenever new advisory signals or holdings
 * are pushed to Firebase RTDB.
 *
 * Usage:
 *   node scripts/trigger_stocks_sync.js [optional_target_url]
 * Example:
 *   node scripts/trigger_stocks_sync.js http://localhost:3003
 *   node scripts/trigger_stocks_sync.js https://dealsoptimised.onrender.com
 *   node scripts/trigger_stocks_sync.js http://140.245.249.227:3004
 *
 * Or import in JS:
 *   const { triggerCloudSync } = require('./trigger_stocks_sync');
 *   await triggerCloudSync();
 */

const http = require('http');
const https = require('https');

async function triggerCloudSync(targetBaseUrl) {
  const baseUrl = targetBaseUrl 
    || process.env.STOCKS_API_URL 
    || process.env.API_BASE_URL 
    || 'http://localhost:3003';

  const fullUrl = `${baseUrl.replace(/\/+$/, '')}/api/stocks/sync-trigger`;
  console.log(`📡 Dispatching instant sync trigger to: ${fullUrl}`);

  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(fullUrl);
      const isHttps = parsed.protocol === 'https:';
      const lib = isHttps ? https : http;

      const postData = JSON.stringify({
        source: 'local_extractor_9223',
        timestamp: new Date().toISOString()
      });

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
          'User-Agent': 'DealsOptimised-LocalSyncTrigger/1.0'
        },
        timeout: 10000
      };

      const req = lib.request(options, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsedRes = JSON.parse(body);
              console.log('✅ Cloud sync response received:', parsedRes);
              resolve(parsedRes);
            } catch (_) {
              console.log(`✅ Cloud sync completed with HTTP ${res.statusCode}:`, body);
              resolve({ success: true, body });
            }
          } else {
            console.warn(`⚠️ Cloud sync responded with status HTTP ${res.statusCode}:`, body);
            resolve({ success: false, status: res.statusCode, body });
          }
        });
      });

      req.on('error', (err) => {
        console.warn('⚠️ Could not notify cloud server (server may be asleep or offline):', err.message);
        resolve({ success: false, error: err.message });
      });

      req.on('timeout', () => {
        req.destroy();
        console.warn('⚠️ Cloud sync request timed out (10s)');
        resolve({ success: false, error: 'timeout' });
      });

      req.write(postData);
      req.end();
    } catch (err) {
      console.error('❌ Failed to construct sync trigger request:', err.message);
      resolve({ success: false, error: err.message });
    }
  });
}

// CLI Execution Support
if (require.main === module) {
  const target = process.argv[2];
  triggerCloudSync(target).then((res) => {
    process.exit(res.success ? 0 : 1);
  });
}

module.exports = { triggerCloudSync };
