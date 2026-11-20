@echo off
title Frontend Vite Dev Server (Port 5173) - DealsOptimised and Stocks Hub
cd /d "%~dp0..\frontend"
echo Starting Vite dev server on port 5173 from %CD%...
"C:\Users\anila\nodejs-portable\node.exe" node_modules\vite\bin\vite.js --host 0.0.0.0 --port 5173
pause
