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
  Push "register"
  Call RunTransaction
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
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$root = [IO.Path]::GetFullPath(''$INSTDIR\beecodeai-desktop.exe''); $task = ''BeeCodeAI Daemon v6''; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $root } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }; Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue; for ($i = 0; $i -lt 60; $i++) { $current = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue; if ($null -eq $current -or [string]$current.State -ne ''Running'') { break }; Start-Sleep -Milliseconds 250 }; $remaining = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $root }); if ($remaining.Count -gt 0) { exit 1 }; Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue; if ($null -ne (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) { exit 1 }"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "BeeCodeAI 仍在运行，卸载已取消。请先关闭 BeeCodeAI 后重试。"
    Abort
  ${EndIf}
  Delete "$SMPROGRAMS\BeeCodeAI.lnk"
  Delete "$INSTDIR\beecodeai.exe"
  Delete "$INSTDIR\beecodeai-desktop.exe"
  Delete "$INSTDIR\uninstall.exe"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI"
  RMDir /r "$INSTDIR\logs"
  RMDir /r "$INSTDIR\.previous"
  IfErrors 0 +2
    Abort
  RMDir "$INSTDIR"
SectionEnd

Function .onInstFailed
  Push "rollback"
  Call RunTransaction
FunctionEnd
