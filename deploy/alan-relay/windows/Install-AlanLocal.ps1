[CmdletBinding()]
param(
    [switch]$Start
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = $PSScriptRoot
$startScript = Join-Path $deployRoot 'Start-AlanLocal.ps1'
$backupPath = Join-Path $deployRoot 'power-backup.json'
$taskName = 'AlanMobileLocal'
$userId = '{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME

function Get-PowerIndex([string[]]$content, [bool]$ac) {
    $pattern = if ($ac) { '当前交流电源设置索引|Current AC Power Setting Index' } else { '当前直流电源设置索引|Current DC Power Setting Index' }
    $line = $content | Where-Object { $_ -match $pattern } | Select-Object -First 1
    $match = [regex]::Match([string]$line, '0x[0-9a-fA-F]+')
    if (-not $match.Success) { throw "Could not read power index using $pattern" }
    return [Convert]::ToInt32($match.Value, 16)
}

if (-not (Test-Path -LiteralPath $startScript)) { throw "Missing supervisor: $startScript" }
if (-not (Test-Path -LiteralPath (Join-Path $deployRoot 'alan-relay-ed25519'))) { throw 'Deployment key is missing.' }

if (-not (Test-Path -LiteralPath $backupPath)) {
    $schemeText = (& powercfg.exe /getactivescheme | Out-String)
    $schemeMatch = [regex]::Match($schemeText, '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}')
    if (-not $schemeMatch.Success) { throw 'Could not determine the active power scheme.' }
    $sleep = & powercfg.exe /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Out-String
    $hibernate = & powercfg.exe /query SCHEME_CURRENT SUB_SLEEP HIBERNATEIDLE | Out-String
    $backup = [pscustomobject]@{
        savedAt = (Get-Date).ToString('o')
        schemeGuid = $schemeMatch.Value
        standbyAcSeconds = Get-PowerIndex ($sleep -split "\r?\n") $true
        standbyDcSeconds = Get-PowerIndex ($sleep -split "\r?\n") $false
        hibernateAcSeconds = Get-PowerIndex ($hibernate -split "\r?\n") $true
        hibernateDcSeconds = Get-PowerIndex ($hibernate -split "\r?\n") $false
    }
    $backup | ConvertTo-Json | Set-Content -LiteralPath $backupPath -Encoding UTF8
}

# Preserve the battery setting. Only AC power changes, because a sleeping PC
# cannot answer the phone. The original value is restored by Uninstall-AlanLocal.ps1.
& powercfg.exe /change standby-timeout-ac 0 | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Failed to disable sleep on AC power.' }

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
    -Argument ('-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $startScript)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal `
    -Description 'Keeps DSH available and reconnects the restricted Alan mobile SSH tunnel.' -Force | Out-Null

if ($Start) { Start-ScheduledTask -TaskName $taskName }
[pscustomobject]@{
    taskName = $taskName
    started = [bool]$Start
    acSleepSeconds = 0
    batterySleepUnchanged = $true
    backup = $backupPath
} | ConvertTo-Json
