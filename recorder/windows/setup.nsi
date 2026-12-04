; Gundil Recorder setup for Windows (Gundil-Recorder-Setup.exe).
; Built with NSIS (makensis), on Linux too:
;   makensis -DVERSION=1.0.0 -DOUTFILE=/path/Gundil-Recorder-Setup.exe recorder/windows/setup.nsi
; The portal's Docker image builds it, and serves it to admins (Settings ->
; Recorders -> Windows -> Download Windows installer).
;
; -DBUNDLE=DIR packs ffmpeg.exe, ffmpeg-LICENSE.txt, WinSW-x64.exe and a
; portable Python (DIR/python) from DIR (recorder/windows/fetch-bundled.sh
; DIR gets them), so the PC needs no internet access at all.
;
; What it does: copies the recorder program to a temporary folder and runs
; windows\install.ps1 (the same installer as deploy.sh uses), which installs
; the Windows service, then opens pairing with the portal for 24 hours. The
; last page shows this PC's address to enter in the portal.

Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "FileFunc.nsh"

!ifndef VERSION
  !define VERSION "1.0.0"
!endif
!ifndef OUTFILE
  !define OUTFILE "Gundil-Recorder-Setup.exe"
!endif
!define SRC ".."          ; the recorder folder (this script is in recorder\windows)
!define MUI_ICON "gundil.ico"
!define MUI_UNICON "gundil.ico"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GundilRecorder"
; 64-bit PowerShell from this 32-bit setup (System32 would be redirected).
!define POWERSHELL "$WINDIR\sysnative\WindowsPowerShell\v1.0\powershell.exe"

Name "Gundil Recorder"
OutFile "${OUTFILE}"
RequestExecutionLevel admin
InstallDir "$PROGRAMFILES64\Gundil Recorder"
BrandingText "Gundil Recorder ${VERSION}"
ShowInstDetails show
ShowUninstDetails show
VIProductVersion "1.0.0.0"
VIAddVersionKey "ProductName" "Gundil Recorder"
VIAddVersionKey "FileDescription" "Gundil Recorder setup"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Gundil"

Var IPS
Var PORT
Var PortField

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Gundil Recorder ${VERSION}"
!ifdef BUNDLE
  !define NET_TEXT "Everything it needs comes with this setup (Python, ffmpeg and the service wrapper): no internet access is needed."
!else
  !define NET_TEXT "The PC needs internet access during the installation: Python 3 is installed if missing, and ffmpeg and the service wrapper are downloaded."
!endif
!define MUI_WELCOMEPAGE_TEXT "This installs Gundil Recorder on this PC as the Windows service $\"Gundil Recorder$\". It records the site's cameras to 5-minute MP4 files.$\r$\n$\r$\n${NET_TEXT}$\r$\n$\r$\nRunning this again updates the recorder and keeps its cameras, settings and recordings.$\r$\n$\r$\nAt the end you get this PC's address: add it in the Gundil portal (Settings, Recorders, Windows, Add Windows recorder)."
!insertmacro MUI_PAGE_WELCOME
Page custom PortPage PortLeave
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "Gundil Recorder is running"
!define MUI_FINISHPAGE_TEXT "Now add this PC in the Gundil portal:$\r$\nSettings, Recorders, Windows, Add Windows recorder.$\r$\n$\r$\nThis PC's address (enter it with the port):$\r$\n$IPS$\r$\n$\r$\nPairing with the portal is open for 24 hours. After that, run this setup again to open it again.$\r$\n$\r$\nThe portal must reach this PC on that port (Windows Firewall is opened for it)."
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Gundil Recorder needs 64-bit Windows (Windows 10/11 or Windows Server 2016 or newer)."
    Abort
  ${EndIf}
  SetRegView 64
  ; Port: /PORT=8091 on the command line, else the one used last time, else 8090.
  ReadRegStr $PORT HKLM "${UNINST_KEY}" "Port"
  ${If} $PORT == ""
    StrCpy $PORT "8090"
  ${EndIf}
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/PORT=" $R1
  ${IfNot} ${Errors}
    StrCpy $PORT $R1
  ${EndIf}
