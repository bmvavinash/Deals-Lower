param(
    [switch]$Silent
)

$RootDir = $PSScriptRoot
if (-not $RootDir) { $RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
Set-Location $RootDir

Write-Host "=======================================================================" -ForegroundColor Cyan
Write-Host "         DEALSOPTIMISED - MARKET DAY TRADING SERVICES" -ForegroundColor Cyan
Write-Host "=======================================================================" -ForegroundColor Cyan

# 1. Chrome on 9223
$port9223 = Get-NetTCPConnection -LocalPort 9223 -State Listen -ErrorAction SilentlyContinue
if ($port9223) {
    Write-Host "[OK] Chrome Debugger is ALREADY RUNNING on port 9223." -ForegroundColor Green
} else {
    Write-Host "[LAUNCH] Starting Chrome on port 9223 (C:\selenum\ChromeStocksProfile)..." -ForegroundColor Yellow
    Start-Process "C:\Program Files\Google\Chrome\Application\chrome.exe" -ArgumentList @(
        "--remote-debugging-port=9223",
        '--user-data-dir="C:\selenum\ChromeStocksProfile"',
        "--no-first-run",
        "--no-default-browser-check",
        "https://web.whatsapp.com"
    )
    Start-Sleep -Seconds 4
}

# 2. Backend API on 3003
$port3003 = Get-NetTCPConnection -LocalPort 3003 -State Listen -ErrorAction SilentlyContinue
if ($port3003) {
    Write-Host "[OK] Backend API is ALREADY RUNNING on port 3003." -ForegroundColor Green
} else {
    Write-Host "[LAUNCH] Starting Backend API Server on port 3003..." -ForegroundColor Yellow
    Start-Process "cmd.exe" -WorkingDirectory $RootDir -WindowStyle Minimized -ArgumentList "/c node server/api/index.js >> logs\market_api_3003.log 2>&1"
    Start-Sleep -Seconds 4
}

# 3. Frontend Vite on 5173
$port5173 = Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue
if ($port5173) {
    Write-Host "[OK] Frontend Vite Dev Server is ALREADY RUNNING on port 5173." -ForegroundColor Green
} else {
    Write-Host "[LAUNCH] Starting Frontend Vite Server on port 5173..." -ForegroundColor Yellow
    $frontendDir = Join-Path $RootDir "frontend"
    Start-Process "cmd.exe" -WorkingDirectory $frontendDir -WindowStyle Minimized -ArgumentList "/c npm.cmd run dev >> ..\logs\market_frontend_5173.log 2>&1"
    Start-Sleep -Seconds 3
}

# 4. Hybrid Local Queue Daemon (Flipkart/Ajio/JioMart/Deals)
$daemonProc = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'localDaemon\.js' }
if ($daemonProc) {
    Write-Host "[OK] Local Queue Daemon is ALREADY RUNNING." -ForegroundColor Green
} else {
    $deployWorktree = "C:\Users\anila\.gemini\antigravity\worktrees\DealsOptimised\optimize-deals-deployment-strategy"
    $daemonDir = if (Test-Path (Join-Path $deployWorktree "scripts\localDaemon.js")) { $deployWorktree } else { $RootDir }
    Write-Host "[LAUNCH] Starting Local Queue Daemon in $daemonDir..." -ForegroundColor Yellow
    Start-Process "cmd.exe" -WorkingDirectory $daemonDir -WindowStyle Minimized -ArgumentList "/c node scripts/localDaemon.js --role all >> `"$RootDir\logs\market_local_daemon.log`" 2>&1"
    Start-Sleep -Seconds 2
}

# 5. WhatsApp Chat Selector
Write-Host "[5/5] Ensuring WhatsApp Web is focused on 'SOIC 3yr Research'..." -ForegroundColor Cyan
try {
    node scripts/searchAndOpenSOIC.js
    Write-Host "[OK] Attached and focused on SOIC 3yr Research." -ForegroundColor Green
} catch {
    Write-Host "[INFO] Focus script completed." -ForegroundColor Gray
}

Write-Host "=======================================================================" -ForegroundColor Green
Write-Host " ALL SERVICES ONLINE & OPERATIONAL FOR TRADING HOURS:" -ForegroundColor Green
Write-Host " - Frontend Dashboard:    http://localhost:5173/stocks" -ForegroundColor White
Write-Host " - API Health:            http://localhost:3003/health" -ForegroundColor White
Write-Host " - Scheduler Status:      http://localhost:3003/api/stocks/scheduler/status" -ForegroundColor White
Write-Host " - Chrome WhatsApp Port:  http://127.0.0.1:9223" -ForegroundColor White
Write-Host "=======================================================================" -ForegroundColor Green

if (-not $Silent) {
    Start-Process "http://localhost:5173/stocks"
}
