<#
Install or update Gundil Recorder as a Windows service (Windows 10/11,
Windows Server 2016 or newer, 64-bit). Run in an Administrator PowerShell from
the recorder folder:

  powershell -ExecutionPolicy Bypass -File windows\install.ps1
  powershell -ExecutionPolicy Bypass -File windows\install.ps1 -RecordingsDir D:\Recordings -Port 8090

What it does:
  - Python 3: uses an installed one, or installs it with winget.
  - ffmpeg: downloads the gyan.dev "essentials" build (or use -FfmpegPath).
  - Service wrapper: downloads WinSW (or use -WinswPath), which runs the
    recorder as the Windows service "Gundil Recorder": starts at boot,
    restarts if it stops, logs to C:\ProgramData\Gundil Recorder\logs.
  - Program: C:\Program Files\Gundil Recorder; data (settings, accounts,
    keys, default recordings folder): C:\ProgramData\Gundil Recorder,
    readable only by Administrators and SYSTEM.
  - Opens the port in Windows Firewall and adds "gundilnvr-recorder" (the
    command line) to the PATH.
Running it again updates the program and keeps cameras, accounts, settings
and recordings. -SiteName sets the site name. -CreatePortalKey also creates a portal access key (manage
recordings, software updates) and prints it as PORTAL_KEY=... (used by the
portal).
#>
#Requires -RunAsAdministrator
param(
    [int]$Port = 8090,
    [string]$RecordingsDir = "",
    [string]$FfmpegPath = "",
    [string]$WinswPath = "",
    [string]$SiteName = "",
    [switch]$CreatePortalKey,
    # Used by the setup program (Gundil-Recorder-Setup.exe): open pairing
    # with the portal for 24 hours, and write this PC's IPv4 addresses to a
    # file for the setup's last page.
    [switch]$OpenPairing,
    [string]$IpFile = "",
    # A portable Python folder (python.exe in it) to install with the
    # recorder, in "C:\Program Files\Gundil Recorder\python", instead of
    # using or installing a system Python. The setup program passes it.
    [string]$PythonDir = ""
)
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Src     = Split-Path -Parent $PSScriptRoot
$App     = Join-Path $env:ProgramFiles "Gundil Recorder"
$Data    = Join-Path $env:ProgramData "Gundil Recorder"
$SvcId   = "GundilRecorder"
$SvcExe  = Join-Path $App "gundilnvr-recorder-service.exe"
$SvcXml  = Join-Path $App "gundilnvr-recorder-service.xml"
$WinswUrl  = "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe"
$FfmpegUrl = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

function Die($msg) { Write-Host "ERROR: $msg" -ForegroundColor Red; exit 1 }
if (-not (Test-Path (Join-Path $Src "sprec\server.py"))) { Die "run this from the recorder folder of the Gundil repository" }
if (-not [Environment]::Is64BitOperatingSystem) { Die "64-bit Windows is required" }

# ---------------------------------------------------------------- 1. Python 3
function Find-Python {
    $candidates = @()
    if (Get-Command py -ErrorAction SilentlyContinue) {
        $candidates += (& py -3 -c "import sys; print(sys.executable)" 2>$null)
    }
    if (Get-Command python -ErrorAction SilentlyContinue) {
        $candidates += (& python -c "import sys; print(sys.executable)" 2>$null)
    }
    $candidates += Get-ChildItem "$env:ProgramFiles\Python3*\python.exe" -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
    foreach ($p in $candidates) {
        # The Microsoft Store "python" stub cannot run as a service.
        if ($p -and (Test-Path $p) -and ($p -notmatch "WindowsApps")) {
            & $p -c "import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)" 2>$null
            if ($LASTEXITCODE -eq 0) { return $p }
        }
    }
    return $null
}
if ($PythonDir) {
    if (-not (Test-Path (Join-Path $PythonDir "python.exe"))) { Die "python.exe not found in $PythonDir" }
    $Python = Join-Path $App "python\python.exe"   # copied there after the service stops
} else {
    $Python = Find-Python
}
if (-not $Python) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Die "Python 3 is not installed. Install it for all users from https://www.python.org/downloads/windows/ (tick 'Install for all users'), then run this again."
    }
    Write-Host "Installing Python 3 (winget) ..."
    winget install -e --id Python.Python.3.12 --scope machine --silent --accept-package-agreements --accept-source-agreements | Out-Host
    $Python = Find-Python
    if (-not $Python) { Die "Python was installed but not found; open a new Administrator PowerShell and run this again." }
}
Write-Host "Python: $Python"

