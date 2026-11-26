# Project Rules & Guidelines: DealsOptimised

## Core Architecture & Server Health Guidelines
Refer to [SERVER_HEALTH_OPTIMIZATION_GUIDELINES.md](./SERVER_HEALTH_OPTIMIZATION_GUIDELINES.md) for full architectural documentation.

### 1. CRITICAL MEMORY: `/health` Endpoint & Cron Job Inviolability
- `cron-job.org` enforces a strict **30-second maximum timeout**. `/health` and `/api/health` MUST respond within milliseconds (< 500ms) with HTTP 200 OK under all circumstances.
- `app.listen(PORT)` and `/health` route definitions in `server/api/index.js` must remain at the very top, before any database initialization, Firebase admin credentials loading, or background workers.
- Global `uncaughtException` and `unhandledRejection` listeners must be registered at the top of entry files to guarantee zero unhandled crashes.
- Autonomous keep-alive self-ping runs every 4 minutes (45s initial delay) to prevent Render free-tier container hibernation.
- Never place asynchronous blocking logic, network calls, or unhandled database connections in the boot critical path.
- All route mounts must use `safeMount` to prevent a single buggy route file from crashing the server.

### 2. Cloud Memory Constraints (512 MB Budget)
- Render Free Tier has a strict 512 MB RAM limit. Exceeding this causes `SIGKILL` (exit code 137) and produces `503 Service Unavailable` on Render.
- **NEVER** import Puppeteer or Selenium at top level of route or scheduler files.
- Full browser automation is disabled in cloud production (`process.env.RENDER`).
- Market hours check (`isIndianMarketOpen`) gates stock quote updates.
- All scheduled disk/database persists must be debounced.

### 3. Distributed Architecture (Render <-> Oracle Cloud & Local Daemon Redirection)
- **Render Cloud**: Acts as the central, lightweight API Gateway. Handles authentication verification, dashboard data delivery, static HTML parsing (Amazon & Myntra), and health pings.
- **Ajio & Flipkart**: Dynamic JS rendering and Akamai WAF require real Chrome automation. Render offloads these URLs to Firebase RTDB `commandsQueue`.
- **Prioritized Routing & Dynamic Failover**:
  - **Local Daemon (Priority 1)**: Preferred for residential IP when active.
  - **Oracle Cloud VM `140.245.249.227` (Priority 2 / Fallback)**: Always-on 24/7 runner with headless Chrome under PM2 (`oracle-daemon`). If Local Daemon is offline, or is running but fails to claim the task within timeout (7-8s), Render automatically fails over and reassigns the queue task to `oracle`.
  - **Client Real-time Polling**: When tasks are queued, frontend polls `/api/deals/queue-status/:commandId` for up to 45s, dynamically reporting live extraction progress, final product title, and price upon completion.

### 4. Amazon Scraping & Headless Browser Inviolability
- **Always use Headless Browser**: All scrapers, scripts, and background automation MUST always use headless Chrome (`--headless=new`) unless the user explicitly mentions using the 9222 debugger browser.
- **Never Scrape Amazon via 9222 / Logged-in Chrome**: Connecting to Chrome on port 9222 (which carries the user's logged-in profile) alters Amazon's DOM and BuyBox, hides guest prices, or falsely marks items as out-of-stock. Amazon scraping must ALWAYS use a fresh, unauthenticated headless Chrome instance.

### 5. Git & Vercel Deployment Author Rule
- **Mandatory Git Author**: Commits pushed to main / Main MUST strictly use:
  - user.name: AviDeploy
  - user.email: avideploy@gmail.com
- **Vercel Hobby Plan Inviolability**: Vercel blocks private repository builds if the commit author does not match the project owner (videploy-5955). Commits must always be authored as AviDeploy <avideploy@gmail.com>.
- **Automated Deploy Hooks**:
  - Main branch: https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/AZRRCeosYD
  - main branch: https://api.vercel.com/v1/integrations/deploy/prj_ybrO1JXkieIQcL5TdagPEUWSZYAK/EQXIAMnIb3
- **Stocks Master Scheduler Always-On**: The Stocks Master Scheduler is locked in Always-Active mode; pause functionality is removed from both frontend and backend.
- **Decoupled Stocks Microservice**: For cloud isolation, run server/api/stocksServer.js (< 70MB RAM) on a dedicated free Render web service or separate Oracle VM PM2 process to prevent 512MB RAM collision with Deals scrapers.
- **Local-to-Server Sync Webhook**: Local residential extractors (Chrome 9223) sync via POST /api/stocks/sync-trigger (scripts/trigger_stocks_sync.js).

### 6. WhatsApp as Primary Source of Truth for Stocks
- **Primary Source of Truth**: WhatsApp Web (Chrome port 9223) is the authoritative primary source of truth for all stock recommendations and portfolio updates via two dedicated groups:
  1. **`Watchlist model`**: Global & India Watchlist additions, conviction ratings (Low/Medium/High), and removals.
  2. **`SOIC 3yr Research`**: Active buy recommendations, price ranges, target upgrades, and full/partial exit calls.
- **Regular Interval Scraping**: The Stocks Master Scheduler runs the WhatsApp extraction worker at regular intervals (every 3 minutes) against Chrome port 9223.
- **Telegram as Secondary / Fallback Channel**: There are currently no direct Telegram recommendation channels. Telegram operates as an outbound alert dispatcher (`@dealsequity`) and serves as the designated fallback ingestion channel only when WhatsApp is unavailable.
- **Parser Non-Ticker Filtering**: Noise blacklist strictly excludes conviction keywords (`LOW`, `MEDIUM`, `HIGH`) and action modifiers (`FULL`, `COMPLETE`, `PARTIAL`) from being parsed as ticker symbols.
