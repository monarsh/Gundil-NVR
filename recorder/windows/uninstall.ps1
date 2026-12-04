<#
Remove the Gundil Recorder Windows service. Run in an Administrator
PowerShell:

  powershell -ExecutionPolicy Bypass -File windows\uninstall.ps1
  powershell -ExecutionPolicy Bypass -File windows\uninstall.ps1 -RemoveData

Without -RemoveData, settings, accounts and recordings in
C:\ProgramData\Gundil Recorder are kept (a later install picks them up
again). Recordings in another folder (-RecordingsDir) are never deleted.
#>
#Requires -RunAsAdministrator
param([switch]$RemoveData)
$ErrorActionPreference = "Stop"

$App    = Join-Path $env:ProgramFiles "Gundil Recorder"
$Data   = Join-Path $env:ProgramData "Gundil Recorder"
$SvcId  = "GundilRecorder"
$SvcExe = Join-Path $App "gundilnvr-recorder-service.exe"

$svc = Get-Service -Name $SvcId -ErrorAction SilentlyContinue
if ($svc) {
    if ($svc.Status -ne "Stopped") { Stop-Service -Name $SvcId -Force; (Get-Service $SvcId).WaitForStatus("Stopped", "00:00:30") }
    if (Test-Path $SvcExe) { & $SvcExe uninstall | Out-Host } else { sc.exe delete $SvcId | Out-Null }
}
Get-NetFirewallRule -DisplayName "Gundil Recorder (TCP *" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
$newPath = (($machinePath -split ";") | Where-Object { $_ -and $_ -ne $App }) -join ";"
if ($newPath -ne $machinePath) { [Environment]::SetEnvironmentVariable("Path", $newPath, "Machine") }
if (Test-Path $App) { Remove-Item -Recurse -Force $App }

if ($RemoveData) {
    if (Test-Path $Data) { Remove-Item -Recurse -Force $Data }
    Write-Host "Gundil Recorder and its data in $Data were removed."
} else {
    Write-Host "Gundil Recorder was removed. Settings, accounts and recordings are still in $Data."
}
