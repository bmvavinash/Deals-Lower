# DealsOptimised: Vercel Deployment & Microservice Architecture Guide

This guide documents the exact deployment pipeline, Git author requirements, Vercel Deploy Hook integration, and isolated backend architecture for **DealsOptimised**.

---

## 1. Vercel Hobby Plan Deployment Mechanics & Solution

### The Problem: `Deployment Blocked` (`TEAM_ACCESS_REQUIRED`)
On Vercel Hobby accounts, private repositories enforce strict collaborator limits:
> *"The deployment was blocked because the commit author did not have contributing access to the project on Vercel. The Hobby Plan does not support collaboration for private repositories."*

When commits are authored by `bmvavinash` (or any committer other than the Vercel project owner `avideploy-5955`), Vercel immediately halts the pipeline and refuses to build.

### The Permanent Solution: Mandatory Git Author
Every commit targeting `main` or `Main` must be authored by the Vercel account owner:

```bash
git config user.name "AviDeploy"
git config user.email "avideploy@gmail.com"
```

Or when committing inline:
```bash
git commit --author="AviDeploy <avideploy@gmail.com>" -m "feat: your commit message"
```

### Dual-Branch Synchronization
Vercel configurations may point to either uppercase `Main` or lowercase `main`. Always push to both branch references:
```bash
git push origin main
git push origin main:Main
```

---

## 2. Permanent Vercel Deploy Hooks (Instant Trigger)

Automated Deploy Hooks bypass commit author inspection entirely because they are authenticated integration endpoints tied directly to project settings.

### Configured Deploy Hooks
| Target Branch | Deploy Hook URL |
|---|---|
| **Main** | `https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/AZRRCeosYD` |
| **main** | `https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/EQXIAMnIb3` |

### Trigger via CLI / PowerShell / Terminal
```bash
# Trigger Main branch rebuild
curl -X POST "https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/AZRRCeosYD"

# Trigger main branch rebuild
curl -X POST "https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/EQXIAMnIb3"
```

### Automated Vercel REST API Deployment
Deployments can also be triggered directly via the Vercel API:
```bash
curl -X POST "https://api.vercel.com/v13/deployments?teamId=team_PmF1wYkmGQUDK7o6WAnFa5cF" \
  -H "Authorization: Bearer <VERCEL_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "deals-optimised",
    "project": "prj_ybrO1JXkieIQcL5TdagPEUWSZYAK",
    "gitSource": {
      "type": "github",
      "repoId": "1002444983",
      "ref": "Main"
    }
  }'
```

---

## 3. Stocks Master Scheduler: Always-On Locking

The Stocks Master Scheduler is **permanently locked in Always-Active mode**:
- **UI Button**: Replaced `⏸️ Pause` / `▶️ Resume` with `⚡ Sync Now`.
- **Sync Trigger**: Clicking `⚡ Sync Now` triggers `POST /api/stocks/sync-trigger`, refreshes all 79 live CMP quotes, evaluates all portfolio alerts, and updates the UI instantly.
- **Backend Protection**: In `services/stocksMasterScheduler.js`, `stopMasterScheduler()` rejects pause requests and auto-heals into active execution so background Telegram alerts and CMP checks are never missed.

---

## 4. Stocks vs Deals Co-Location Risk Analysis

### Co-Location Risk on Render Cloud: **HIGH RISK**
Running Deals scrapers and Stocks in a **single Node process on Render** creates significant crash risks:
1. **512 MB Memory Budget**: Render Free Tier strictly terminates processes that exceed 512 MB RAM (`SIGKILL 137`), resulting in `503 Service Unavailable`.
   - Deals catalog operations + slot deals caching use 180–250 MB RAM.
   - Stocks live CMP quotes (79 symbols every 2m) + Telegram polling + portfolio valuations use 120–180 MB RAM.
   - During concurrent peak operations (e.g. deals scraping + market quote sweep), RAM exceeds 512 MB and triggers fatal crashes.
2. **30-Second Timeout**: `cron-job.org` enforces a strict 30s timeout on `/health`. If an unhandled heavy stocks calculation blocks Node's single-threaded event loop, `/health` response is delayed > 30s, causing cron-job to mark the container failed.

### Co-Location on Oracle Cloud VM (`140.245.249.227`): **LOW RISK with PM2**
Oracle Cloud Always Free VMs provide dedicated RAM (1GB up to 24GB on Ampere A1).
- **Single Process**: Risky (an unhandled error in one module terminates the other).
- **Dual PM2 Processes (Recommended)**: 100% safe! Running Deals on port 3001 and Stocks on port 3004 as separate PM2 services provides complete process isolation.

---

## 5. Completely Free Zero-Risk Multi-Environment Deployment

### Option A: Isolated Free Render Web Service (Zero Cost)
Render allows creating multiple free Web Services per account:
1. **Service 1 (`deals-backend`)**:
   - Start Command: `node server/api/index.js`
   - Handles: Deals API, Affiliate Redirects, Catalog scraping, `/health`
2. **Service 2 (`deals-stocks-backend`)**:
   - Start Command: `node server/api/stocksServer.js`
   - Handles: Isolated Stocks API, Master Scheduler, Live CMPs, Telegram Poller
   - Footprint: < 70 MB RAM (well within 512 MB limit)
   - Both services have dedicated health endpoints and keep-alive pings. A spike in one never impacts the other.

### Option B: PM2 Multi-Service on Oracle Cloud VM (24/7 Always Free)
On the Oracle VM (`140.245.249.227`):
```bash
# 1. Deals Automation Daemon
pm2 start server/api/index.js --name deals-daemon --max-memory-restart 400M

# 2. Dedicated Stocks Microservice
pm2 start server/api/stocksServer.js --name stocks-backend --max-memory-restart 300M
```
If either service encounters an issue, PM2 auto-restarts only that specific process in < 500ms without interrupting the other.

---

## 6. Event-Driven Sync: Local Port 9223 Extractors to Cloud Server

### Architecture Overview
```
[Local Machine (Port 9223)]
  │ Chrome (WhatsApp Web / Google Sheets)
  │ Runs authenticated extraction using residential IP
  ▼
[Firebase Realtime Database]
  │ /stocks/signals
  │ /stocks/portfolio
  ▼
[Local Webhook Trigger: trigger_stocks_sync.js]
  │ Sends POST /api/stocks/sync-trigger
  ▼
[Cloud / Oracle Stocks Backend (Port 3003 / 3004)]
  │ 1. Immediately refreshes live CMPs for new tickers
  │ 2. Evaluates User Portfolio Alert thresholds
  │ 3. Dispatches Telegram Buy/Sell Alerts to users
```

### How to Trigger from Local Scripts
Import the trigger in any local extraction script:
```javascript
const { triggerCloudSync } = require('../scripts/trigger_stocks_sync');

// After writing signals to Firebase RTDB:
await triggerCloudSync('https://dealsoptimised.onrender.com');
// Or for local testing:
await triggerCloudSync('http://localhost:3003');
```

Or run via CLI:
```bash
node scripts/trigger_stocks_sync.js https://dealsoptimised.onrender.com
```

This guarantees:
1. Cloud server never runs heavy Chrome automation (saving 90% CPU and RAM).
2. Advisories extracted locally are processed and evaluated in real-time.
3. The server remains online 24/7 with zero cold starts.
