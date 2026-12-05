@echo off
rem Step 1 (one time). Double-click this file and approve the Windows admin prompt.
rem It turns on Hyper-V and installs Multipass. Output is also saved to prereq-log.txt.

fltmc >nul 2>&1
if not errorlevel 1 goto elevated

echo Asking Windows for administrator rights...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
if errorlevel 1 pause
exit /b

:elevated
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Prerequisites.ps1"
echo.
pause
