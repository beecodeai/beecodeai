param(
  [Parameter(Mandatory = $true)][ValidateSet('snapshot', 'stop', 'validate', 'cleanup', 'rollback', 'uninstall')][string]$Phase,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Deployment,
  [string]$BuildId = ''
)

$ErrorActionPreference = 'Stop'
if ($env:BEECODEAI_INSTALL_FAIL_PHASE -and $env:BEECODEAI_INSTALL_FAIL_PHASE -eq $Phase) {
  throw "Acceptance failure injection for phase $Phase"
}

$TaskName = "BeeCodeAI Daemon $Deployment"
$runName = "BeeCodeAI $Deployment"
$dataRoot = Join-Path $env:USERPROFILE ".beecodeai-$Deployment"
$previous = Join-Path $Root '.previous'
$staging = Join-Path $Root '.previous.staging'
$backup = Join-Path $Root '.previous.old'
$complete = Join-Path $previous 'complete.marker'
$taskXml = Join-Path $previous 'daemon-task.xml'
$taskState = Join-Path $previous 'daemon-state.txt'
$taskEnabled = Join-Path $previous 'daemon-enabled.txt'
$desktopState = Join-Path $previous 'desktop-state.txt'
$installationState = Join-Path $previous 'installation-state.txt'
$registryState = Join-Path $previous 'registry-state.json'
$shortcutState = Join-Path $previous 'shortcut.lnk'
$uninstallerState = Join-Path $previous 'uninstall.exe'
$transactionState = Join-Path $previous 'installer-transaction.ps1'
$computerConfigState = Join-Path $previous 'daemon-config.json'
$computerConfigPresent = Join-Path $previous 'daemon-config-present.txt'
$deploymentMarker = Join-Path $Root 'deployment'
$deploymentMarkerState = Join-Path $previous 'deployment-marker.txt'
$deploymentMarkerPresent = Join-Path $previous 'deployment-marker-present.txt'
$daemon = Join-Path $Root 'beecodeai.exe'
$desktop = Join-Path $Root 'beecodeai-desktop.exe'
$uninstaller = Join-Path $Root 'uninstall.exe'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "艺爪编程 $Deployment.lnk"
$legacyShortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "BeeCodeAI $Deployment.lnk"
$runPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$arpPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI $Deployment'
$computerConfig = Join-Path $dataRoot 'daemon-config.json'

function Get-Task {
  Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Stop-Task {
  $task = Get-Task
  if ($null -eq $task) { return }
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 60; $i++) {
    $current = Get-Task
    if ($null -eq $current -or [string]$current.State -ne 'Running') { return }
    Start-Sleep -Milliseconds 250
  }
  throw 'BeeCodeAI task did not stop within 15 seconds'
}

