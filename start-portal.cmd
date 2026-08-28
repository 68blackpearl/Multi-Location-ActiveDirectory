@echo off
setlocal
title AD Inventory Portal

REM ---------------------------------------------------------------------
REM  AD Inventory Portal - convenience launcher
REM
REM  Double-click this file, then open the address it prints in a browser.
REM  Leave this window OPEN - closing it stops the portal.
REM
REM  Set SESSION_SECRET and PORTAL_SECRET to long random strings before
REM  using this in production, otherwise sessions drop on every restart.
REM ---------------------------------------------------------------------

cd /d "%~dp0"

echo.
echo   AD Inventory Portal
echo   -------------------
echo.

REM --- Is Node installed and on PATH? ----------------------------------
where node >nul 2>&1
if errorlevel 1 (
    echo   [X] Node.js was not found on this machine's PATH.
    echo.
    echo       Install Node.js 22.5 or newer from https://nodejs.org
    echo       then close and reopen this window and try again.
    goto :halt
)

for /f "delims=" %%v in ('node -v') do set NODEVER=%%v
echo   Node.js %NODEVER% detected.

REM --- Dependencies ----------------------------------------------------
if not exist "node_modules\express" (
    echo   Installing dependencies, this happens only once...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo.
        echo   [X] npm install failed. Check your internet connection or proxy settings.
        goto :halt
    )
)

if "%PORT%"=="" set PORT=3000

REM --- Is the port already taken? --------------------------------------
netstat -ano -p TCP | findstr /r /c:"LISTENING" | findstr /c:":%PORT% " >nul 2>&1
if not errorlevel 1 (
    echo.
    echo   [!] Something is already listening on port %PORT%.
    echo       The portal may already be running - try http://localhost:%PORT%/ first.
    echo       To use a different port instead:  set PORT=8080 ^&^& start-portal.cmd
    echo.
)

echo.
echo   Starting the portal. Open this address in your browser:
echo.
echo       http://localhost:%PORT%/
echo.
echo   Keep this window open. Press Ctrl+C to stop the portal.
echo   ---------------------------------------------------------------
echo.

node server.js

REM --- We only get here if the server exited ----------------------------
echo.
echo   The portal has stopped.

:halt
echo.
pause
endlocal