FunctionEnd

Function PortPage
  !insertmacro MUI_HEADER_TEXT "Port" "The network port the recorder listens on."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 40u "The recorder's web page and the Gundil portal reach this PC on this port.$\r$\n$\r$\nKeep 8090 unless another program on this PC already uses it; then choose another, for example 8091."
  Pop $0
  ${NSD_CreateLabel} 0 50u 30u 12u "Port:"
  Pop $0
  ${NSD_CreateNumber} 32u 48u 50u 12u "$PORT"
  Pop $PortField
  ${NSD_SetTextLimit} $PortField 5
  nsDialogs::Show
FunctionEnd

Function PortLeave
  ${NSD_GetText} $PortField $PORT
  ${If} $PORT < 1024
  ${OrIf} $PORT > 65535
    MessageBox MB_ICONEXCLAMATION "Choose a port from 1024 to 65535 (8090 unless another program uses it)."
    Abort
  ${EndIf}
FunctionEnd

Section "Gundil Recorder"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\recorder"
  File /r /x __pycache__ /x *.pyc "${SRC}\sprec"
  File /r "${SRC}\bin"
  SetOutPath "$PLUGINSDIR\recorder\windows"
  File "${SRC}\windows\install.ps1"
  File "${SRC}\windows\uninstall.ps1"
  StrCpy $2 ""
!ifdef BUNDLE
  SetOutPath "$PLUGINSDIR\bundle"
  File "${BUNDLE}/ffmpeg.exe"
  File "${BUNDLE}/WinSW-x64.exe"
  File /r "${BUNDLE}/python"
  StrCpy $2 '-FfmpegPath "$PLUGINSDIR\bundle\ffmpeg.exe" -WinswPath "$PLUGINSDIR\bundle\WinSW-x64.exe" -PythonDir "$PLUGINSDIR\bundle\python"'
!endif

  DetailPrint "Installing the service (this can take a few minutes) ..."
  nsExec::ExecToLog '"${POWERSHELL}" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\recorder\windows\install.ps1" -Port $PORT -OpenPairing -IpFile "$PLUGINSDIR\ips.txt" $2'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "The installation did not finish (code $0). See the details in this window: the last lines say why.$\r$\n$\r$\nCommon causes: no internet access, or Python could not be installed (install Python 3 for all users from python.org, then run this setup again)."
    Abort
  ${EndIf}

  StrCpy $IPS "(see the recorder's web page)"
  IfFileExists "$PLUGINSDIR\ips.txt" 0 +4
    FileOpen $1 "$PLUGINSDIR\ips.txt" r
    FileRead $1 $IPS
    FileClose $1
  DetailPrint "This PC's address: $IPS"

  ; Add/Remove Programs entry and uninstaller (install.ps1 created $INSTDIR).
  SetOutPath "$INSTDIR"
  File "/oname=$INSTDIR\uninstall.ps1" "${SRC}\windows\uninstall.ps1"
  File "/oname=$INSTDIR\gundil.ico" "gundil.ico"
!ifdef BUNDLE
  ; ffmpeg is GPLv3: its license goes with it. Source: ffmpeg.org and
  ; github.com/GyanD/codexffmpeg (the build used).
  CreateDirectory "$INSTDIR\licenses"
  File "/oname=$INSTDIR\licenses\ffmpeg-LICENSE.txt" "${BUNDLE}/ffmpeg-LICENSE.txt"
  ; Python's license is in $INSTDIR\python\LICENSE.txt (copied with it).
!endif
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "Gundil Recorder"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Port" "$PORT"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "Gundil"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\gundil.ico"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Uninstall"
  ; Removes the service, the program and the firewall rule. Settings and
  ; recordings in C:\ProgramData\Gundil Recorder are kept.
  nsExec::ExecToLog '"${POWERSHELL}" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\uninstall.ps1"'
  Pop $0
  DeleteRegKey HKLM "${UNINST_KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\uninstall.ps1"
  Delete "$INSTDIR\licenses\ffmpeg-LICENSE.txt"
  RMDir "$INSTDIR\licenses"
  RMDir "$INSTDIR"
SectionEnd
