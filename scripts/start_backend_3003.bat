@echo off
title Backend Server (Port 3003) - DealsOptimised and Stocks Hub
cd /d "%~dp0.."
echo Starting backend server on port 3003 from %CD%...
"C:\Users\anila\nodejs-portable\node.exe" server/api/index.js
pause
