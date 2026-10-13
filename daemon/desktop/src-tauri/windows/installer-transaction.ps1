param(
  [Parameter(Mandatory = $true)][ValidateSet('stage', 'stop', 'validate', 'swap', 'cleanup', 'rollback', 'uninstall')][string]$Phase,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Deployment,
  [string]$BuildId = ''
)

$ErrorActionPreference = 'Stop'
# 脚本自身的 CWD 不能落在被 move/删除的目录里（NSIS 可能从 staging 启动它）。
Set-Location -LiteralPath $env:TEMP
if ($env:BEECODEAI_INSTALL_FAIL_PHASE -and $env:BEECODEAI_INSTALL_FAIL_PHASE -eq $Phase) {
  throw "Acceptance failure injection for phase $Phase"
}

$TaskName = "BeeCodeAI Daemon $Deployment"
# 固定安装目录 + 同卷暂存目录；切换时旧目录临时改名为 .old，成功即删，不保留历史版本。
$staging = $Root + '.staging'
$old = $Root + '.old'
$daemon = Join-Path $Root 'beecodeai.exe'
$desktop = Join-Path $Root 'beecodeai-desktop.exe'
$deploymentMarker = Join-Path $Root 'deployment'
$dataRoot = Join-Path $env:USERPROFILE ".beecodeai-$Deployment"
$configPath = Join-Path $dataRoot 'daemon-config.json'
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

