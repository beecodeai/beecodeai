!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!ifndef DAEMON_EXE
  !error "DAEMON_EXE is required"
!endif
!ifndef DESKTOP_EXE
  !error "DESKTOP_EXE is required"
!endif
!ifndef WEBVIEW2_LOADER_DLL
  !error "WEBVIEW2_LOADER_DLL is required"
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
; Firewall rules for the daemon's inbound callback require an elevated
; installer. Keep the application itself per-user under %LOCALAPPDATA%.
RequestExecutionLevel admin
Unicode True
Var installFailure
Var snapshotReady
Var installParameters
Var installConfig
Var installConfigProvided
VIProductVersion "0.1.0.0"
VIFileVersion "0.1.0.0"
VIAddVersionKey "ProductName" "BeeCodeAI"
VIAddVersionKey "FileDescription" "BeeCodeAI Desktop"
VIAddVersionKey "FileVersion" "0.1.0.0"
VIAddVersionKey "ProductVersion" "0.1.0.0"
VIAddVersionKey "LegalCopyright" "BeeCodeAI"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  StrCpy $installConfig ""
  StrCpy $installConfigProvided 0
  ${GetParameters} $installParameters
  StrCpy $installParameters " $installParameters"
  ClearErrors
  ${GetOptions} $installParameters " --config " $installConfig
  ${IfNot} ${Errors}
    StrCpy $installConfigProvided 1
    ${If} $installConfig == ""
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

Function RunTransaction
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $2 $0
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase "$0" -Root "$INSTDIR" -BuildId "${BUILD_ID}"'
  Pop $3
  ${If} $3 != 0
    StrCpy $installFailure "original install failure: phase $2 exited with code $3"
    DetailPrint "$installFailure"
  ${EndIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  ${If} $installFailure != ""
    Abort
  ${EndIf}
FunctionEnd

Function RunRollback
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase rollback -Root "$INSTDIR" -BuildId "${BUILD_ID}"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "rollback failure: phase rollback exited with code $0"
    MessageBox MB_ICONSTOP "$installFailure rollback failure: phase rollback exited with code $0"
  ${EndIf}
FunctionEnd

Function RunCommittedCleanup
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase cleanup -Root "$INSTDIR" -BuildId "${BUILD_ID}"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "post-commit cleanup failed: phase cleanup exited with code $0"
  ${EndIf}
FunctionEnd

Function RunConfigure
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase configure -Root "$INSTDIR" -BuildId "${BUILD_ID}" -DaemonInstallConfig "$installConfig"'
  Pop $0
  ${If} $0 != 0
    StrCpy $installFailure "daemon configuration failed with code $0"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
FunctionEnd

Function CheckWebView2
  ClearErrors
  ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
    ReadRegStr $0 HKLM "Software\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
    MessageBox MB_ICONSTOP "BeeCodeAI 需要 Microsoft Edge WebView2 Runtime。请先安装 WebView2 后重试。"
    Abort
  ${EndIf}
FunctionEnd

Section "BeeCodeAI"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "installer-transaction.ps1"
  Push "snapshot"
  Call RunTransaction
  StrCpy $snapshotReady 1
  Push "stop"
  Call RunTransaction

  Call CheckWebView2

  SetOutPath "$INSTDIR"
  ClearErrors
  File "installer-transaction.ps1"
  File "/oname=beecodeai.exe" "${DAEMON_EXE}"
  File "/oname=beecodeai-desktop.exe" "${DESKTOP_EXE}"
  File "/oname=WebView2Loader.dll" "${WEBVIEW2_LOADER_DLL}"
  IfErrors 0 files_written
    StrCpy $installFailure "File write failed"
    Abort
files_written:
  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors 0 uninstaller_written
    StrCpy $installFailure "WriteUninstaller failed"
    Abort
uninstaller_written:
  Push "register"
  Call RunTransaction
  ${If} $installConfigProvided == 1
    Call RunConfigure
  ${EndIf}
  ClearErrors
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI" '"$INSTDIR\beecodeai-desktop.exe"'
  IfErrors 0 run_registered
    StrCpy $installFailure "WriteRegStr failed for Run entry"
    Abort
run_registered:
  ClearErrors
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "DisplayName" "BeeCodeAI"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI" "BuildId" "${BUILD_ID}"
  IfErrors 0 arp_registered
    StrCpy $installFailure "WriteRegStr failed for ARP entry"
    Abort
arp_registered:
  Push "validate"
  Call RunTransaction
  ClearErrors
  CreateShortCut "$SMPROGRAMS\BeeCodeAI.lnk" "$INSTDIR\beecodeai-desktop.exe"
  IfErrors 0 shortcut_written
    StrCpy $installFailure "CreateShortCut failed"
    Abort
shortcut_written:
  IfSilent silent_launch interactive_launch
interactive_launch:
  Push "launch"
  Call RunTransaction
  Goto launch_complete
silent_launch:
  Push "launch-silent"
  Call RunTransaction
launch_complete:
  Call RunCommittedCleanup
SectionEnd

Section "Uninstall"
  SectionIn RO
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase uninstall -Root "$INSTDIR"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "BeeCodeAI 仍在运行，卸载已取消。请先关闭 BeeCodeAI 后重试。"
    Abort
  ${EndIf}
  Delete "$SMPROGRAMS\BeeCodeAI.lnk"
  Delete "$INSTDIR\beecodeai.exe"
  Delete "$INSTDIR\beecodeai-desktop.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  RMDir /r "$INSTDIR\logs"
  RMDir /r "$INSTDIR\.previous"
  RMDir /r "$INSTDIR\.previous.staging"
  RMDir /r "$INSTDIR\.previous.old"
  IfErrors 0 files_deleted
    MessageBox MB_ICONSTOP "BeeCodeAI 文件仍被占用，卸载失败。请关闭相关进程后重试。"
    Abort
files_deleted:
  Delete "$INSTDIR\installer-transaction.ps1"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  IfErrors 0 uninstall_complete
    MessageBox MB_ICONSTOP "BeeCodeAI 安装目录仍有文件，卸载失败。请关闭相关进程后重试。"
    Abort
uninstall_complete:
SectionEnd

Function .onInstFailed
  ${If} $snapshotReady == 1
    Call RunRollback
  ${Else}
    DetailPrint "snapshot was not committed; rollback skipped"
  ${EndIf}
FunctionEnd
