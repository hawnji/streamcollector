@echo off
title Build Stream Collector
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org first.
  start https://nodejs.org/en/download
  pause
  exit /b 1
)
call npm install
if errorlevel 1 ( echo Install failed. & pause & exit /b 1 )
call npm run dist
if errorlevel 1 ( echo Build failed. & pause & exit /b 1 )
echo.
echo Done! Your installer and portable app are in the "dist" folder.
start "" "%~dp0dist"
pause
