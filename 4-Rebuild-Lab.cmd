@echo off
rem Deletes the lab VMs and builds them again from scratch.
rem Use it after changing a cloud-init file or the login in vrmachine.config.json:
rem cloud-init only runs when a VM is created.
rem Everything inside the VMs is lost. Output is also saved to setup-log.txt.

cd /d "%~dp0"
echo This deletes the lab VMs named in vrmachine.config.json (salt-master and
echo salt-minion by default), every minion you added in VRMachine, and the old
echo one-VM "saltlab", if they exist, with everything inside them.
echo Then it builds the lab again with one master and one minion.
echo Other Multipass VMs are not touched.
echo.
choice /C YN /N /M "Delete and rebuild the lab VMs? [Y/N] "
if errorlevel 2 goto cancelled

powershell -NoProfile -ExecutionPolicy Bypass -Command "$code = 1; Start-Transcript -Path 'setup-log.txt' -Force | Out-Null; try { & '.\Setup-SaltLab.ps1' -Rebuild; $code = $LASTEXITCODE } catch { Write-Host ('ERROR: ' + $_) -ForegroundColor Red } finally { Stop-Transcript | Out-Null }; exit $code"
set "code=%ERRORLEVEL%"
echo.
echo Finished with exit code %code%. The full output is saved in setup-log.txt.
pause
exit /b %code%

:cancelled
echo Nothing was deleted.
pause
exit /b 0