# ---------------------------------------------------------------- 2. Stop an existing service
# Also after an install that failed half-way: the service can be stuck
# starting or restarting, and its programs (the WinSW wrapper, Python, ffmpeg)
# keep their files in use. Stop it, remove it, and end whatever still runs
# from the program folder, so its files can be replaced.
$existing = Get-Service -Name $SvcId -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Stopping the existing service ..."
    try {
        if ($existing.Status -ne "Stopped") { Stop-Service -Name $SvcId -Force -ErrorAction Stop; (Get-Service $SvcId).WaitForStatus("Stopped", "00:00:30") }
    } catch { Write-Host "  (it did not stop by itself: $($_.Exception.Message))" }
    if (Test-Path $SvcExe) { & $SvcExe uninstall 2>&1 | Out-Null }
    if (Get-Service -Name $SvcId -ErrorAction SilentlyContinue) { sc.exe delete $SvcId 2>&1 | Out-Null }
}
function Stop-RecorderProcesses {
    $appDir = $App.TrimEnd("\") + "\"
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase)) -or
        ($_.CommandLine -and $_.CommandLine.IndexOf($appDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID)
    } | ForEach-Object {
        Write-Host "  ending $($_.Name) (process $($_.ProcessId))"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
Stop-RecorderProcesses
# Windows removes a service only when nothing uses it any more.
for ($i = 0; $i -lt 20 -and (Get-Service -Name $SvcId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
if (Get-Service -Name $SvcId -ErrorAction SilentlyContinue) {
    Die "the old service could not be removed. Close the Services window (services.msc) if it is open, or restart the PC, then run the setup again."
}

# The port must be free (our own service is stopped by now).
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($busy) {
    $proc = Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue
    Die "port $Port is already used by another program ($(if ($proc) { "$($proc.ProcessName), process $($proc.Id)" } else { "process $($busy.OwningProcess)" })). Run the setup again and choose another port, for example $($Port + 1)."
}

function Copy-WithRetry($from, $to) {
    for ($i = 1; ; $i++) {
        try { Copy-Item -Force $from $to -ErrorAction Stop; return }
        catch {
            if ($i -ge 10) { Die "cannot replace $to, it is in use: $($_.Exception.Message). Restart the PC, then run the setup again." }
            Stop-RecorderProcesses; Start-Sleep -Seconds 1
        }
    }
}

# ---------------------------------------------------------------- 3. Program files
New-Item -ItemType Directory -Force -Path $App | Out-Null
if ($PythonDir) {
    # The bundled Python, replaced on every install (the service is stopped).
    $PyDest = Join-Path $App "python"
    if (Test-Path $PyDest) { Remove-Item -Recurse -Force $PyDest }
    Copy-Item -Recurse $PythonDir $PyDest
    & $Python -c "import ssl, zlib, sys; print('Python', sys.version.split()[0], '(bundled)')" | Out-Host
    if ($LASTEXITCODE -ne 0) { Die "the bundled Python does not run on this PC" }
}
$AppCode = Join-Path $App "app"
if (Test-Path $AppCode) { Remove-Item -Recurse -Force $AppCode }
New-Item -ItemType Directory -Force -Path $AppCode | Out-Null
Copy-Item -Recurse (Join-Path $Src "sprec") $AppCode
Copy-Item -Recurse (Join-Path $Src "bin") $AppCode
Get-ChildItem $AppCode -Recurse -Directory -Filter "__pycache__" | Remove-Item -Recurse -Force
# A version installed earlier by a portal update gives way to this one.
foreach ($n in @("app", "app.new", "app.prev", "app.failed", "update-state.json")) {
    $p = Join-Path $Data $n
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
}

# ffmpeg
$Ffmpeg = Join-Path $App "ffmpeg.exe"
if ($FfmpegPath) {
    if (-not (Test-Path $FfmpegPath)) { Die "ffmpeg not found at $FfmpegPath" }
    Copy-WithRetry $FfmpegPath $Ffmpeg
} elseif (-not (Test-Path $Ffmpeg)) {
    Write-Host "Downloading ffmpeg ..."
    $zip = Join-Path $env:TEMP "sprec-ffmpeg.zip"
    $tmp = Join-Path $env:TEMP "sprec-ffmpeg"
    Invoke-WebRequest -UseBasicParsing -Uri $FfmpegUrl -OutFile $zip
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    Expand-Archive -Path $zip -DestinationPath $tmp
    $found = Get-ChildItem $tmp -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if (-not $found) { Die "ffmpeg.exe was not in the download; use -FfmpegPath" }
    Copy-Item -Force $found.FullName $Ffmpeg
    Remove-Item -Recurse -Force $tmp, $zip
}

# WinSW service wrapper
if ($WinswPath) {
    if (-not (Test-Path $WinswPath)) { Die "WinSW not found at $WinswPath" }
    Copy-WithRetry $WinswPath $SvcExe
} elseif (-not (Test-Path $SvcExe)) {
    Write-Host "Downloading the service wrapper (WinSW) ..."
    Invoke-WebRequest -UseBasicParsing -Uri $WinswUrl -OutFile $SvcExe
}

# Command line: gundilnvr-recorder.cmd, on the machine PATH.
$Launcher = Join-Path $AppCode "bin\gundilnvr-recorder"
Set-Content -Encoding ASCII -Path (Join-Path $App "gundilnvr-recorder.cmd") -Value @(
    "@setlocal",
    "@if not defined SPREC_URL set SPREC_URL=http://127.0.0.1:$Port",
    "@`"$Python`" `"$Launcher`" %*")
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
if (($machinePath -split ";") -notcontains $App) {
    [Environment]::SetEnvironmentVariable("Path", "$machinePath;$App", "Machine")
}

# ---------------------------------------------------------------- 4. Data folder (Administrators and SYSTEM only)
New-Item -ItemType Directory -Force -Path $Data | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Data "logs") | Out-Null
icacls "$Data" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /T /Q | Out-Null

# ---------------------------------------------------------------- 5. Service definition and start
function X($s) { [System.Security.SecurityElement]::Escape($s) }
$xml = @"
<service>
  <id>$SvcId</id>
  <name>Gundil Recorder</name>
  <description>Records RTSP cameras to 5-minute MP4 files (no re-encoding) for the Gundil portal.</description>
  <executable>$(X $Python)</executable>
  <arguments>"$(X $Launcher)" --data "$(X $Data)" serve --listen 0.0.0.0:$Port</arguments>
  <workingdirectory>$(X $Data)</workingdirectory>
  <env name="SPREC_FFMPEG" value="$(X $Ffmpeg)"/>
  <env name="PYTHONUNBUFFERED" value="1"/>
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <onfailure action="restart" delay="5 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>20 sec</stoptimeout>
  <logpath>$(X (Join-Path $Data "logs"))</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>5</keepFiles>
  </log>
</service>
"@
Set-Content -Encoding UTF8 -Path $SvcXml -Value $xml
& $SvcExe install | Out-Host
Start-Service -Name $SvcId

# Firewall: let the portal and browsers reach the recorder.
$rule = "Gundil Recorder (TCP $Port)"
Get-NetFirewallRule -DisplayName "Gundil Recorder (TCP *)" -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -ne $rule } | Remove-NetFirewallRule
if (-not (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Any | Out-Null
}

# ---------------------------------------------------------------- 6. Wait, then the recordings folder
$up = $false
$lastErr = ""
for ($i = 0; $i -lt 60; $i++) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/site" -TimeoutSec 2 | Out-Null; $up = $true; break }
    catch { $lastErr = $_.Exception.Message; Start-Sleep -Seconds 1 }
}
if (-not $up) {
    # Show why, here in the setup window: the service state and the last
    # lines of its logs.
    $svc = Get-Service -Name $SvcId -ErrorAction SilentlyContinue
    Write-Host "Service state: $(if ($svc) { $svc.Status } else { 'not installed' })"
    Write-Host "Last answer from http://127.0.0.1:$Port/: $lastErr"
    $netstat = netstat -ano | Select-String ":$Port\s.*LISTENING"
    if ($netstat) { Write-Host "Port $Port is in use: $netstat" }
    foreach ($f in Get-ChildItem (Join-Path $Data "logs") -Filter "*.log" -ErrorAction SilentlyContinue) {
        Write-Host "---- $($f.Name) (last lines)"
        Get-Content $f.FullName -Tail 15 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $_" }
    }
    Die "the service did not start (details above; logs in $(Join-Path $Data 'logs'))"
}

$env:SPREC_URL = "http://127.0.0.1:$Port"
$env:SPREC_DATA = $Data
if ($RecordingsDir) {
    New-Item -ItemType Directory -Force -Path $RecordingsDir | Out-Null
    & $Python $Launcher --local storage set --recordings-dir $RecordingsDir | Out-Host
    Write-Host "Recordings folder: $RecordingsDir"
}
if ($SiteName) {
    & $Python $Launcher --local storage set --site-name $SiteName | Out-Null
    Write-Host "Site name: $SiteName"
}
if ($OpenPairing) {
    & $Python $Launcher --local pairing open --hours 24 | Out-Host
}
if ($IpFile) {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
        Select-Object -ExpandProperty IPAddress
    $text = if ($ips) { ($ips | ForEach-Object { "$($_):$Port" }) -join "  " } else { "(no IPv4 address found)" }
    Set-Content -Encoding ASCII -Path $IpFile -Value $text
}
if ($CreatePortalKey) {
    # For an installation started from the portal: a key it can use at once.
    $keyOut = & $Python $Launcher --local keys add --name "Gundil portal" --allow-manage --allow-cameras --allow-update --allow-signin --replace-others
    $key = $keyOut | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^sprk_[A-Za-z0-9_-]+$' } | Select-Object -Last 1
    if (-not $key) { Die "could not create a portal access key" }
    Write-Host "PORTAL_KEY=$key"
}

Write-Host ""
Write-Host "Gundil Recorder is running as the Windows service 'Gundil Recorder'." -ForegroundColor Green
Write-Host "  Web interface: http://$($env:COMPUTERNAME):$Port/  (or this PC's IP address)"
$pwFile = Join-Path $Data "initial-admin-password"
if (Test-Path $pwFile) {
    Write-Host "  First sign-in: user admin, password $((Get-Content $pwFile).Trim())"
    Write-Host "  You will be asked to choose a new password."
}
Write-Host "  Command line (new window): gundilnvr-recorder login"
Write-Host "  Service: services.msc, or Stop-Service / Start-Service $SvcId"
Write-Host "  Logs: $(Join-Path $Data 'logs')"
