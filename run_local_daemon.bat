@echo off
title DealsOptimised Local Daemon (--role all)
cd /d C:\Users\anila\DealsOptimised
set "PATH=C:\Users\anila\nodejs-portable;%PATH%"

:loop
echo [%date% %time%] Starting DealsOptimised Local Daemon with 4GB heap budget...
"C:\Users\anila\nodejs-portable\node.exe" --max-old-space-size=4096 scripts\localDaemon.js --role all
echo [%date% %time%] Local Daemon exited. Auto-restarting in 5 seconds...
timeout /t 5 >nul
goto loop
