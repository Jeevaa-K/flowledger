@echo off
setlocal enabledelayedexpansion
title FlowLedger Launcher
echo ========================================================
echo  Starting FlowLedger Services
echo ========================================================
echo.

:: Try to start PostgreSQL service if stopped (auto-detect installed version)
echo [1/2] Ensuring PostgreSQL service is running...
set "PG_STARTED="
for %%V in (18 17 16 15 14) do (
    if not defined PG_STARTED (
        sc query postgresql-x64-%%V >nul 2>&1
        if !errorlevel! equ 0 (
            net start postgresql-x64-%%V >nul 2>&1
            set "PG_STARTED=1"
        )
    )
)

:: Navigate to backend and launch dev server
echo [2/2] Starting Backend Server on port 3001...
cd /d "%~dp0backend"
echo.
echo ========================================================
echo  FlowLedger is running at http://localhost:3001
echo ========================================================
echo.
npm run dev

