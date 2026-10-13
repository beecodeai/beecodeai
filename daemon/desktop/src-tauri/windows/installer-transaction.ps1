# 安装器事务中保留的最小 PowerShell，只承担 NSIS 无法等价表达的两件事：
#   1) 按可执行文件绝对路径精确枚举/终止本部署进程树；
#   2) 读取 Scheduled Task 的启用/运行状态并在回滚时恢复。
#
# 为什么不能改用 NSIS 原生命令：
#   - taskkill 只有 /IM（镜像名）与 /FI 过滤器，没有“按可执行文件绝对路径”筛选。同机多
#     部署共用 beecodeai.exe / beecodeai-desktop.exe 两个镜像名（各自在不同安装目录），
#     按镜像名杀会误伤其它部署。精确进程树停止与等待因此保留。
#   - 任务启用状态在 schtasks 文本里是本地化字符串，/XML 输出长度超过 NSIS 变量 1024
#     上限（nsExec::ExecToStack 会被截断），且编码可能是 UTF-16LE；/End 只能判断是否
#     在运行、不能判断启用位。用 Get-ScheduledTask（COM）读取与恢复，语义与重构前完全
#     一致，不依赖本地化文本。
#
# 已迁移到 NSIS 原生的部分（本脚本不再负责）：
#   stage / validate / swap / cleanup 的目录与标记操作、rollback 的目录恢复、
#   stop 的 daemon stop 与 Disable-ScheduledTask、uninstall 的 daemon uninstall /
#   任务删除，全部由 installer.nsi 用 Rename/RMDir/Delete/FileOpen 与
#   schtasks.exe / nsExec 完成。

param(
  [Parameter(Mandatory = $true)][ValidateSet('save-task-state', 'restore-task-state', 'stop-processes', 'uninstall-processes')][string]$Phase,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Deployment
)

$ErrorActionPreference = 'Stop'
# 脚本自身的 CWD 不能落在被 move/删除的目录里。
Set-Location -LiteralPath $env:TEMP

$TaskName = "BeeCodeAI Daemon $Deployment"
$desktop = Join-Path $Root 'beecodeai-desktop.exe'
$daemon = Join-Path $Root 'beecodeai.exe'
$configPath = Join-Path $env:USERPROFILE ".beecodeai-$Deployment\daemon-config.json"
# 记录 stop 前任务原有的启用/运行状态（不是 snapshot，只是失败路径恢复用的小布尔文件）。
$taskStateFile = Join-Path $env:TEMP "beecodeai-task-state-$Deployment.txt"

function Get-Task {
  Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Get-InstallationProcesses {
  $resolved = [IO.Path]::GetFullPath($desktop)
  $daemonPath = [IO.Path]::GetFullPath($daemon)
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $roots = @($all | Where-Object {
    $_.ExecutablePath -and (
      [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $resolved -or
      [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $daemonPath
    )
  } | ForEach-Object { [int]$_.ProcessId })
  $found = @{}
  $queue = [Collections.Generic.Queue[int]]::new()
  foreach ($rootPid in $roots) { $queue.Enqueue($rootPid) }
  while ($queue.Count -gt 0) {
    $currentPid = $queue.Dequeue()
    if ($found.ContainsKey($currentPid)) { continue }
    $found[$currentPid] = $true
    foreach ($child in $all | Where-Object { [int]$_.ParentProcessId -eq $currentPid }) {
      $queue.Enqueue([int]$child.ProcessId)
    }
  }
  return @($all | Where-Object { $found.ContainsKey([int]$_.ProcessId) })
}

function Stop-Desktop {
  $desktopPath = [IO.Path]::GetFullPath($desktop)
  $roots = @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.ExecutablePath -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $desktopPath
      }
  )
  foreach ($root in $roots) {
    $previousErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & "$env:SystemRoot\System32\taskkill.exe" /PID ([int]$root.ProcessId) /T /F 2>$null | Out-Null
    $taskkillExitCode = $LASTEXITCODE
    $ErrorActionPreference = $previousErrorActionPreference
    if ($taskkillExitCode -ne 0) {
      Stop-Process -Id ([int]$root.ProcessId) -Force -ErrorAction SilentlyContinue
    }
  }
  foreach ($process in @(Get-InstallationProcesses | Sort-Object @{Expression = { [int]$_.ParentProcessId }; Descending = $true})) {
    Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
  }
}

function Get-DesktopRunning {
  $desktopPath = [IO.Path]::GetFullPath($desktop)
  return @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.ExecutablePath -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $desktopPath -and
        [string]$_.CommandLine -notmatch '--daemon-host|--worker-host'
      }
  ).Count -gt 0
}

function Wait-DesktopStopped {
  for ($i = 0; $i -lt 60; $i++) {
    if (-not (Get-DesktopRunning)) { return }
    Start-Sleep -Milliseconds 250
  }
  throw 'BeeCodeAI Desktop did not stop within 15 seconds'
}

function Save-TaskState {
  $task = Get-Task
  if ($null -eq $task) {
    Remove-Item -LiteralPath $taskStateFile -Force -ErrorAction SilentlyContinue
    return
  }
  ("{0}|{1}" -f [string][bool]$task.Settings.Enabled, [string]([string]$task.State -eq 'Running')) |
    Set-Content -LiteralPath $taskStateFile -Encoding ASCII
}

function Restore-TaskState {
  $wasEnabled = $null
  $wasRunning = $false
  if (Test-Path -LiteralPath $taskStateFile -PathType Leaf) {
    $parts = (Get-Content -Raw -LiteralPath $taskStateFile).Trim().Split('|')
    $wasEnabled = $parts[0] -eq 'True'
    $wasRunning = $parts.Count -gt 1 -and $parts[1] -eq 'True'
  } elseif (Test-Path -LiteralPath $configPath -PathType Leaf) {
    # 没有记录时按旧安装是否已有配置决定：有配置保持启用。
    $wasEnabled = $true
  }
  if ($null -ne $wasEnabled) {
    if ($wasEnabled) { Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null }
    else { Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null }
  }
  if ($wasRunning) {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 250
      $current = Get-Task
      if ($null -ne $current -and [string]$current.State -eq 'Running') { break }
      if ($i -eq 19) { Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null }
    }
  }
  Remove-Item -LiteralPath $taskStateFile -Force -ErrorAction SilentlyContinue
}

switch ($Phase) {
  'save-task-state' {
    # 必须在停止任务之前记录原有启用/运行状态，失败回滚才能恢复。
    Save-TaskState
  }
  'restore-task-state' {
    # 恢复 stop 前的任务启用/运行状态：失败的升级不应改变旧安装的任务状态。
    Restore-TaskState
  }
  'stop-processes' {
    Stop-Desktop
    Wait-DesktopStopped
    # 兜底：确认安装目录进程树（daemon / desktop 及其子进程）已清空，失败不阻塞覆盖文件。
    for ($i = 0; $i -lt 60; $i++) {
      if (@(Get-InstallationProcesses).Count -eq 0) { break }
      Get-InstallationProcesses | ForEach-Object { Stop-Process -Id ([int]$_.ProcessId) -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 250
    }
  }
  'uninstall-processes' {
    Stop-Desktop
    Wait-DesktopStopped
    for ($i = 0; $i -lt 60; $i++) {
      if (@(Get-InstallationProcesses).Count -eq 0) { break }
      Start-Sleep -Milliseconds 250
      if ($i -eq 59) { throw 'BeeCodeAI installation process tree did not stop within 15 seconds' }
    }
  }
}