function Get-InstallationProcesses {
  $resolved = [IO.Path]::GetFullPath($desktop)
  $daemonPath = [IO.Path]::GetFullPath($daemon)
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $byId = @{}
  foreach ($process in $all) { $byId[[int]$process.ProcessId] = $process }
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

function Save-RegistryState([string]$path) {
  $run = Get-ItemProperty -Path $runPath -Name $runName -ErrorAction SilentlyContinue
  $arp = Get-ItemProperty -Path $arpPath -ErrorAction SilentlyContinue
  $properties = [ordered]@{}
  if ($null -ne $arp) {
    foreach ($property in $arp.PSObject.Properties) {
      if ($property.Name -notlike 'PS*') { $properties[$property.Name] = [string]$property.Value }
    }
  }
  [ordered]@{
    runPresent = $null -ne $run
    runValue = if ($null -ne $run) { [string]$run.$runName } else { '' }
    arpPresent = $null -ne $arp
    arpValues = $properties
  } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $path -Encoding UTF8
}

function Restore-RegistryState {
  $state = if (Test-Path -LiteralPath $registryState) { Get-Content -Raw -LiteralPath $registryState | ConvertFrom-Json } else { $null }
  Remove-ItemProperty -Path $runPath -Name $runName -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $arpPath -Recurse -Force -ErrorAction SilentlyContinue
  if ($null -eq $state) { return }
  if ([bool]$state.runPresent) {
    New-Item -Path $runPath -Force | Out-Null
    New-ItemProperty -Path $runPath -Name $runName -Value ([string]$state.runValue) -PropertyType String -Force | Out-Null
  }
  if ([bool]$state.arpPresent) {
    New-Item -Path $arpPath -Force | Out-Null
    foreach ($property in $state.arpValues.PSObject.Properties) {
      New-ItemProperty -Path $arpPath -Name $property.Name -Value ([string]$property.Value) -PropertyType String -Force | Out-Null
    }
  }
}

function Restore-InstallationState {
  Stop-Desktop
  Wait-DesktopStopped
  Stop-Task
  $oldDaemon = Join-Path $previous 'beecodeai.exe'
  $oldDesktop = Join-Path $previous 'beecodeai-desktop.exe'
  if (Test-Path -LiteralPath $oldDaemon -PathType Leaf) { Copy-Item -LiteralPath $oldDaemon -Destination $daemon -Force }
  else { Remove-Item -LiteralPath $daemon -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $oldDesktop -PathType Leaf) { Copy-Item -LiteralPath $oldDesktop -Destination $desktop -Force }
  else { Remove-Item -LiteralPath $desktop -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $uninstallerState -PathType Leaf) { Copy-Item -LiteralPath $uninstallerState -Destination $uninstaller -Force }
  else { Remove-Item -LiteralPath $uninstaller -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $transactionState -PathType Leaf) { Copy-Item -LiteralPath $transactionState -Destination (Join-Path $Root 'installer-transaction.ps1') -Force }
  else { Remove-Item -LiteralPath (Join-Path $Root 'installer-transaction.ps1') -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $shortcutState -PathType Leaf) { Copy-Item -LiteralPath $shortcutState -Destination $shortcut -Force }
  else { Remove-Item -LiteralPath $shortcut -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $legacyShortcut -Force -ErrorAction SilentlyContinue
  if ((Get-Content -Raw -LiteralPath $computerConfigPresent -ErrorAction SilentlyContinue).Trim() -eq 'True') {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $computerConfig) | Out-Null
    Copy-Item -LiteralPath $computerConfigState -Destination $computerConfig -Force
  } else {
    Remove-Item -LiteralPath $computerConfig -Force -ErrorAction SilentlyContinue
  }
  if ((Get-Content -Raw -LiteralPath $deploymentMarkerPresent -ErrorAction SilentlyContinue).Trim() -eq 'True') {
    Copy-Item -LiteralPath $deploymentMarkerState -Destination $deploymentMarker -Force
  } else {
    Remove-Item -LiteralPath $deploymentMarker -Force -ErrorAction SilentlyContinue
  }
  Restore-RegistryState
  $oldTask = Test-Path -LiteralPath $taskXml -PathType Leaf
  if ($oldTask) {
    Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath $taskXml) -Force | Out-Null
    if ((Get-Content -Raw -LiteralPath $taskEnabled).Trim() -eq 'True') { Enable-ScheduledTask -TaskName $TaskName | Out-Null }
    else { Disable-ScheduledTask -TaskName $TaskName | Out-Null }
    if ((Get-Content -Raw -LiteralPath $taskState).Trim() -eq 'Running') { Start-ScheduledTask -TaskName $TaskName }
  } else {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  if ((Get-Content -Raw -LiteralPath $desktopState -ErrorAction SilentlyContinue).Trim() -eq 'True') {
    Start-Process -FilePath $desktop -WorkingDirectory $Root | Out-Null
  }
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

try {
switch ($Phase) {
  'snapshot' {
    # 一个安装目录只属于一个部署代号：在写任何 staging 之前拒绝跨代号覆盖。
    if (Test-Path -LiteralPath $deploymentMarker -PathType Leaf) {
      $existingDeployment = (Get-Content -Raw -LiteralPath $deploymentMarker).Trim()
      if ($existingDeployment -and ($existingDeployment -ne $Deployment)) {
        Set-Content -LiteralPath (Join-Path $Root ('.deployment-conflict-' + $existingDeployment)) -Value 'True' -Encoding ASCII
        throw "安装目录 $Root 已属于部署 $existingDeployment，不能用部署 $Deployment 覆盖同一目录"
      }
    }
    Get-ChildItem -LiteralPath $Root -Filter '.deployment-conflict-*' -Force -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    $task = Get-Task
    if ($null -ne $task) {
      Export-ScheduledTask -TaskName $TaskName -TaskPath $task.TaskPath | Set-Content -LiteralPath (Join-Path $staging 'daemon-task.xml') -Encoding UTF8
      [string]$task.State | Set-Content -LiteralPath (Join-Path $staging 'daemon-state.txt') -Encoding UTF8
      [string][bool]$task.Settings.Enabled | Set-Content -LiteralPath (Join-Path $staging 'daemon-enabled.txt') -Encoding UTF8
    }
    # 旧二进制本身不可用时，不作为回滚源，直接移除，避免 rollback 把坏文件又还原回来、卡死下一次安装。
    $daemonValid = $false
    if (Test-Path -LiteralPath $daemon -PathType Leaf) {
      $previousErrorActionPreference = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      & $daemon --version > $null 2>&1
      $daemonValid = ($LASTEXITCODE -eq 0)
      $ErrorActionPreference = $previousErrorActionPreference
      if (-not $daemonValid) { Remove-Item -LiteralPath $daemon -Force -ErrorAction SilentlyContinue }
    }
    if ($daemonValid -and (Test-Path -LiteralPath $daemon -PathType Leaf)) { Copy-Item -LiteralPath $daemon -Destination (Join-Path $staging 'beecodeai.exe') -Force }
    if (Test-Path -LiteralPath $desktop -PathType Leaf) { Copy-Item -LiteralPath $desktop -Destination (Join-Path $staging 'beecodeai-desktop.exe') -Force }
    if (Test-Path -LiteralPath $uninstaller -PathType Leaf) { Copy-Item -LiteralPath $uninstaller -Destination (Join-Path $staging 'uninstall.exe') -Force }
    if (Test-Path -LiteralPath $shortcut -PathType Leaf) { Copy-Item -LiteralPath $shortcut -Destination (Join-Path $staging 'shortcut.lnk') -Force }
    elseif (Test-Path -LiteralPath $legacyShortcut -PathType Leaf) { Copy-Item -LiteralPath $legacyShortcut -Destination (Join-Path $staging 'shortcut.lnk') -Force }
    if (Test-Path -LiteralPath (Join-Path $Root 'installer-transaction.ps1') -PathType Leaf) { Copy-Item -LiteralPath (Join-Path $Root 'installer-transaction.ps1') -Destination (Join-Path $staging 'installer-transaction.ps1') -Force }
    $hadComputerConfig = Test-Path -LiteralPath $computerConfig -PathType Leaf
    [string]$hadComputerConfig | Set-Content -LiteralPath (Join-Path $staging 'daemon-config-present.txt') -Encoding ASCII
    if ($hadComputerConfig) { Copy-Item -LiteralPath $computerConfig -Destination (Join-Path $staging 'daemon-config.json') -Force }
    $hadDeploymentMarker = Test-Path -LiteralPath $deploymentMarker -PathType Leaf
    [string]$hadDeploymentMarker | Set-Content -LiteralPath (Join-Path $staging 'deployment-marker-present.txt') -Encoding ASCII
    if ($hadDeploymentMarker) { Copy-Item -LiteralPath $deploymentMarker -Destination (Join-Path $staging 'deployment-marker.txt') -Force }
    $hadInstallation = (Test-Path -LiteralPath $daemon -PathType Leaf) -or
      (Test-Path -LiteralPath $desktop -PathType Leaf) -or
      ($null -ne $task) -or
      (Test-Path -LiteralPath $uninstaller -PathType Leaf)
    [string]$hadInstallation | Set-Content -LiteralPath (Join-Path $staging 'installation-state.txt') -Encoding UTF8
    [string](Get-DesktopRunning) | Set-Content -LiteralPath (Join-Path $staging 'desktop-state.txt') -Encoding UTF8
    Save-RegistryState (Join-Path $staging 'registry-state.json')
    New-Item -ItemType File -Path (Join-Path $staging 'complete.marker') -Force | Out-Null
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
    if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $backup }
    try {
      Move-Item -LiteralPath $staging -Destination $previous
    } catch {
      if (Test-Path -LiteralPath $backup) { Move-Item -LiteralPath $backup -Destination $previous }
      throw
    }
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
  }
  'stop' {
    Stop-DaemonViaCli
    Stop-Desktop
    Wait-DesktopStopped
    # 兜底：确认安装目录进程树（daemon / desktop 及其子进程）已清空，保证后续能覆盖 beecodeai.exe。
    for ($i = 0; $i -lt 60; $i++) {
      if (@(Get-InstallationProcesses).Count -eq 0) { break }
      Get-InstallationProcesses | ForEach-Object { Stop-Process -Id ([int]$_.ProcessId) -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 250
    }
  }
  'validate' {
    if (-not (Test-Path -LiteralPath $daemon -PathType Leaf)) { throw 'Installed daemon executable is missing' }
    if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Installed desktop executable is missing' }
    if ($BuildId) {
      $daemonBuildId = (& $daemon --version 2>$null | Out-String).Trim()
      # The Desktop binary uses the Windows GUI subsystem, so stdout is not
      # available when it is launched by an installer. Validate its embedded
      # build marker directly instead of starting a second GUI process.
      $desktopBuildId = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($desktop))
      if ($daemonBuildId -ne $BuildId) { throw "Installed daemon Build ID mismatch: $daemonBuildId" }
      if (-not $desktopBuildId.Contains($BuildId)) { throw "Installed Desktop Build ID mismatch" }
    }
  }
  'cleanup' {
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
  }
  'rollback' {
    if (-not (Test-Path -LiteralPath $complete -PathType Leaf)) { throw 'BeeCodeAI rollback snapshot is incomplete' }
    Restore-InstallationState
    # 回滚后校验二进制；仍不可用就移除坏文件，保证下一次安装是干净的。
    if (Test-Path -LiteralPath $daemon -PathType Leaf) {
      $previousErrorActionPreference = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      & $daemon --version > $null 2>&1
      $daemonValid = ($LASTEXITCODE -eq 0)
      $ErrorActionPreference = $previousErrorActionPreference
      if (-not $daemonValid) {
        Remove-Item -LiteralPath $daemon -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $desktop -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $deploymentMarker -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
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
  }
}
} catch {
  $logSuffix = if ([string]::IsNullOrWhiteSpace($BuildId)) { 'unknown' } else { $BuildId }
  $logPath = Join-Path $env:TEMP ("beecodeai-install-$logSuffix.log")
  ("[{0}] phase={1} error={2}" -f (Get-Date -Format o), $Phase, $_.Exception.Message) |
    Add-Content -LiteralPath $logPath -Encoding UTF8
  throw
}
