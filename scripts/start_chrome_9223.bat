@echo off
title Chrome Stocks (Port 9223) - WhatsApp Web Profile
echo Starting Dedicated Chrome for Stocks Profile (Port 9223) with remote debugging...
if not exist "C:\selenum\ChromeStocksProfile" mkdir "C:\selenum\ChromeStocksProfile"
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9223 --user-data-dir="C:\selenum\ChromeStocksProfile" --remote-allow-origins=* --no-first-run --no-default-browser-check --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding "https://web.whatsapp.com"
echo Chrome Stocks Profile started on port 9223 with WhatsApp Web!
