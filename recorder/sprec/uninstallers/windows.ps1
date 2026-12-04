<#
Removes Gundil Recorder from Windows. Started (as SYSTEM, from a copy in
the Windows temp folder, through a one-time scheduled task) by the service
for an uninstall from the portal. -RemoveData also deletes
C:\ProgramData\Gundil Recorder (settings, accounts, default recordings).
#>
param([switch]$RemoveData)
$ErrorActionPreference = "Continue"
Start-Sleep -Seconds 3
$App    = Join-Path $env:ProgramFiles "Gundil Recorder"
$Data   = Join-Path $env:ProgramData "Gundil Recorder"
$SvcId  = "GundilRecorder"
$SvcExe = Join-Path $App "gundilnvr-recorder-service.exe"
$svc = Get-Service -Name $SvcId -ErrorAction SilentlyContinue
if ($svc) {
    if ($svc.Status -ne "Stopped") { Stop-Service -Name $SvcId -Force -ErrorAction SilentlyContinue; try { (Get-Service $SvcId).WaitForStatus("Stopped", "00:00:30") } catch {} }
    if (Test-Path $SvcExe) { & $SvcExe uninstall | Out-Null } else { sc.exe delete $SvcId | Out-Null }
}
# Anything still running from the program folder.
$appDir = $App.TrimEnd("\") + "\"
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase)
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-NetFirewallRule -DisplayName "Gundil Recorder (TCP *" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
$newPath = (($machinePath -split ";") | Where-Object { $_ -and $_ -ne $App }) -join ";"
if ($newPath -ne $machinePath) { [Environment]::SetEnvironmentVariable("Path", $newPath, "Machine") }
Remove-Item -Path "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\GundilRecorder" -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path $App) { Remove-Item -Recurse -Force $App -ErrorAction SilentlyContinue }
if ($RemoveData -and (Test-Path $Data)) { Remove-Item -Recurse -Force $Data -ErrorAction SilentlyContinue }
schtasks.exe /Delete /TN "GundilRecorderUninstall" /F | Out-Null
Remove-Item -Force $MyInvocation.MyCommand.Path -ErrorAction SilentlyContinue
