[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$deployRoot = $PSScriptRoot
$task = Get-ScheduledTask -TaskName 'AlanMobileLocal' -ErrorAction SilentlyContinue
$health = & (Join-Path $deployRoot 'Start-AlanLocal.ps1') -CheckOnly | ConvertFrom-Json
$tunnelCount = 0
$sshProcesses = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue
foreach ($process in $sshProcesses) {
    $command = [string]$process.CommandLine
    if ($command.Contains('alan-relay-ed25519') -and $command.Contains('127.0.0.1:17381:127.0.0.1:17381')) {
        $tunnelCount++
    }
}

[pscustomobject]@{
    taskState = if ($null -eq $task) { 'NotInstalled' } else { [string]$task.State }
    dshRunning = $health.dshRunning
    gatewayHealthy = $health.gatewayHealthy
    tunnelProcessCount = $tunnelCount
    recentLog = @(Get-Content -LiteralPath (Join-Path $deployRoot 'local-service.log') -Tail 5 -ErrorAction SilentlyContinue)
} | ConvertTo-Json -Depth 3
