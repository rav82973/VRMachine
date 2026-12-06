<#
.SYNOPSIS
    Installs what the Salt lab needs on Windows: Hyper-V, Multipass, Node.js and Git.

.DESCRIPTION
    Needs an Administrator window. The easy way is to double-click
    1-Install-Prerequisites.cmd, which asks Windows for one.
    Everything shown is also saved to prereq-log.txt in this folder.
#>
$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'This script needs an Administrator window. Double-click 1-Install-Prerequisites.cmd instead.' -ForegroundColor Yellow
    exit 1
}

# Installs a program with winget unless its command is already available.
function Install-Tool {
    param([string]$Title, [string]$Command, [string]$WingetId, [string]$Fallback)
    Write-Host ''
    Write-Host "==> $Title" -ForegroundColor Cyan
    if (Get-Command $Command -ErrorAction SilentlyContinue) {
        Write-Host "$Command is already installed."
        return
    }
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "winget was not found. Install it by hand: $Fallback"
    }
    Write-Host "Installing with winget ($WingetId). If winget asks you to accept its terms, read them and answer."
    & winget install -e --id $WingetId
    if ($LASTEXITCODE -ne 0) {
        throw "winget could not install $WingetId (exit code $LASTEXITCODE). Install it by hand: $Fallback"
    }
    Write-Host "$Command is installed."
}

Start-Transcript -Path (Join-Path $PSScriptRoot 'prereq-log.txt') -Force | Out-Null
$exitCode = 0
$restartNeeded = $false

try {
    Write-Host ''
    Write-Host '==> Hyper-V' -ForegroundColor Cyan
    $feature = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V
    if ($feature.State -eq 'Enabled') {
        Write-Host 'Hyper-V is already on.'
    }
    elseif ($feature.State -eq 'EnablePending') {
        Write-Host 'Hyper-V is turned on but waiting for a restart.'
        $restartNeeded = $true
    }
    else {
        Write-Host 'Turning on Hyper-V. This can take a few minutes...'
        $result = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All -NoRestart
        if ($result.RestartNeeded) {
            $restartNeeded = $true
        }
        Write-Host 'Hyper-V is turned on.'
    }

    Install-Tool -Title 'Multipass (creates the Ubuntu VMs)' -Command 'multipass' -WingetId 'Canonical.Multipass' -Fallback 'canonical.com/multipass'
    Install-Tool -Title 'Node.js (runs the VRMachine console)' -Command 'node' -WingetId 'OpenJS.NodeJS.LTS' -Fallback 'nodejs.org'
    Install-Tool -Title 'Git (lets Git-Save commit and push your state files)' -Command 'git' -WingetId 'Git.Git' -Fallback 'git-scm.com'
}
catch {
    Write-Host ''
    Write-Host ('ERROR: ' + $_) -ForegroundColor Red
    $exitCode = 1
}

Write-Host ''
if ($exitCode -ne 0) {
    Write-Host 'The prerequisites are not complete yet. See the error above.' -ForegroundColor Red
}
elseif ($restartNeeded) {
    Write-Host 'Done. Restart Windows now, then double-click 2-Build-Lab.cmd.' -ForegroundColor Green
}
else {
    Write-Host 'Done. Next: double-click 2-Build-Lab.cmd.' -ForegroundColor Green
}

Stop-Transcript | Out-Null
exit $exitCode
