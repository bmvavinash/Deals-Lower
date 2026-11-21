@echo off
title Lowerdeal & Stocks Daily Services Launcher
echo ======================================================================
echo           DEALSOPTIMISED & STOCKS - DAILY SERVICES LAUNCHER
echo ======================================================================
echo.

cd /d "C:\Users\anila\DealsOptimised"
set "PATH=C:\Users\anila\nodejs-portable;%PATH%"

REM 1. Ensure Chrome profile directories exist
if not exist "C:\selenum\ChromeProfile" mkdir "C:\selenum\ChromeProfile"
if not exist "C:\selenum\ChromeStocksProfile" mkdir "C:\selenum\ChromeStocksProfile"

REM 2. Launch Chrome Debugger on Port 9222 (Deals: WhatsApp Deals Posting & ExtraPe Affiliate Automation)
echo [1/7] Launching Chrome Port 9222 for Deals WhatsApp Posting & ExtraPe...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\selenum\ChromeProfile" --remote-allow-origins=* --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding "https://web.whatsapp.com" "https://www.extrape.com/login"

timeout /t 2 /nobreak >nul

REM 3. Launch Chrome Debugger on Port 9223 (Stocks: WhatsApp Recommendations Scraping & Google Sheets)
echo [2/7] Launching Chrome Port 9223 for Stocks WhatsApp Scraping & Google Sheets...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9223 --user-data-dir="C:\selenum\ChromeStocksProfile" --remote-allow-origins=* --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding "https://web.whatsapp.com"

timeout /t 2 /nobreak >nul

REM 4. Launch Backend API Server on Port 3003
echo [3/7] Launching Backend API Server on Port 3003...
start "Deals & Stocks API (3003)" cmd /k "cd /d C:\Users\anila\DealsOptimised && node server\api\index.js"

timeout /t 3 /nobreak >nul

REM 5. Launch Local Queue Daemon (Deals Scraping Runner & Priority Tier 1 Scheduler)
echo [4/7] Launching Local Scraper Daemon...
start "Local Scraper Daemon" cmd /k "cd /d C:\Users\anila\DealsOptimised && node scripts\localDaemon.js --role all"

timeout /t 3 /nobreak >nul

REM 6. Launch Frontend Deals Dashboard UI on Port 5174
echo [5/7] Launching Deals Dashboard UI on Port 5174...
start "Deals Dashboard UI (5174)" cmd /k "cd /d C:\Users\anila\DealsOptimised\frontend && npm.cmd run dev -- --port 5174"

timeout /t 3 /nobreak >nul

REM 7. Open Execution Monitor and Dashboards in External Chrome
echo [6/7] Opening Dashboards in Google Chrome...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "http://localhost:5174/execution"
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "http://localhost:5174/scheduler"

echo.
echo ======================================================================
echo   ALL DAILY SERVICES ARE NOW RUNNING IN INDEPENDENT EXTERNAL WINDOWS!
echo   - Deals Execution Monitor: http://localhost:5174/execution
echo   - Scheduler Monitor:       http://localhost:5174/scheduler
echo   - Backend Health API:      http://localhost:3003/health
echo   - Chrome Port 9222:        http://127.0.0.1:9222 (ExtraPe / Deals Scraper)
echo   - Chrome Port 9223:        http://127.0.0.1:9223 (Stocks / WhatsApp)
echo ======================================================================
timeout /t 5 >nul
