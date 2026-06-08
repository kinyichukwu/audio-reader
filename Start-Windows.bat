@echo off
rem ============================================================================
rem  Auditory Architect - Windows starter.
rem  Double-click this file to launch the app.
rem
rem  Ensures a known-good Node is available (uses the system one when it is a
rem  tested version, otherwise downloads a portable Node 20 LTS into .runtime\
rem  with no admin rights), then hands off to scripts\launch.mjs which installs
rem  dependencies, starts both servers and opens the browser.
rem ============================================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "NODE_VERSION=20.18.1"
set "RUNTIME_DIR=.runtime"
set "OK="

rem --- Use the system Node only if it is a tested major (18 / 20 / 22) ---------
where node >nul 2>nul
if %errorlevel%==0 (
  for /f "tokens=1 delims=." %%a in ('node -p "process.versions.node.split('.')[0]" 2^>nul') do set "MAJOR=%%a"
  if "!MAJOR!"=="18" set "OK=1"
  if "!MAJOR!"=="20" set "OK=1"
  if "!MAJOR!"=="22" set "OK=1"
)

if not defined OK (
  rem --- Pick architecture ----------------------------------------------------
  set "ARCH=x64"
  if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=arm64"
  set "PKG=node-v%NODE_VERSION%-win-!ARCH!"
  set "TARGET=%RUNTIME_DIR%\!PKG!"

  if not exist "!TARGET!\node.exe" (
    echo.
    echo Downloading Node.js %NODE_VERSION% ^(win-!ARCH!^) - one-time, ~30MB...
    if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"
    powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest -Uri 'https://nodejs.org/dist/v%NODE_VERSION%/!PKG!.zip' -OutFile '%RUNTIME_DIR%\node.zip'"
    if errorlevel 1 (
      echo Failed to download Node. Please install Node %NODE_VERSION%+ from https://nodejs.org and re-run.
      pause
      exit /b 1
    )
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Force '%RUNTIME_DIR%\node.zip' '%RUNTIME_DIR%'"
    del "%RUNTIME_DIR%\node.zip" >nul 2>nul
  )

  set "PATH=%CD%\!TARGET!;%PATH%"
)

for /f %%v in ('node -v') do echo Using Node %%v
set "AR_BOOTSTRAPPED=1"
node scripts\launch.mjs %*

echo.
echo The app has stopped. You can close this window.
pause
