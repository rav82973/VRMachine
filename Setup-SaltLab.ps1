<#
.SYNOPSIS
    Builds the two-VM Salt lab on Windows with Multipass (Hyper-V):
    a salt-master VM and a salt-minion VM whose key is accepted automatically.
    Then runs the lab tests.

.DESCRIPTION
    Settings (VM names, logins, sizes, Salt version, cloud-init files) come from
    vrmachine.config.json in this folder. Run this from the kit folder; it does
    not need an Administrator window. Safe to run again: existing VMs are reused.

    Multipass is used to create, start and delete the VMs. Everything inside the
    VMs is done over SSH by vrmachine\tools\lab-setup.js (Node.js), logging in as
    the account that cloud-init creates. "multipass exec" is not used, because it
    can stop responding on Windows.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Setup-SaltLab.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Setup-SaltLab.ps1 -TestOnly
    Copies the latest states into the master and only runs the tests.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Setup-SaltLab.ps1 -Rebuild
    Deletes the lab VMs (also minions added in VRMachine, and the old one-VM
    "saltlab", if it exists) and builds
    them again. Needed for cloud-init changes: cloud-init runs only at creation.
#>
[CmdletBinding()]
param(
    [switch]$TestOnly,

    [switch]$Rebuild,

    [string]$ConfigPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step {
    param([string]$Message)
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

# Runs multipass (launch, start, delete), shows its output, and stops the script when it fails.
function Invoke-Multipass {
    param(
        [Parameter(Mandatory = $true, Position = 0)]
        [string[]]$Arguments
    )
    & multipass @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "multipass $($Arguments -join ' ') failed (exit code $LASTEXITCODE)."
    }
}

# Returns the VM as multipass reports it (name, state, ipv4), or $null when it does not exist.
function Get-Vm {
    param([string]$Name)
    $text = (& multipass list --format json) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw 'multipass list failed. Check that Hyper-V is enabled and that the Multipass service is running.'
    }
    $data = $text | ConvertFrom-Json
    if (-not $data -or -not $data.PSObject.Properties['list']) {
        return $null
    }
    return @($data.list) | Where-Object { $_.name -eq $Name } | Select-Object -First 1
}

# Waits until the VM has an IP address and returns it.
function Get-VmIp {
    param([string]$Name)
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $vm = Get-Vm -Name $Name
        if ($vm) {
            $addresses = @($vm.ipv4)
            if ($addresses.Count -gt 0 -and "$($addresses[0])" -match '^\d{1,3}(\.\d{1,3}){3}$') {
                return "$($addresses[0])"
            }
        }
        Start-Sleep -Seconds 4
    }
    throw "Could not find the IP address of '$Name'. Check 'multipass list'."
}

# Creates the VM if needed, or starts it. Returns $true when it was created just now.
function Initialize-Vm {
    param([string]$Name, [string]$Role, [string]$Release, [int]$Cpus, [string]$Memory, [string]$Disk, [string]$CloudInit)
    $vm = Get-Vm -Name $Name
    if (-not $vm) {
        Write-Step "Creating the $Role VM '$Name' (Ubuntu $Release, $Cpus CPUs, $Memory RAM, $Disk disk). The first run downloads the image."
        $launch = @('launch', $Release, '--name', $Name, '--cpus', "$Cpus", '--memory', $Memory, '--disk', $Disk, '--timeout', '900')
        if ($CloudInit) {
            Write-Host "Applying cloud-init from $(Split-Path -Leaf $CloudInit)"
            $launch += @('--cloud-init', $CloudInit)
        }
        Invoke-Multipass $launch
        return $true
    }
    if ($vm.state -eq 'Deleted') {
        throw "A deleted VM named '$Name' still exists. Run 'multipass purge' (or 'multipass recover $Name') and try again."
    }
    if ($vm.state -ne 'Running') {
        Write-Step "Starting the $Role VM '$Name' (it was $($vm.state))"
        Invoke-Multipass @('start', $Name)
    }
    else {
        Write-Step "Using the existing $Role VM '$Name'"
    }
    if ($CloudInit) {
        Write-Host "'$Name' already exists, so its cloud-init file is not applied again. Use 4-Rebuild-Lab.cmd to recreate it." -ForegroundColor Yellow
    }
    return $false
}

