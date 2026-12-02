@echo off
title Stream Collector
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Please install the LTS version from https://nodejs.org and then run this file again.
  start https://nodejs.org/en/download
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run: downloading what the app needs. This takes a few minutes...
  call npm install
  if errorlevel 1 ( echo Install failed. & pause & exit /b 1 )
)
call npm start
