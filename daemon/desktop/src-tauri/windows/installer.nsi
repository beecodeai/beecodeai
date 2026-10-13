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
  !define OUTFILE "beecodeai-windows-x64-setup.exe"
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

!define TASK_NAME "BeeCodeAI Daemon ${DEPLOYMENT}"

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

; 去掉 $0 末尾的 CR/LF（FileRead / nsExec 输出可能带行尾）。
Function TrimCrlf
  trim_crlf_loop:
    StrLen $1 $0
    ${If} $1 == 0
      Return
    ${EndIf}
    StrCpy $1 $0 1 -1
    ${If} $1 == "$\r"
    ${OrIf} $1 == "$\n"
      StrCpy $0 $0 -1
      Goto trim_crlf_loop
    ${EndIf}
  Return
FunctionEnd

; 任务启用/运行状态由 installer-transaction.ps1 用 Get-ScheduledTask（COM）读取与恢复：
; schtasks 文本是本地化字符串、/XML 输出超过 NSIS 变量上限且编码不定，无法等价表达。
; 这里只保留不依赖读取的任务禁用，供 stop 阶段使用。
Function DisableScheduledTask
  nsExec::ExecToStack '"schtasks.exe" /Change /TN "${TASK_NAME}" /DISABLE'
  Pop $1
  Pop $0
FunctionEnd

; 停止/卸载统一委托已安装的 daemon CLI；仅在二进制与部署标记都在时执行。
; 停止失败不抛错：旧 daemon 停不掉不能阻止覆盖文件，后续由进程树兜底。
; 安装与卸载各需要一份（卸载区只能 Call un.* 函数），函数体用宏单源。
!macro StopDaemonViaCliBody
  ${IfNot} ${FileExists} "$INSTDIR\beecodeai.exe"
    Return
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\deployment"
    Return
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", t "${DEPLOYMENT}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", t "1")'
  nsExec::ExecToLog '"$INSTDIR\beecodeai.exe" daemon stop'
  Pop $0
  ${If} $0 != 0
    DetailPrint "BeeCodeAI daemon stop exited with code $0; 继续用进程树兜底"
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", i 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", i 0)'
!macroend

Function StopDaemonViaCli
  !insertmacro StopDaemonViaCliBody
FunctionEnd

Function un.StopDaemonViaCli
  !insertmacro StopDaemonViaCliBody
FunctionEnd

; 失败注入：与重构前一致，BEECODEAI_INSTALL_FAIL_PHASE 命中当前阶段即让安装失败。
; 调用约定：Push "<phase>" 后 Call；函数从栈取参数并恢复调用方的 $0。
Function InjectFailureFor
  Exch $0
  ReadEnvStr $1 "BEECODEAI_INSTALL_FAIL_PHASE"
  ${If} $1 == $0
    StrCpy $installFailure "Acceptance failure injection for phase $0"
    DetailPrint "$installFailure"
    Pop $0
    Abort
  ${EndIf}
  Pop $0
FunctionEnd

; stop：记录任务状态 -> 委托 daemon CLI 停止 -> 禁用任务 -> 精确停止本部署进程树。
Function TransactionStop
  Push "stop"
  Call InjectFailureFor
  ; 任务启用/运行状态读取保留最小 PowerShell（schtasks 文本本地化、/XML 超长且编码不定）。
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase save-task-state -Root "$INSTDIR" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    StrCpy $installFailure "save-task-state exited with code $0"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  Call StopDaemonViaCli
  Call DisableScheduledTask
  ; 进程精确终止保留最小 PowerShell（taskkill 无法按可执行文件绝对路径筛选，
  ; 按镜像名会误伤同机其它部署）；其余 stop 逻辑已全部原生。
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase stop-processes -Root "$INSTDIR" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    StrCpy $installFailure "stop-processes exited with code $0"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
FunctionEnd