# Reads vrmachine.config.json and fills in defaults.
function Read-LabConfig {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Config file not found: $Path. Copy vrmachine.config.example.json to vrmachine.config.json and set the two passwords in it."
    }
    try {
        $json = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
    }
    catch {
        throw "$Path is not valid JSON: $($_.Exception.Message)"
    }
    $defaults = @{
        masterVm = 'salt-master'; minionVm = 'salt-minion'
        sshUser = ''; sshPassword = ''
        ubuntuRelease = '24.04'
        masterCpus = 2; masterMemory = '2G'; masterDisk = '15G'
        minionCpus = 2; minionMemory = '2G'; minionDisk = '10G'
        masterCloudInit = 'cloud-init/salt-master.yaml'; minionCloudInit = 'cloud-init/salt-minion.yaml'
    }
    $config = @{}
    foreach ($key in $defaults.Keys) {
        $property = $json.PSObject.Properties[$key]
        if ($property -and $null -ne $property.Value -and "$($property.Value)" -ne '') {
            $config[$key] = $property.Value
        }
        else {
            $config[$key] = $defaults[$key]
        }
    }
    foreach ($key in @('masterVm', 'minionVm')) {
        if ("$($config[$key])" -notmatch '^[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]$') {
            throw "$key in vrmachine.config.json must be a VM name made of letters, digits and dashes."
        }
    }
    if ($config.masterVm -eq $config.minionVm) {
        throw 'masterVm and minionVm in vrmachine.config.json must be two different names.'
    }
    foreach ($key in @('masterMemory', 'masterDisk', 'minionMemory', 'minionDisk')) {
        if ("$($config[$key])" -notmatch '^\d+[MG]$') {
            throw "$key in vrmachine.config.json must look like 2G or 512M."
        }
    }
    if ("$($config.ubuntuRelease)" -notmatch '^[A-Za-z0-9.]+$') {
        throw 'ubuntuRelease in vrmachine.config.json must look like 24.04.'
    }
    if ("$($config.sshUser)" -notmatch '^[a-z_][a-z0-9_-]{0,31}$') {
        throw 'sshUser in vrmachine.config.json must be a Linux user name (lowercase letters, digits, dash, underscore). The build logs in with this account.'
    }
    if (-not "$($config.sshPassword)") {
        throw 'sshPassword in vrmachine.config.json is empty.'
    }
    return $config
}

# Writes a ready-to-use copy of a cloud-init file: the placeholders are replaced
# with the login name from vrmachine.config.json and the lab's public SSH key.
# (__SSH_PASSWORD__ is still filled in if an older cloud-init file uses it.)
function New-CloudInitFile {
    param([string]$Template, [string]$OutFile, [string]$User, [string]$Password, [string]$PublicKey)
    $source = $Template
    if (-not [IO.Path]::IsPathRooted($source)) {
        $source = Join-Path $PSScriptRoot $source
    }
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "cloud-init file not found: $source"
    }
    $text = [IO.File]::ReadAllText($source) -replace "`r`n", "`n"
    if ($text -notmatch '^#cloud-config') {
        throw "$source must start with the line #cloud-config. Multipass only accepts cloud-config files."
    }
    foreach ($needed in @('__SSH_USER__', '__SSH_PUBLIC_KEY__')) {
        if (-not $text.Contains($needed)) {
            throw "$source no longer contains $needed. The build logs in with that account and key, so keep the user block from the original file."
        }
    }
    # The password sits inside a double-quoted YAML string, so escape \ and ".
    $yamlPassword = $Password.Replace('\', '\\').Replace('"', '\"')
    $text = $text.Replace('__SSH_USER__', $User).Replace('__SSH_PASSWORD__', $yamlPassword).Replace('__SSH_PUBLIC_KEY__', $PublicKey)
    [IO.File]::WriteAllText($OutFile, $text, (New-Object System.Text.UTF8Encoding($false)))
    return $OutFile
}

# --- Checks -----------------------------------------------------------------

if (-not $ConfigPath) {
    $ConfigPath = Join-Path $PSScriptRoot 'vrmachine.config.json'
}
$config = Read-LabConfig -Path $ConfigPath
$master = "$($config.masterVm)"
$minion = "$($config.minionVm)"
$sshUser = "$($config.sshUser)"

foreach ($tool in @('multipass', 'node')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        Write-Host "$tool was not found (or this window was opened before it was installed)." -ForegroundColor Yellow
        Write-Host 'Double-click 1-Install-Prerequisites.cmd first, then try again in a new window.'
        exit 1
    }
}

