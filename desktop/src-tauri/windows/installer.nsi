!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifndef DAEMON_EXE
  !error "DAEMON_EXE is required"
!endif
!ifndef DESKTOP_EXE
  !error "DESKTOP_EXE is required"
!endif
!ifndef OUTFILE
  !define OUTFILE "BeeCodeAI-Setup.exe"
!endif
!ifndef BUILD_ID
  !error "BUILD_ID is required"
!endif

Name "BeeCodeAI"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\BeeCodeAI"
RequestExecutionLevel user
Unicode True
VIAddVersionKey "ProductName" "BeeCodeAI"
VIAddVersionKey "FileDescription" "BeeCodeAI Desktop"
VIAddVersionKey "LegalCopyright" "BeeCodeAI"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

Function RunTransaction
  Exch $0
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase "$0" -Root "$INSTDIR" -BuildId "${BUILD_ID}"'
  Pop $1
  ${If} $1 != 0
    Abort
  ${EndIf}
FunctionEnd

Section "BeeCodeAI"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "installer-transaction.ps1"
  Push "snapshot"
  Call RunTransaction
  Push "stop"
  Call RunTransaction

  SetOutPath "$INSTDIR"
  File "/oname=beecodeai.exe" "${DAEMON_EXE}"
  File "/oname=beecodeai-desktop.exe" "${DESKTOP_EXE}"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI" '"$INSTDIR\beecodeai-desktop.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "DisplayName" "BeeCodeAI"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "BuildId" "${BUILD_ID}"
  Push "validate"
  Call RunTransaction
  CreateShortCut "$SMPROGRAMS\BeeCodeAI.lnk" "$INSTDIR\beecodeai-desktop.exe"
  ExecShell "open" "$INSTDIR\beecodeai-desktop.exe"
  Push "cleanup"
  Call RunTransaction
SectionEnd

Section "Uninstall"
  SectionIn RO
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$root = [IO.Path]::GetFullPath(''$INSTDIR\beecodeai-desktop.exe''); Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $root } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-ScheduledTask -TaskName ''BeeCodeAI Daemon v6'' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ''BeeCodeAI Daemon v6'' -Confirm:$false -ErrorAction SilentlyContinue"'
  Delete "$SMPROGRAMS\BeeCodeAI.lnk"
  Delete "$INSTDIR\beecodeai.exe"
  Delete "$INSTDIR\beecodeai-desktop.exe"
  Delete "$INSTDIR\uninstall.exe"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI"
  RMDir /r "$INSTDIR\logs"
  RMDir /r "$INSTDIR\.previous"
  RMDir "$INSTDIR"
SectionEnd

Function .onInstFailed
  Push "rollback"
  Call RunTransaction
FunctionEnd
