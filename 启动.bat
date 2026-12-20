@echo off
cd /d "%~dp0"
set PATH=C:\Program Files\nodejs;%PATH%
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found.
  echo Please install the LTS version from https://nodejs.org/ and double-click this file again.
  pause
  exit /b
)
echo AI Web UI is starting; the browser will open automatically.
echo Close this window to stop the server.
node server.js
echo.
echo Server stopped.
pause
