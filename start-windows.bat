@echo off
REM Double-click to start Webhook Lab on Windows (requires Node.js 18+ from nodejs.org)
cd /d "%~dp0"
start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js
pause