; stage：跨部署守卫 + 幂等清理 + 建暂存目录，全部原生。
Function TransactionStage
  Push "stage"
  Call InjectFailureFor
  ${If} ${FileExists} "$INSTDIR\deployment"
    FileOpen $1 "$INSTDIR\deployment" r
    FileRead $1 $0
    FileClose $1
    Call TrimCrlf
    ${If} $0 != ""
    ${AndIf} $0 != "${DEPLOYMENT}"
      FileOpen $2 "$INSTDIR\.deployment-conflict-$0" w
      FileWrite $2 "True"
      FileClose $2
      StrCpy $installFailure "安装目录 $INSTDIR 已属于部署 $0，不能用部署 ${DEPLOYMENT} 覆盖同一目录"
      Call ShowDeploymentConflict
      Abort
    ${EndIf}
  ${EndIf}
  Delete "$INSTDIR\.deployment-conflict-*"
  RMDir /r "$INSTDIR.staging"
  RMDir /r "$INSTDIR.old"
  CreateDirectory "$INSTDIR.staging"
FunctionEnd

; validate：swap 前校验暂存二进制，失败根本不碰旧目录。
Function TransactionValidate
  Push "validate"
  Call InjectFailureFor
  ${IfNot} ${FileExists} "$INSTDIR.staging\beecodeai.exe"
    StrCpy $installFailure "Staged daemon executable is missing"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR.staging\beecodeai-desktop.exe"
    StrCpy $installFailure "Staged desktop executable is missing"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  StrCmp "${BUILD_ID}" "" validate_done
  nsExec::ExecToStack '"$INSTDIR.staging\beecodeai.exe" --version'
  Pop $1
  Pop $0
  Call TrimCrlf
  ${If} $0 != "${BUILD_ID}"
    StrCpy $installFailure "Staged daemon Build ID mismatch: $0"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  ; Desktop 是 Windows GUI 子系统，安装器启动它拿不到 stdout；直接在内嵌 build marker 里找。
  nsExec::ExecToStack '"$SYSDIR\findstr.exe" /M /C:"${BUILD_ID}" "$INSTDIR.staging\beecodeai-desktop.exe"'
  Pop $1
  Pop $0
  ${If} $1 != 0
    StrCpy $installFailure "Staged Desktop Build ID mismatch"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
validate_done:
FunctionEnd

; swap：同卷整目录两次 rename（旧 -> .old，暂存 -> 固定目录），失败把 .old 改回。
Function TransactionSwap
  Push "swap"
  Call InjectFailureFor
  ${IfNot} ${FileExists} "$INSTDIR.staging\beecodeai.exe"
    StrCpy $installFailure "Staging directory is missing"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    RMDir /r "$INSTDIR.old"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    StrCpy $installFailure "Previous installation directory could not be cleared"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  StrCpy $R0 "0"
  ${If} ${FileExists} "$INSTDIR\*.*"
    StrCpy $R0 "1"
    ClearErrors
    Rename "$INSTDIR" "$INSTDIR.old"
    ${If} ${Errors}
      StrCpy $installFailure "Could not move installation directory to $INSTDIR.old"
      DetailPrint "$installFailure"
      Abort
    ${EndIf}
  ${EndIf}
  ClearErrors
  Rename "$INSTDIR.staging" "$INSTDIR"
  ${If} ${Errors}
    ${If} $R0 == "1"
      RMDir /r "$INSTDIR"
      ClearErrors
      Rename "$INSTDIR.old" "$INSTDIR"
    ${EndIf}
    StrCpy $installFailure "Could not move staging directory into place"
    DetailPrint "$installFailure"
    Abort
  ${EndIf}
  ; 保留旧安装日志，升级不丢。
  ${If} ${FileExists} "$INSTDIR.old\logs\*.*"
    ${IfNot} ${FileExists} "$INSTDIR\logs\*.*"
      Rename "$INSTDIR.old\logs" "$INSTDIR\logs"
    ${EndIf}
  ${EndIf}
  ; 安装器直接写部署标记，不依赖后面的 daemon install 成功；内容为纯代号、无 BOM、无多余换行。
  ClearErrors
  FileOpen $1 "$INSTDIR\deployment" w
  IfErrors 0 deployment_marker_opened
    DetailPrint "deployment marker write failed"
    Goto deployment_marker_done
  deployment_marker_opened:
  FileWrite $1 "${DEPLOYMENT}"
  IfErrors 0 deployment_marker_written
    DetailPrint "deployment marker write failed"
  deployment_marker_written:
  FileClose $1
  deployment_marker_done:
FunctionEnd

; cleanup：提交后尽量删除旧目录/暂存目录；删不掉（被杀软/句柄占用）不算安装失败。
Function TransactionCleanup
  ReadEnvStr $0 "BEECODEAI_INSTALL_FAIL_PHASE"
  ${If} $0 == "cleanup"
    DetailPrint "post-commit cleanup skipped: acceptance failure injection for phase cleanup"
    Return
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    RMDir /r "$INSTDIR.old"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.staging\*.*"
    RMDir /r "$INSTDIR.staging"
  ${EndIf}
  ${If} ${FileExists} "$TEMP\beecodeai-task-state-${DEPLOYMENT}.txt"
    Delete "$TEMP\beecodeai-task-state-${DEPLOYMENT}.txt"
  ${EndIf}
FunctionEnd

; rollback：swap 已发生则恢复旧目录，未发生则只清暂存；随后恢复任务状态。
Function RunRollback
  SetOutPath "$PLUGINSDIR"
  ReadEnvStr $0 "BEECODEAI_INSTALL_FAIL_PHASE"
  ${If} $0 == "rollback"
    DetailPrint "rollback failure: acceptance failure injection for phase rollback"
    MessageBox MB_ICONSTOP "$installFailure rollback failure: acceptance failure injection for phase rollback" /SD IDOK
    Return
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    RMDir /r "$INSTDIR"
    ClearErrors
    Rename "$INSTDIR.old" "$INSTDIR"
    ${If} ${Errors}
      DetailPrint "rollback failure: could not restore $INSTDIR.old"
      MessageBox MB_ICONSTOP "$installFailure rollback failure: could not restore previous installation" /SD IDOK
      Return
    ${EndIf}
  ${ElseIf} ${FileExists} "$INSTDIR.staging\*.*"
    RMDir /r "$INSTDIR.staging"
  ${EndIf}
  ; 恢复 stop 前的任务启用/运行状态：失败的升级不应改变旧安装的任务状态。
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-transaction.ps1" -Phase restore-task-state -Root "$INSTDIR" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "restore-task-state exited with code $0"
  ${EndIf}
  RMDir /r "$INSTDIR.old"
FunctionEnd

Function RunDaemonInstall
  ; 安装与运行分离：只落文件、写配置、注册 Scheduled Task，不启动服务；
  ; 启动由桌面端（已配置时）或显式 daemon start 负责。
  ; 失败不 abort：文件与任务应尽量就位；失败输出落到 %TEMP% 安装日志，错误可诊断，
  ; 而不是回滚整个安装。NSIS 的 nsExec 按 ANSI 解码子进程输出，CLI 用 ASCII 错误前缀避免乱码。
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", t "1")'
  ${If} $installConfigProvided == 1
    nsExec::ExecToStack '"$INSTDIR\beecodeai.exe" daemon install --deployment "${DEPLOYMENT}" --no-start --config "$installConfig"'
  ${Else}
    nsExec::ExecToStack '"$INSTDIR\beecodeai.exe" daemon install --deployment "${DEPLOYMENT}" --no-start'
  ${EndIf}
  Pop $0 ; 返回码
  Pop $1 ; 子进程输出
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ASCII_OUTPUT", i 0)'
  ${If} $0 != 0
    FileOpen $2 "$TEMP\beecodeai-install-${BUILD_ID}.log" a
    FileWrite $2 "daemon install failed with code $0$\r$\n$1$\r$\n"
    FileClose $2
    DetailPrint "daemon install failed with code $0（文件与计划任务已就位，详见 %TEMP%\beecodeai-install-${BUILD_ID}.log）"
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

