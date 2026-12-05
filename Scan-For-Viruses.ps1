# Asks Microsoft Defender (the antivirus built into Windows) to scan one folder and
# saves a short report. Nothing is deleted or changed: threats are reported, not removed.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File defender-scan.ps1 [-Folder <path>] [-LogFile <path>]
#
# The report leaves out the folder's full path, so it does not show a user name.
# Exit code: 0 = no threats found, 1 = threats found or the scan could not run.
param(
    [string]$Folder = $PSScriptRoot,
    [string]$LogFile = (Join-Path $PSScriptRoot 'virus-scan-log.txt')
)

$ErrorActionPreference = 'Continue'
$Folder = (Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\')
$lines = New-Object System.Collections.Generic.List[string]

function Say([string]$text) {
    $script:lines.Add($text)
    Write-Host $text
}

Say 'Virus scan with Microsoft Defender'
Say ('Folder:  ' + (Split-Path -Leaf $Folder))
Say ('Started: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm'))

try {
    $status = Get-MpComputerStatus -ErrorAction Stop
    $age = [int]((Get-Date) - $status.AntivirusSignatureLastUpdated).TotalDays
    Say ('Engine:  Microsoft Defender ' + $status.AMProductVersion)
    Say ('Signatures: ' + $status.AntivirusSignatureVersion + ' from ' + $status.AntivirusSignatureLastUpdated.ToString('yyyy-MM-dd') + ' (' + $age + ' days old)')
    if ($status.RealTimeProtectionEnabled) { Say 'Real-time protection: on' } else { Say 'Real-time protection: OFF' }
    if (-not $status.AntivirusEnabled) { Say 'Note: Defender antivirus is switched off. Another antivirus product may be in charge.' }
} catch {
    Say ('Could not read the status of Defender: ' + $_.Exception.Message)
}

$exe = $null
$platform = Join-Path $env:ProgramData 'Microsoft\Windows Defender\Platform'
if (Test-Path -LiteralPath $platform) {
    $exe = Get-ChildItem -LiteralPath $platform -Filter 'MpCmdRun.exe' -Recurse -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $exe) {
    $candidate = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
    if (Test-Path -LiteralPath $candidate) { $exe = $candidate }
}

$result = 'NOT RUN'
if ($exe) {
    Say 'Scanning... (this can take a minute)'
    $output = (& $exe -Scan -ScanType 3 -File $Folder -DisableRemediation 2>&1 | Out-String)
    $code = $LASTEXITCODE
    foreach ($line in ($output.Replace($Folder, '<this folder>') -split "`r?`n")) {
        if ($line.Trim()) { Say ('  ' + $line.Trim()) }
    }
    if ($code -eq 0) {
        $result = 'CLEAN - no threats found'
    } elseif ($output -match 'found \d+ threat' -or $output -match 'Threat  ') {
        $result = 'THREATS FOUND - see the lines above'
    } else {
        $result = 'FAILED - the scan did not finish (exit code ' + $code + ')'
    }
} else {
    Say 'MpCmdRun.exe (the command-line scanner of Defender) was not found on this computer.'
}

Say ('Finished: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm'))
Say ('RESULT: ' + $result)
[System.IO.File]::WriteAllLines($LogFile, $lines)

if ($result -like 'CLEAN*') { exit 0 } else { exit 1 }
