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
  !define OUTFILE "艺爪编程安装程序.exe"
!endif
!ifndef BUILD_ID
  !error "BUILD_ID is required"
!endif
!ifndef DEPLOYMENT
  !error "DEPLOYMENT is required"
!endif

Name "艺爪编程 ${DEPLOYMENT}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\BeeCodeAI-${DEPLOYMENT}"
; Daemon 只监听 loopback 并经反向隧道出站，安装器不需要任何入站防火墙规则；
; 全部安装动作（程序文件、HKCU Run/ARP、快捷方式、用户上下文注册 Scheduled Task）
; 都在当前用户态完成，不需要管理员；显式声明 user，确保不触发 UAC。
RequestExecutionLevel user
Unicode True
Var installFailure
Var installParameters
Var installConfig
Var installConfigProvided
VIProductVersion "0.1.0.0"
VIFileVersion "0.1.0.0"
VIAddVersionKey "ProductName" "艺爪编程 ${DEPLOYMENT}"
VIAddVersionKey "FileDescription" "艺爪编程 ${DEPLOYMENT} Desktop"
VIAddVersionKey "FileVersion" "0.1.0.0"
VIAddVersionKey "ProductVersion" "0.1.0.0"
VIAddVersionKey "LegalCopyright" "艺爪编程"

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

Function ShowDeploymentConflict
  FindFirst $0 $1 "$INSTDIR\.deployment-conflict-*"
  ${If} $1 != ""
    StrCpy $3 "$INSTDIR\.deployment-conflict-"
    StrLen $4 $3
    StrCpy $2 $1 "" $4
    MessageBox MB_ICONSTOP "该安装目录已属于部署代号 $2，不能用当前代号覆盖。请先卸载该部署，或选择其他安装目录。" /SD IDOK
    FindClose $0
    Delete "$INSTDIR\.deployment-conflict-*"
  ${Else}
    FindClose $0
  ${EndIf}
FunctionEnd

Function RunTransaction
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $2 $0
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase "$0" -Root "$INSTDIR" -BuildId "${BUILD_ID}" -Deployment "${DEPLOYMENT}"'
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
    Call ShowDeploymentConflict
    Abort
  ${EndIf}
FunctionEnd

Function RunRollback
  ; 失败可能发生在解压 staging 之后；先释放安装器 CWD，rollback 才能删掉 staging。
  SetOutPath "$PLUGINSDIR"
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase rollback -Root "$INSTDIR" -BuildId "${BUILD_ID}" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "rollback failure: phase rollback exited with code $0"
    MessageBox MB_ICONSTOP "$installFailure rollback failure: phase rollback exited with code $0" /SD IDOK
  ${EndIf}
FunctionEnd

Function RunCommittedCleanup
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase cleanup -Root "$INSTDIR" -BuildId "${BUILD_ID}" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "post-commit cleanup failed: phase cleanup exited with code $0"
  ${EndIf}
FunctionEnd

Function RunDaemonInstall
  ; 安装与运行分离：只落文件、写配置、注册 Scheduled Task，不启动服务；
  ; 启动由桌面端（已配置时）或显式 daemon start 负责。
  ; 失败不 abort：文件与任务应尽量就位，错误可见可诊断，而不是回滚整个安装。
  ; NSIS 的 nsExec 按 ANSI 解码子进程输出，让 CLI 用 ASCII 错误前缀避免乱码。
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", t "1")'
  ${If} $installConfigProvided == 1
    nsExec::ExecToLog '"$INSTDIR\beecodeai.exe" daemon install --deployment "${DEPLOYMENT}" --no-start --config "$installConfig"'
  ${Else}
    nsExec::ExecToLog '"$INSTDIR\beecodeai.exe" daemon install --deployment "${DEPLOYMENT}" --no-start'
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", i 0)'
  Pop $0
  ${If} $0 != 0
    DetailPrint "daemon install failed with code $0（文件与计划任务已就位，请在桌面端重试配置）"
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
    MessageBox MB_ICONSTOP "艺爪编程需要 Microsoft Edge WebView2 Runtime。请先安装 WebView2 后重试。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section "艺爪编程"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "installer-transaction.ps1"
  ; 1) 停旧 daemon / 旧桌面端 UI；脚本从 PLUGINSDIR 运行，不碰安装目录。
  Push "stop"
  Call RunTransaction

  Call CheckWebView2

  ; 2) 幂等清理并准备暂存目录。
  Push "stage"
  Call RunTransaction

  ; 3) 解压新文件到同卷暂存目录，完全不动正在运行的旧安装。
  SetOutPath "$INSTDIR.staging"
  ClearErrors
  File "installer-transaction.ps1"
  File "/oname=beecodeai.exe" "${DAEMON_EXE}"
  File "/oname=beecodeai-desktop.exe" "${DESKTOP_EXE}"
  File "/oname=WebView2Loader.dll" "${WEBVIEW2_LOADER_DLL}"
  IfErrors 0 staged
    StrCpy $installFailure "File write to staging failed"
    Abort
