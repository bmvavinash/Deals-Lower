@echo off
title DealsOptimised ^& Stocks Hub - Master Services Launcher
echo ========================================================
echo   Starting All Services: DealsOptimised ^& Stocks Hub
echo ========================================================
echo.
cd /d "%~dp0"

echo [1/3] Starting Backend API Server (Port 3003)...
start "Backend Server (Port 3003)" cmd /k "scripts\start_backend_3003.bat"
timeout /t 3 /nobreak >nul

echo [2/3] Starting Frontend Dev Server (Port 5173)...
start "Frontend Vite (Port 5173)" cmd /k "scripts\start_frontend_5173.bat"
timeout /t 2 /nobreak >nul

echo [3/3] Starting Chrome WhatsApp Web Profile (Port 9223)...
start "Chrome Stocks (Port 9223)" cmd /c "scripts\start_chrome_9223.bat"
timeout /t 2 /nobreak >nul

echo.
echo ========================================================
echo   All Services Dispatched Successfully!
echo ========================================================
echo   - Backend API:   http://localhost:3003/health
echo   - Frontend UI:   http://localhost:5173
echo   - Chrome Port:   http://127.0.0.1:9223/json/version
echo ========================================================
echo.
pause
