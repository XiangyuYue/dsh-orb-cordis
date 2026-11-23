[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = $PSScriptRoot
$taskName = 'AlanMobileLocal'
$backupPath = Join-Path $deployRoot 'power-backup.json'

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($null -ne $task) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

# Stop only the tunnel identified by this deployment's key, host and exact bind.
$sshProcesses = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue
foreach ($process in $sshProcesses) {
    $command = [string]$process.CommandLine
    $owned = $command.Contains('alan-relay-ed25519') -and
        $command.Contains('alan-relay@124.220.25.171') -and
        $command.Contains('127.0.0.1:17381:127.0.0.1:17381')
    if ($owned) {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

$powerRestored = $false
if (Test-Path -LiteralPath $backupPath) {
    $backup = Get-Content -Raw -LiteralPath $backupPath | ConvertFrom-Json
    $schemeText = (& powercfg.exe /getactivescheme | Out-String)
    if ($schemeText.Contains([string]$backup.schemeGuid)) {
        & powercfg.exe /setacvalueindex $backup.schemeGuid SUB_SLEEP STANDBYIDLE $backup.standbyAcSeconds | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'The task was removed, but restoring the AC sleep timeout failed.' }
        $powerRestored = $true
    }
}

[pscustomobject]@{
    taskRemoved = $null -ne $task
    powerRestored = $powerRestored
    keyAndLogsRetained = $true
} | ConvertTo-Json
