@echo off
rem Step 3. Double-click to start VRMachine and open it in your browser.
rem Keep this window open while you use it. Close it (or press Ctrl+C) to stop VRMachine.

cd /d "%~dp0vrmachine"
where node >nul 2>&1
if errorlevel 1 goto nonode

node server.js --open
echo.
echo VRMachine has stopped.
pause
exit /b

:nonode
echo Node.js was not found. Double-click 1-Install-Prerequisites.cmd first,
echo then start VRMachine again from a new window.
pause
exit /b 1
