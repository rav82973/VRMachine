@echo off
rem Step 2. Double-click to build the two-VM Salt lab and run the tests. No admin rights needed.
rem Everything shown here is also saved to setup-log.txt in this folder.
rem From a terminal you can add options, for example:  2-Build-Lab.cmd -TestOnly

cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$code = 1; Start-Transcript -Path 'setup-log.txt' -Force | Out-Null; try { & '.\Setup-SaltLab.ps1' %*; $code = $LASTEXITCODE } catch { Write-Host ('ERROR: ' + $_) -ForegroundColor Red } finally { Stop-Transcript | Out-Null }; exit $code"
set "code=%ERRORLEVEL%"
echo.
echo Finished with exit code %code%. The full output is saved in setup-log.txt.
pause
exit /b %code%
