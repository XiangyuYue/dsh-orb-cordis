[CmdletBinding()]
param(
    [switch]$CheckOnly
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$deployRoot = $PSScriptRoot
$keyPath = Join-Path $deployRoot 'alan-relay-ed25519'
$knownHostsPath = Join-Path $deployRoot 'known_hosts'
$logPath = Join-Path $deployRoot 'local-service.log'
$sshOutPath = Join-Path $deployRoot 'ssh.out.log'
$sshErrPath = Join-Path $deployRoot 'ssh.err.log'
$configPath = Join-Path $deployRoot 'local-config.json'
if (-not (Test-Path -LiteralPath $configPath)) { throw "Missing local configuration: $configPath" }
$config = Get-Content -Raw -Encoding UTF8 -LiteralPath $configPath | ConvertFrom-Json
$dshPath = [string]$config.dshPath
$serverUser = [string]$config.serverUser
$serverHost = [string]$config.serverHost
$serverPort = [int]$config.serverPort

function Write-Log([string]$message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    if (Test-Path -LiteralPath $logPath) {
        if ((Get-Item -LiteralPath $logPath).Length -gt 1MB) {
            Move-Item -LiteralPath $logPath -Destination "$logPath.1" -Force
        }
    }
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
}

function Test-DshRunning {
    $processes = Get-CimInstance Win32_Process -Filter "Name='DSH NEXT.exe'" -ErrorAction SilentlyContinue
    foreach ($process in $processes) {
        if ($process.ExecutablePath -eq $dshPath) { return $true }
    }
    return $false
}

function Ensure-Dsh {
    if (Test-DshRunning) { return }
    Write-Log 'DSH is not running; starting it.'
    Start-Process -FilePath $dshPath -WorkingDirectory (Split-Path -Parent $dshPath) | Out-Null
}

function Test-MobileGateway {
    # 必须吞掉异常：网关还没起来时 curl 会失败，而 $ErrorActionPreference='Stop' 会把
    # 一次「正常的失败探测」升级成未捕获异常——整个 supervisor 直接退出（2026-11-29 就是这样
    # 在冷启动时静默死掉，公网 502 了一整天）。
    try {
        & curl.exe --noproxy '*' --silent --show-error --fail --max-time 3 'http://127.0.0.1:17381/health' 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

if ($CheckOnly) {
    [pscustomobject]@{
        dshRunning = Test-DshRunning
        gatewayHealthy = Test-MobileGateway
        keyPresent = Test-Path -LiteralPath $keyPath
        server = $serverHost
        remoteBind = '127.0.0.1:17381'
    } | ConvertTo-Json
    exit 0
}

if (-not (Test-Path -LiteralPath $keyPath)) { throw "Deployment key is missing: $keyPath" }
if (-not (Test-Path -LiteralPath $dshPath)) { throw "DSH executable is missing: $dshPath" }

$createdNew = $false
$mutex = [System.Threading.Mutex]::new($true, 'Local\AlanMobileLocal', [ref]$createdNew)
if (-not $createdNew) {
    Write-Log 'Another local supervisor instance is already running; exiting.'
    $mutex.Dispose()
    exit 0
}

$sshProcess = $null
$backoffSeconds = 5
$lastState = ''
try {
    Write-Log 'Local supervisor started.'
    while ($true) {
        try {
            Ensure-Dsh
        } catch {
            Write-Log ('Ensure-Dsh failed: ' + $_.Exception.Message)
            Start-Sleep -Seconds 15
            continue
        }
        if (-not (Test-MobileGateway)) {
            if ($lastState -ne 'waiting-gateway') {
                Write-Log 'Waiting for the DSH mobile gateway on 127.0.0.1:17381.'
                $lastState = 'waiting-gateway'
            }
            Start-Sleep -Seconds 15
            continue
        }

        Write-Log 'Starting the restricted SSH reverse tunnel.'
        $lastState = 'connecting'
        $arguments = @(
            '-N', '-T',
            '-i', ('"{0}"' -f $keyPath),
            '-p', "$serverPort",
            '-o', 'IdentitiesOnly=yes',
            '-o', 'BatchMode=yes',
            '-o', 'ExitOnForwardFailure=yes',
            '-o', 'ConnectTimeout=10',
            '-o', 'ServerAliveInterval=30',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'TCPKeepAlive=yes',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-o', ('UserKnownHostsFile="{0}"' -f $knownHostsPath),
            '-R', '127.0.0.1:17381:127.0.0.1:17381',
            ('{0}@{1}' -f $serverUser, $serverHost)
        )
        $sshProcess = Start-Process -FilePath 'C:\Windows\System32\OpenSSH\ssh.exe' `
            -ArgumentList $arguments -RedirectStandardOutput $sshOutPath `
            -RedirectStandardError $sshErrPath -NoNewWindow -PassThru
        $startedAt = Get-Date
        while (-not $sshProcess.HasExited) {
            Start-Sleep -Seconds 15
            Ensure-Dsh
        }
        $sshProcess.WaitForExit()
        $elapsedSeconds = [int]((Get-Date) - $startedAt).TotalSeconds
        $exitCode = $sshProcess.ExitCode
        Write-Log "SSH tunnel exited after $elapsedSeconds seconds with code $exitCode."
        if (Test-Path -LiteralPath $sshErrPath) {
            Get-Content -LiteralPath $sshErrPath -Tail 3 -ErrorAction SilentlyContinue | ForEach-Object {
                if ($_ -ne '') { Write-Log "ssh: $_" }
            }
        }
        $sshProcess = $null
        if ($elapsedSeconds -ge 120) { $backoffSeconds = 5 }
        Write-Log "Reconnecting in $backoffSeconds seconds."
        Start-Sleep -Seconds $backoffSeconds
        $backoffSeconds = [Math]::Min(60, $backoffSeconds * 2)
    }
} finally {
    if ($null -ne $sshProcess -and -not $sshProcess.HasExited) {
        Stop-Process -Id $sshProcess.Id -Force -ErrorAction SilentlyContinue
    }
    Write-Log 'Local supervisor stopped.'
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
