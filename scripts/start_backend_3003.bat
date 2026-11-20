@echo off
title Backend Server (Port 3003) - DealsOptimised and Stocks Hub
cd /d "C:\Users\anila\.gemini\antigravity\worktrees\DealsOptimised\stocks_telegram_insights_extraction"
echo Starting backend server on port 3003 from stocks_telegram_insights_extraction worktree...
"C:\Users\anila\nodejs-portable\node.exe" server/api/index.js
pause
