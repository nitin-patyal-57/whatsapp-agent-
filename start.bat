@echo off
cd /d "%~dp0"
echo ================================================
echo  WhatsApp AI Agent
echo ================================================
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed on this PC.
  echo Download the LTS version from https://nodejs.org ^(pick "Windows Installer .msi"^),
  echo install it, then run this file again.
  echo.
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run: installing required packages...
  call npm install --omit=dev
  if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )
)
if not exist .env (
  copy .env.example .env >nul
  echo Created .env — you can enter your API key in Settings inside the Dashboard.
)
echo Starting agent and opening http://127.0.0.1:3200 ...
start /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:3200"
node src/index.js
echo.
echo Agent stopped.
pause
