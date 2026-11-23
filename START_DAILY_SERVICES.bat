@echo off
title Lowerdeal & Stocks Daily Services Launcher
echo ======================================================================
echo           DEALSOPTIMISED & STOCKS - DAILY SERVICES LAUNCHER
echo ======================================================================
echo.

cd /d "C:\Users\anila\DealsOptimised"

REM 1. Ensure Chrome profile directories exist
if not exist "C:\selenum\ChromeStocksProfile" mkdir "C:\selenum\ChromeStocksProfile"
if not exist "C:\selenum\ChromeProfile" mkdir "C:\selenum\ChromeProfile"

REM 2. Launch Chrome Debugger on Port 9223 (Stocks / WhatsApp Web / Google Sheets)
echo [1/5] Launching Chrome Port 9223 for Stocks ^& WhatsApp...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9223 --user-data-dir="C:\selenum\ChromeStocksProfile" --remote-allow-origins=* --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding "https://web.whatsapp.com"

timeout /t 2 /nobreak >nul

REM 3. Launch Backend API Server on Port 3003
echo [2/5] Launching Backend API Server on Port 3003 in external terminal...
start "Deals & Stocks API (3003)" cmd /k "cd /d C:\Users\anila\DealsOptimised\scripts && start_backend_3003.bat"

timeout /t 3 /nobreak >nul

REM 4. Launch Frontend Vite Dev Server on Port 5173
echo [3/5] Launching Frontend UI Server on Port 5173 in external terminal...
start "Deals Dashboard UI (5173)" cmd /k "cd /d C:\Users\anila\DealsOptimised\scripts && start_frontend_5173.bat"

timeout /t 2 /nobreak >nul

REM 5. Launch Local Queue Daemon (Deals Scraping Runner)
echo [4/5] Launching Local Scraper Daemon in external terminal...
start "Local Scraper Daemon" cmd /k "cd /d C:\Users\anila\DealsOptimised && node scripts\localDaemon.js --role all"

timeout /t 4 /nobreak >nul

REM 6. Open Equity & Deals Dashboard in Chrome
echo [5/5] Opening Dashboard in Google Chrome...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "http://localhost:5173/stocks/equity"

echo.
echo ======================================================================
echo   ALL DAILY SERVICES ARE NOW RUNNING IN INDEPENDENT EXTERNAL WINDOWS!
echo   - Dashboard:          http://localhost:5173/stocks/equity
echo   - Backend Health:     http://localhost:3003/health
echo   - Scheduler Status:   http://localhost:3003/api/stocks/scheduler/status
echo   - Chrome Port 9223:   http://127.0.0.1:9223 (WhatsApp / Sheets)
echo ======================================================================
pause
