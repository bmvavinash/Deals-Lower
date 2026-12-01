@echo off
cd /d "%~dp0"
if /I "%~1"=="--silent" (
    powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start_market_day.ps1" -Silent
) else (
    powershell -ExecutionPolicy Bypass -File "%~dp0start_market_day.ps1"
)