function Stop-DaemonViaCli {
  # 停止/卸载统一委托已安装的 daemon CLI；仅在二进制与部署标记都在时执行。
  # 停止失败不抛错：旧 daemon 停不掉不能阻止覆盖文件，后续由 Stop-Desktop / 进程树强杀兜底。
  if (-not (Test-Path -LiteralPath $daemon -PathType Leaf)) { return }
  if (-not (Test-Path -LiteralPath $deploymentMarker -PathType Leaf)) { return }
  $previousEnvironment = $env:BEECODEAI_ENV
  $previousAsciiOutput = $env:BEECODEAI_ASCII_OUTPUT
  $previousErrorActionPreference = $ErrorActionPreference
  try {
    $env:BEECODEAI_ENV = $Deployment
    # CLI 的 UTF-8 中文错误在 nsExec/ANSI 下会乱码，停止阶段让前缀走 ASCII。
    $env:BEECODEAI_ASCII_OUTPUT = '1'
    $ErrorActionPreference = 'Continue'
    & $daemon daemon stop
    $stopExitCode = $LASTEXITCODE
    if ($stopExitCode -ne 0) { Write-Warning "BeeCodeAI daemon stop exited with code $stopExitCode; 继续用进程树兜底" }
  } finally {
    $ErrorActionPreference = $previousErrorActionPreference
    if ($null -eq $previousEnvironment) { Remove-Item Env:BEECODEAI_ENV -ErrorAction SilentlyContinue }
    else { $env:BEECODEAI_ENV = $previousEnvironment }
    if ($null -eq $previousAsciiOutput) { Remove-Item Env:BEECODEAI_ASCII_OUTPUT -ErrorAction SilentlyContinue }
    else { $env:BEECODEAI_ASCII_OUTPUT = $previousAsciiOutput }
  }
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

try {
switch ($Phase) {
  'stage' {
    # 一个安装目录只属于一个部署代号：在写任何暂存之前拒绝跨代号覆盖。
    if (Test-Path -LiteralPath $deploymentMarker -PathType Leaf) {
      $existingDeployment = (Get-Content -Raw -LiteralPath $deploymentMarker).Trim()
      if ($existingDeployment -and ($existingDeployment -ne $Deployment)) {
        Set-Content -LiteralPath (Join-Path $Root ('.deployment-conflict-' + $existingDeployment)) -Value 'True' -Encoding ASCII
        throw "安装目录 $Root 已属于部署 $existingDeployment，不能用部署 $Deployment 覆盖同一目录"
      }
    }
    Get-ChildItem -LiteralPath $Root -Filter '.deployment-conflict-*' -Force -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    # 幂等：清掉上次失败留下的暂存目录与旧目录。
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
  }
  'stop' {
    # 必须在停止任务之前记录原有启用/运行状态，失败回滚才能恢复。
    Save-TaskState
    Stop-DaemonViaCli
    Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
    Stop-Desktop
    Wait-DesktopStopped
    # 兜底：确认安装目录进程树（daemon / desktop 及其子进程）已清空。
    for ($i = 0; $i -lt 60; $i++) {
      if (@(Get-InstallationProcesses).Count -eq 0) { break }
      Get-InstallationProcesses | ForEach-Object { Stop-Process -Id ([int]$_.ProcessId) -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 250
    }
  }
  'validate' {
    # 在 swap 之前校验暂存二进制；校验不过就直接中止，根本不碰旧目录。
    $stagedDaemon = Join-Path $staging 'beecodeai.exe'
    $stagedDesktop = Join-Path $staging 'beecodeai-desktop.exe'
    if (-not (Test-Path -LiteralPath $stagedDaemon -PathType Leaf)) { throw 'Staged daemon executable is missing' }
    if (-not (Test-Path -LiteralPath $stagedDesktop -PathType Leaf)) { throw 'Staged desktop executable is missing' }
    if ($BuildId) {
      $daemonBuildId = (& $stagedDaemon --version 2>$null | Out-String).Trim()
      # Desktop 是 Windows GUI 子系统，安装器启动它拿不到 stdout；直接读内嵌 build marker。
      $desktopBuildId = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($stagedDesktop))
      if ($daemonBuildId -ne $BuildId) { throw "Staged daemon Build ID mismatch: $daemonBuildId" }
      if (-not $desktopBuildId.Contains($BuildId)) { throw 'Staged Desktop Build ID mismatch' }
    }
  }
  'swap' {
    if (-not (Test-Path -LiteralPath $staging -PathType Container)) { throw 'Staging directory is missing' }
    if (Test-Path -LiteralPath $old) {
      Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $old) { throw 'Previous installation directory could not be cleared' }
    # 整目录 rename，不逐文件搬：同卷两次 rename，中途失败不会留下半个安装。
    $hadRoot = Test-Path -LiteralPath $Root -PathType Container
    if ($hadRoot) { Move-Item -LiteralPath $Root -Destination $old }
    try {
      Move-Item -LiteralPath $staging -Destination $Root
    } catch {
      if ($hadRoot -and -not (Test-Path -LiteralPath $Root) -and (Test-Path -LiteralPath $old)) {
        Move-Item -LiteralPath $old -Destination $Root
      }
      throw
    }
    # 保留旧安装日志，升级不丢。
    $oldLogs = Join-Path $old 'logs'
    $newLogs = Join-Path $Root 'logs'
    if ((Test-Path -LiteralPath $oldLogs -PathType Container) -and -not (Test-Path -LiteralPath $newLogs)) {
      Move-Item -LiteralPath $oldLogs -Destination $newLogs
    }
  }
  'cleanup' {
    # 尽量删除旧目录；删不掉（被杀软/句柄占用）不算安装失败，留待下次清理。
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $taskStateFile -Force -ErrorAction SilentlyContinue
  }
  'rollback' {
    if (Test-Path -LiteralPath $old -PathType Container) {
      # swap 已经发生：删掉失败的新目录，把旧目录改回来。
      if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $old -Destination $Root
    } elseif (Test-Path -LiteralPath $staging) {
      # swap 未发生：旧目录原样未动，只清暂存。
      Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
    # 恢复 stop 前的任务启用/运行状态：失败的升级不应改变旧安装的任务状态。
    Restore-TaskState
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
  }
  'uninstall' {
    Stop-DaemonViaCli
    Stop-Desktop
    Wait-DesktopStopped
    for ($i = 0; $i -lt 60; $i++) {
      if (@(Get-InstallationProcesses).Count -eq 0) { break }
      Start-Sleep -Milliseconds 250
      if ($i -eq 59) { throw 'BeeCodeAI installation process tree did not stop within 15 seconds' }
    }
    $previousEnvironment = $env:BEECODEAI_ENV
    try {
      $env:BEECODEAI_ENV = $Deployment
      if (Test-Path -LiteralPath $daemon -PathType Leaf) {
        & $daemon daemon uninstall
        if ($LASTEXITCODE -ne 0) { throw "BeeCodeAI daemon uninstall exited with code $LASTEXITCODE" }
      } else {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        if ($null -ne (Get-Task)) { throw 'BeeCodeAI task could not be unregistered' }
      }
    } finally {
      if ($null -eq $previousEnvironment) { Remove-Item Env:BEECODEAI_ENV -ErrorAction SilentlyContinue }
      else { $env:BEECODEAI_ENV = $previousEnvironment }
    }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
} catch {
  $logSuffix = if ([string]::IsNullOrWhiteSpace($BuildId)) { 'unknown' } else { $BuildId }
  $logPath = Join-Path $env:TEMP ("beecodeai-install-$logSuffix.log")
  ("[{0}] phase={1} error={2}" -f (Get-Date -Format o), $Phase, $_.Exception.Message) |
    Add-Content -LiteralPath $logPath -Encoding UTF8
  throw
}