; 卸载：先停本部署进程树，再委托 daemon CLI 卸载（或直接删除任务），最后清理目录。
; 卸载区只能 Call un.* 函数，因此本体是 un. 函数。
Function un.UninstallDaemonAndProcesses
  Call un.StopDaemonViaCli
  nsExec::ExecToLog '"powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer-transaction.ps1" -Phase uninstall-processes -Root "$INSTDIR" -Deployment "${DEPLOYMENT}"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "艺爪编程仍在运行，卸载已取消。请先关闭艺爪编程后重试。" /SD IDOK
    Abort
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", t "${DEPLOYMENT}")'
  ${If} ${FileExists} "$INSTDIR\beecodeai.exe"
    nsExec::ExecToStack '"$INSTDIR\beecodeai.exe" daemon uninstall'
    Pop $0
    Pop $1
    ${If} $0 != 0
      System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", i 0)'
      MessageBox MB_ICONSTOP "艺爪编程仍在运行，卸载已取消。请先关闭艺爪编程后重试。" /SD IDOK
      Abort
    ${EndIf}
  ${Else}
    nsExec::ExecToStack '"schtasks.exe" /Delete /TN "${TASK_NAME}" /F'
    Pop $0
    Pop $1
    nsExec::ExecToStack '"schtasks.exe" /Query /TN "${TASK_NAME}"'
    Pop $0
    Pop $1
    ${If} $0 == 0
      System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", i 0)'
      MessageBox MB_ICONSTOP "艺爪编程仍在运行，卸载已取消。请先关闭艺爪编程后重试。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "BEECODEAI_ENV", i 0)'
  ${If} ${FileExists} "$INSTDIR.staging\*.*"
    RMDir /r "$INSTDIR.staging"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.old\*.*"
    RMDir /r "$INSTDIR.old"
  ${EndIf}
FunctionEnd

Section "艺爪编程"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "installer-transaction.ps1"
  ; 1) 停旧 daemon / 旧桌面端 UI；脚本从 PLUGINSDIR 运行，不碰安装目录。
  Call TransactionStop

  Call CheckWebView2

  ; 2) 幂等清理并准备暂存目录。
  Call TransactionStage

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
  ; SetOutPath 会改变安装器进程的当前目录；不重置的话子进程会继承
  ; $INSTDIR.staging 作为 CWD，导致 swap 时该目录被占用、无法 rename。
  SetOutPath "$PLUGINSDIR"
  ; 4) swap 前先校验暂存二进制；校验不过就中止，旧目录根本不动。
  Call TransactionValidate

  ; 5) 整目录 rename 切换：旧目录 -> .old，暂存目录 -> 固定目录。
  Call TransactionSwap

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
  Call TransactionCleanup
SectionEnd

Section "Uninstall"
  SectionIn RO
  ReadEnvStr $0 "BEECODEAI_INSTALL_FAIL_PHASE"
  ${If} $0 == "uninstall"
    MessageBox MB_ICONSTOP "艺爪编程仍在运行，卸载已取消。请先关闭艺爪编程后重试。" /SD IDOK
    Abort
  ${EndIf}
  Call un.UninstallDaemonAndProcesses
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
  ${If} $installFailure != ""
    FileOpen $0 "$TEMP\beecodeai-install-${BUILD_ID}.log" a
    FileWrite $0 "$installFailure$\r$\n"
    FileClose $0
  ${EndIf}
  ; rollback 幂等：swap 已发生则恢复旧目录，未发生则只清暂存目录。
  Call RunRollback
FunctionEnd
