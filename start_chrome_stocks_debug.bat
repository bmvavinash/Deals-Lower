@echo off
echo Starting Dedicated Chrome for Stocks Profile (Port 9223) with remote debugging...
echo.
echo Purpose:
echo 1. Port 9223 is DEDICATED for Stocks: WhatsApp Scraping (recommendations, SOIC, alerts) + Google Sheets
echo 2. Uses independent profile folder: C:\selenum\ChromeStocksProfile (does not collide with Deals 9222)
echo 3. Persistent profile keeps WhatsApp Web login saved permanently.
echo.

REM Create target directory if it does not exist
if not exist "C:\selenum\ChromeStocksProfile" mkdir "C:\selenum\ChromeStocksProfile"

start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" ^
  --remote-debugging-port=9223 ^
  --user-data-dir="C:\selenum\ChromeStocksProfile" ^
  --remote-allow-origins=* ^
  --no-first-run ^
  --no-default-browser-check ^
  --disable-background-timer-throttling ^
  --disable-backgrounding-occluded-windows ^
  --disable-renderer-backgrounding "https://web.whatsapp.com"

echo Chrome Stocks Profile started on port 9223 with WhatsApp Web!
timeout /t 3 >nul
