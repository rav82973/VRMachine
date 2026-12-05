@echo off
rem Optional. Double-click to have Microsoft Defender scan this folder for viruses.
rem Nothing is deleted or changed. The result is saved in virus-scan-log.txt.

cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Scan-For-Viruses.ps1"
echo.
echo The result is also saved in virus-scan-log.txt in this folder.
pause