staged:
  ; SetOutPath 会改变安装器进程的当前目录；不重置的话子 PowerShell 会继承
  ; $INSTDIR.staging 作为 CWD，导致 swap 时该目录被占用、无法 rename。
  SetOutPath "$PLUGINSDIR"
  ; 4) swap 前先校验暂存二进制；校验不过就中止，旧目录根本不动。
  Push "validate"
  Call RunTransaction

  ; 5) 整目录 rename 切换：旧目录 -> .old，暂存目录 -> 固定目录。
  Push "swap"
  Call RunTransaction

  ; 6) 写卸载器并注册（安装阶段不启动服务）。
  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors 0 uninstaller_written
    StrCpy $installFailure "WriteUninstaller failed"
    Abort
uninstaller_written:
  Call RunDaemonInstall
  ClearErrors
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI ${DEPLOYMENT}" '"$INSTDIR\beecodeai-desktop.exe"'
  IfErrors 0 run_registered
    StrCpy $installFailure "WriteRegStr failed for Run entry"
    Abort
run_registered:
  ClearErrors
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI ${DEPLOYMENT}" "DisplayName" "艺爪编程 ${DEPLOYMENT}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI ${DEPLOYMENT}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI ${DEPLOYMENT}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI ${DEPLOYMENT}" "BuildId" "${BUILD_ID}"
  IfErrors 0 arp_registered
    StrCpy $installFailure "WriteRegStr failed for ARP entry"
    Abort
arp_registered:
  ClearErrors
  Delete "$SMPROGRAMS\BeeCodeAI ${DEPLOYMENT}.lnk"
  CreateShortCut "$SMPROGRAMS\艺爪编程 ${DEPLOYMENT}.lnk" "$INSTDIR\beecodeai-desktop.exe"
  IfErrors 0 shortcut_written
    StrCpy $installFailure "CreateShortCut failed"
    Abort
shortcut_written:
  IfSilent launch_complete interactive_launch
interactive_launch:
  Exec '"$INSTDIR\beecodeai-desktop.exe"'
launch_complete:
  Call RunCommittedCleanup
SectionEnd

Section "Uninstall"
  SectionIn RO
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase uninstall -Root "$INSTDIR" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "艺爪编程仍在运行，卸载已取消。请先关闭艺爪编程后重试。" /SD IDOK
    Abort
  ${EndIf}
  Delete "$SMPROGRAMS\艺爪编程 ${DEPLOYMENT}.lnk"
  Delete "$SMPROGRAMS\BeeCodeAI ${DEPLOYMENT}.lnk"
  Delete "$INSTDIR\beecodeai.exe"
  Delete "$INSTDIR\beecodeai-desktop.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  RMDir /r "$INSTDIR\logs"
  RMDir /r "$INSTDIR.staging"
  RMDir /r "$INSTDIR.old"
  IfErrors 0 files_deleted
    MessageBox MB_ICONSTOP "艺爪编程文件仍被占用，卸载失败。请关闭相关进程后重试。" /SD IDOK
    Abort
files_deleted:
  Delete "$INSTDIR\installer-transaction.ps1"
  Delete "$INSTDIR\deployment"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BeeCodeAI ${DEPLOYMENT}"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI ${DEPLOYMENT}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  IfErrors 0 uninstall_complete
    MessageBox MB_ICONSTOP "艺爪编程安装目录仍有文件，卸载失败。请关闭相关进程后重试。" /SD IDOK
    Abort
uninstall_complete:
SectionEnd

Function .onInstFailed
  ; rollback 幂等：swap 已发生则恢复旧目录，未发生则只清暂存目录。
  Call RunRollback
FunctionEnd