$keyTool = Join-Path $PSScriptRoot 'vrmachine\tools\lab-key.js'
$setupTool = Join-Path $PSScriptRoot 'vrmachine\tools\lab-setup.js'
foreach ($file in @($keyTool, $setupTool, (Join-Path $PSScriptRoot 'vm\provision.sh'), (Join-Path $PSScriptRoot 'vm\test-lab.sh'), (Join-Path $PSScriptRoot 'salt\top.sls'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Missing kit file '$file'. Keep Setup-SaltLab.ps1 in the same folder as the rest of the kit."
    }
}

if ($Rebuild -and $TestOnly) {
    throw 'Use either -Rebuild or -TestOnly, not both.'
}

# --- Rebuild: delete the lab's VMs first ------------------------------------------

if ($Rebuild) {
    # Minions added from the VRMachine page are part of the lab too. VRMachine keeps their names in this file.
    $extraFile = Join-Path $PSScriptRoot 'vrmachine\data\minions.json'
    $extraNames = @()
    if (Test-Path -LiteralPath $extraFile -PathType Leaf) {
        try {
            $registry = [IO.File]::ReadAllText($extraFile) | ConvertFrom-Json
            foreach ($item in @($registry.minions)) {
                $extraName = "$($item.name)"
                if ($extraName -match '^[a-z][a-z0-9-]*[a-z0-9]$' -and $extraName -ne $master -and $extraName -ne $minion) {
                    $extraNames += $extraName
                }
            }
        }
        catch {
            Write-Host "Could not read $extraFile, so added minions are not deleted: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    # 'saltlab' is the VM of the earlier one-VM version of this kit.
    foreach ($name in (@($master, $minion, 'saltlab') + $extraNames)) {
        if (Get-Vm -Name $name) {
            Write-Step "Deleting the VM '$name'"
            Invoke-Multipass @('delete', '--purge', $name)
        }
    }
    if ($extraNames.Count -gt 0) {
        # The new master does not know these minions, so the list starts empty again.
        [IO.File]::WriteAllText($extraFile, "{`"minions`": []}`n", (New-Object System.Text.UTF8Encoding($false)))
    }
}

# --- The lab's SSH key --------------------------------------------------------------
# Created once and kept next to the config file. cloud-init gives it to the lab account.

$publicKey = "$(& node $keyTool $ConfigPath | Select-Object -Last 1)".Trim()
if ($LASTEXITCODE -ne 0 -or $publicKey -notmatch '^ssh-\S+ \S+') {
    throw 'Could not create the lab SSH key (vrmachine\tools\lab-key.js failed).'
}

# --- Create or start the two VMs ------------------------------------------------------
# cloud-init files are applied only when a VM is created.

$cloudDir = Join-Path ([IO.Path]::GetTempPath()) ('salt-lab-ci-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $cloudDir | Out-Null
try {
    $masterCloud = New-CloudInitFile -Template "$($config.masterCloudInit)" -OutFile (Join-Path $cloudDir "$master.yaml") -User $sshUser -Password "$($config.sshPassword)" -PublicKey $publicKey
    $minionCloud = New-CloudInitFile -Template "$($config.minionCloudInit)" -OutFile (Join-Path $cloudDir "$minion.yaml") -User $sshUser -Password "$($config.sshPassword)" -PublicKey $publicKey
    $null = Initialize-Vm -Name $master -Role 'master' -Release "$($config.ubuntuRelease)" -Cpus ([int]$config.masterCpus) -Memory "$($config.masterMemory)" -Disk "$($config.masterDisk)" -CloudInit $masterCloud
    $minionCreated = Initialize-Vm -Name $minion -Role 'minion' -Release "$($config.ubuntuRelease)" -Cpus ([int]$config.minionCpus) -Memory "$($config.minionMemory)" -Disk "$($config.minionDisk)" -CloudInit $minionCloud
}
finally {
    Remove-Item -LiteralPath $cloudDir -Recurse -Force -ErrorAction SilentlyContinue
}

$masterIp = Get-VmIp -Name $master
$minionIp = Get-VmIp -Name $minion

# --- Set up Salt inside the VMs and test (over SSH, by the Node tool) ---------------------

$setupArgs = @($setupTool, '--config', $ConfigPath, '--master-ip', $masterIp, '--minion-ip', $minionIp)
if ($TestOnly) {
    $setupArgs += '--test-only'
}
if ($minionCreated) {
    $setupArgs += '--minion-created'
}
& node @setupArgs | Out-Host
$testExit = $LASTEXITCODE

Write-Host ''
if ($testExit -eq 0) {
    Write-Host "The Salt lab is ready: '$master' and '$minion' are connected and every test passed." -ForegroundColor Green
    Write-Host 'Next: double-click 3-Start-VRMachine.cmd to open the VRMachine console.'
}
else {
    Write-Host "The build did not finish cleanly (exit code $testExit). See the ERROR or FAIL lines above." -ForegroundColor Red
}

Write-Host @"

Useful commands:
  multipass list                              both VMs, their state and IP addresses
  multipass shell $master                 open a shell in the master
  multipass stop $master $minion          shut both VMs down (multipass start ... to resume)
"@

exit $testExit
