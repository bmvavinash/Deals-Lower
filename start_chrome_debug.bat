@echo off
echo Starting Chrome Deals Profile (Port 9222) with remote debugging...
echo.
echo Purpose:
echo 1. Port 9222 is DEDICATED for Deals: Deals WhatsApp Posting + ExtraPe Affiliate Conversion
echo 2. Login to WhatsApp Web (for deals posting) and ExtraPe in this Chrome instance
echo 3. Keep this Chrome window open for Deals background automation
echo.

start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" ^
  --remote-debugging-port=9222 ^
  --user-data-dir="C:\selenum\ChromeProfile" ^
  --remote-allow-origins=* ^
  --no-first-run ^
  --no-default-browser-check ^
  --disable-background-timer-throttling ^
  --disable-backgrounding-occluded-windows ^
  --disable-renderer-backgrounding "https://web.whatsapp.com" "https://www.extrape.com/login"

echo Chrome Deals (Port 9222) started successfully!
timeout /t 3 >nul
