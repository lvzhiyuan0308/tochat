param([string]$QwenScript = $env:TOCHAT_QWEN_SCRIPT)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$logDir = Join-Path $projectRoot 'build'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'

function Find-Service([int]$Port, [string]$CommandPattern) {
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (!$listener) { return }
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    if ($owner.CommandLine -notmatch $CommandPattern) {
        throw "Port $Port is occupied by another process (PID $($listener.OwningProcess))."
    }
    $listener
}

function Start-ServerScript([string]$Name, [string]$File, [string[]]$Options) {
    $stdout = Join-Path $logDir "$Name-$stamp.stdout.log"
    $stderr = Join-Path $logDir "$Name-$stamp.stderr.log"
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $File)) + $Options
    Write-Host "Starting $Name. Logs: $stdout and $stderr"
    $launch = @{
        FilePath = Join-Path $PSHOME 'powershell.exe'
        ArgumentList = $arguments
        WorkingDirectory = $projectRoot
        WindowStyle = 'Hidden'
        RedirectStandardOutput = $stdout
        RedirectStandardError = $stderr
        PassThru = $true
    }
    Start-Process @launch
}

function Wait-Ready([string]$Url, [int]$Seconds, [System.Diagnostics.Process]$Process, [switch]$LoginRequired) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        if ($Process -and $Process.HasExited) {
            throw "Startup process exited with code $($Process.ExitCode). See the service log."
        }
        try {
            $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3
            if ($response.StatusCode -eq 200) { return }
        } catch {
            if ($LoginRequired -and $_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) {
                return
            }
        }
        Start-Sleep -Milliseconds 750
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Service did not respond at $Url within $Seconds seconds."
}

function Show-Login([string]$Name, [string]$File, [int]$Port, [System.Diagnostics.Process]$Process) {
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        $shortcut = Get-Item -LiteralPath $File -ErrorAction SilentlyContinue
        if ($shortcut -and (!$Process -or $shortcut.LastWriteTime -ge $Process.StartTime)) {
            $line = Get-Content -LiteralPath $File | Where-Object { $_ -like 'URL=*' } | Select-Object -First 1
            if ($line -match ('^URL=http://127\.0\.0\.1:{0}/\?token=[A-Za-z0-9_-]+$' -f $Port)) {
                Write-Host "$Name login: $($line.Substring(4))" -ForegroundColor Green
                return
            }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "No valid local login shortcut found at $File."
}

$failures = 0
$localOptions = Join-Path $projectRoot 'data\local-stack.json'
if (!$QwenScript -and (Test-Path -LiteralPath $localOptions -PathType Leaf)) {
    try { $QwenScript = (Get-Content -LiteralPath $localOptions -Raw | ConvertFrom-Json).qwenScript }
    catch { Write-Host 'Could not read data/local-stack.json.' -ForegroundColor Red; $failures++ }
}
if ($QwenScript) {
    try {
        $QwenScript = (Resolve-Path -LiteralPath $QwenScript).Path
        $qwenConfig = Join-Path (Split-Path $QwenScript -Parent) 'qwen4.json'
        $qwenPort = [int](Get-Content -LiteralPath $qwenConfig -Raw | ConvertFrom-Json).port
        $qwenProcess = $null
        if (Find-Service $qwenPort 'serve\.server.*qwen4\.json') {
            Write-Host 'Qwen4 is already running.'
        } else {
            $started = & $QwenScript
            $started | Format-List ProcessId, HealthUrl, StdOut, StdErr | Out-Host
            $qwenProcess = Get-Process -Id $started.ProcessId
        }
        $health = "http://127.0.0.1:$qwenPort/health"
        Wait-Ready $health 120 $qwenProcess
        Write-Host "Qwen4 ready: $health"
    } catch {
        Write-Host "Qwen4 startup failed: $($_.Exception.Message)" -ForegroundColor Red
        $failures++
    }
} else {
    Write-Host 'Local model startup is not configured. Starting DSH and ToChat.'
}

try {
    $dshWeb = Find-Service 3081 'tochat-dsh\.patch\.yml'
    $dshApi = Find-Service 31811 'tochat-dsh\.patch\.yml'
    $dshProcess = $null
    if ($dshWeb -or $dshApi) {
        Write-Host 'ToChat DSH is already running.'
    } else {
        $dshProcess = Start-ServerScript 'dsh' (Join-Path $PSScriptRoot 'start-dsh.ps1') @()
    }
    Wait-Ready 'http://127.0.0.1:3081/' 90 $dshProcess -LoginRequired
    Wait-Ready 'http://127.0.0.1:31811/api/v1/openapi.json' 30 $dshProcess
    Show-Login 'DSH Web' (Join-Path $projectRoot 'data\dsh\dsh-web.url') 3081 $dshProcess
} catch {
    Write-Host "DSH startup failed: $($_.Exception.Message)" -ForegroundColor Red
    $failures++
}

try {
    $tochat = Find-Service 8788 'desktop[/\\]src[/\\]main\.js'
    $tochatProcess = $null
    if ($tochat) {
        $lock = Join-Path $projectRoot 'data\windows\node.lock'
        if (!(Test-Path -LiteralPath $lock) -or [int](Get-Content -LiteralPath $lock) -ne $tochat.OwningProcess) {
            throw 'Port 8788 belongs to ToChat with a different data directory.'
        }
        Write-Host 'ToChat Windows is already running.'
    } else {
        $tochatProcess = Start-ServerScript 'tochat' (Join-Path $PSScriptRoot 'start-windows.ps1') @('-NoOpen')
    }
    Wait-Ready 'http://127.0.0.1:8788/' 30 $tochatProcess -LoginRequired
    $tochatShortcut = Join-Path $projectRoot 'data\windows\launcher.url'
    Show-Login 'ToChat Windows' $tochatShortcut 8788 $tochatProcess
} catch {
    Write-Host "ToChat startup failed: $($_.Exception.Message)" -ForegroundColor Red
    $failures++
}

if ($failures) { exit 1 }
Write-Host 'Configured services are ready.'
