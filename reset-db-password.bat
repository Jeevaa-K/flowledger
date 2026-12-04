@echo off
setlocal

:: ==============================================================================
:: WARNING: LOCAL DEVELOPMENT ONLY!
:: DO NOT RUN THIS SCRIPT IN A PRODUCTION ENVIRONMENT.
:: This script temporarily alters pg_hba.conf to reset the local Postgres password.
:: ==============================================================================

if /I "%NODE_ENV%"=="production" (
    echo [ERROR] Refusing to run in production environment!
    exit /b 1
)

:: Check if running with Administrator privileges
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges...
    powershell -NoProfile -Command "Start-Process cmd.exe -ArgumentList '/c \"\"%~dpnx0\"\"' -Verb RunAs"
    exit /b
)

title PostgreSQL Password Reset

set "PG_VER="
for %%V in (18 17 16 15 14) do (
    if not defined PG_VER if exist "C:\Program Files\PostgreSQL\%%V\data\pg_hba.conf" set "PG_VER=%%V"
)
if not defined PG_VER (
    echo [ERROR] Could not find PostgreSQL 14-18 in "C:\Program Files\PostgreSQL".
    pause
    exit /b 1
)

set "HBA=C:\Program Files\PostgreSQL\%PG_VER%\data\pg_hba.conf"
set "BIN=C:\Program Files\PostgreSQL\%PG_VER%\bin"
set "SVC=postgresql-x64-%PG_VER%"

echo ========================================================
echo  FlowLedger - PostgreSQL %PG_VER% Local Setup
echo ========================================================
echo.

if not exist "%HBA%" (
    echo [ERROR] pg_hba.conf not found at "%HBA%".
    pause
    exit /b 1
)

echo [1/5] Backing up pg_hba.conf...
copy /Y "%HBA%" "%HBA%.bak" >nul

echo [2/5] Enabling temporary trust authentication...
powershell -NoProfile -Command "$c = Get-Content -LiteralPath '%HBA%'; $c = $c -replace '^(host\s+all\s+all\s+(?:127\.0\.0\.1/32|::1/128)\s+)(?:scram-sha-256|md5|password)\b', '$1trust'; Set-Content -LiteralPath '%HBA%' -Value $c"

echo [3/5] Restarting PostgreSQL service (%SVC%)...
net stop %SVC% >nul 2>&1
net start %SVC%

echo [4/5] Resetting 'postgres' password to 'password' and creating 'flowledger' database...
set "ERR=0"
"%BIN%\psql.exe" -U postgres -c "ALTER USER postgres WITH PASSWORD 'password';"
if %errorlevel% neq 0 set "ERR=1"
"%BIN%\psql.exe" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='flowledger'" | findstr /b /c:"1" >nul
if %errorlevel% neq 0 (
    "%BIN%\psql.exe" -U postgres -c "CREATE DATABASE flowledger;"
    if %errorlevel% neq 0 set "ERR=1"
)

echo [5/5] Restoring original security configuration...
copy /Y "%HBA%.bak" "%HBA%" >nul
del "%HBA%.bak" >nul 2>&1
net stop %SVC% >nul 2>&1
net start %SVC%

if "%ERR%"=="1" (
    echo.
    echo [ERROR] One or more PostgreSQL setup commands failed. Original pg_hba.conf has been restored.
    pause
    exit /b 1
)

echo.
echo ========================================================
echo  SUCCESS!
echo  - User: postgres
echo  - Password: password
echo  - Database: flowledger
echo ========================================================
echo.
echo You can now close this window and run 'npm run dev'.
echo.
pause

