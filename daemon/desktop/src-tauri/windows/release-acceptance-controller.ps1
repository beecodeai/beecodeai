$ErrorActionPreference = 'Stop'

function Read-Request {
  $text = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrWhiteSpace($text)) { throw 'Windows acceptance request is empty' }
  $request = $text | ConvertFrom-Json
  foreach ($name in @('setupPath', 'buildId', 'target', 'deployment')) {
    if ([string]::IsNullOrWhiteSpace([string]$request.$name)) { throw "Windows acceptance request is missing $name" }
  }
  return $request
}

function Test-DaemonHealth {
  $runtimeState = Join-Path $env:USERPROFILE ".beecodeai-$Deployment\daemon.runtime.json"
  if (-not (Test-Path -LiteralPath $runtimeState -PathType Leaf)) { return $false }
  $port = $null
  try {
    $state = Get-Content -Raw -LiteralPath $runtimeState | ConvertFrom-Json
    if ($null -ne $state.port) { $port = [int]$state.port }
  } catch {}
  if ($null -eq $port) { return $false }
  try { return (Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/daemon/status" -TimeoutSec 2).StatusCode -eq 200 }
  catch { return $false }
}

function Invoke-Setup([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Setup is missing: $path" }
  $process = Start-Process -FilePath $path -ArgumentList @('--silent') -Wait -PassThru -WorkingDirectory (Split-Path -Parent $path)
  return $process.ExitCode
}

function Invoke-DaemonInstallConfig([string]$config) {
  # Velopack Setup --silent 只安装；配置由 daemon install 写入（与 Server /install.ps1 同路径）。
  $output = & (Join-Path $root 'beecodeai.exe') daemon install --deployment $Deployment --no-start --config $config --host-executable $hostExe 2>&1 | Out-String
  if ($null -ne $output -and $output.Trim()) { Write-Verbose $output }
  if ($LASTEXITCODE -ne 0) { return $LASTEXITCODE }
  # 与正式 install.ps1 一致：配置写入后启动并等 ready，后续 Assert-Configured 才有意义。
  $start = & (Join-Path $root 'beecodeai.exe') daemon start 2>&1 | Out-String
  if ($null -ne $start -and $start.Trim()) { Write-Verbose $start }
  return $LASTEXITCODE
}

function Get-TaskOrNull {
  return Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Get-DesktopUiRunning {
  $desktop = [IO.Path]::GetFullPath($hostExe)
  return @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.ExecutablePath -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $desktop -and
        [string]$_.CommandLine -notmatch '--daemon-host|--worker-host'
      }
  ).Count -gt 0
}

function Get-ConfigSnapshot([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return @{ present = $false; bytes = '' } }
  return @{ present = $true; bytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) }
}

function Assert-ConfigSnapshot([string]$path, $expected) {
  $actual = Get-ConfigSnapshot $path
  if ([bool]$actual.present -ne [bool]$expected.present -or [string]$actual.bytes -ne [string]$expected.bytes) {
    throw 'Setup changed daemon config unexpectedly'
  }
}

function Restore-ConfigSnapshot([string]$path, $snapshot) {
  if ([bool]$snapshot.present) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
    [IO.File]::WriteAllBytes($path, [Convert]::FromBase64String([string]$snapshot.bytes))
  } else {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  }
}

function Decode-InstallConfig([string]$value) {
  if (-not $value.StartsWith('beecodeai_')) { throw 'Acceptance daemonInstallConfig has an invalid prefix' }
  $payload = $value.Substring('beecodeai_'.Length).Replace('-', '+').Replace('_', '/')
  while ($payload.Length % 4 -ne 0) { $payload += '=' }
  try { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json }
  catch { throw 'Acceptance daemonInstallConfig is not valid Base64URL JSON' }
}

function Assert-Configured([string]$path, [string]$daemonInstallConfig) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Daemon config was not written' }
  $expected = Decode-InstallConfig $daemonInstallConfig
  $actual = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
  if ([string]$actual.serverUrl -ne [string]$expected.serverUrl -or [long]$actual.computerId -ne [long]$expected.computerId) {
    throw 'Daemon config does not match the supplied install config'
  }
  if (-not (Test-DaemonHealth)) { throw 'Configured daemon is not healthy' }
}

function Assert-Installed([string]$buildId) {
  $daemon = Join-Path $root 'beecodeai.exe'
  $desktop = $hostExe
  foreach ($path in @($daemon, $desktop, $velopackUpdate)) { if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Installed file is missing: $path" } }
  # --noStub：Velopack 根目录不得有 BeeCodeAI.exe stub。
  if (Test-Path -LiteralPath (Join-Path $desktopRoot 'BeeCodeAI.exe')) { throw 'Velopack desktop root unexpectedly contains an execution stub' }
  if ((& $daemon --version 2>$null | Out-String).Trim() -ne $buildId) { throw 'Installed daemon Build ID mismatch' }
  $runtimeVerificationHelp = (& $daemon daemon verify-runtime --help 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $runtimeVerificationHelp.Contains('verify-runtime')) { throw 'Installed daemon Runtime verification CLI is unavailable' }
  $desktopBytes = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($desktop))
  if (-not $desktopBytes.Contains($buildId)) { throw 'Installed Desktop Build ID mismatch' }
  $task = Get-TaskOrNull
  if ($null -eq $task) { throw 'Scheduled Task is missing after Setup' }
  if ([string]$task.Actions[0].Execute -notlike '*beecodeai-desktop.exe') { throw 'Scheduled Task host mismatch' }
  if ([string]$task.Actions[0].Execute -notlike '*BeeCodeAI-Desktop-*') { throw 'Scheduled Task does not point at the Velopack current directory' }
  if ([string]$task.Settings.ExecutionTimeLimit -notin @('PT0S', '00:00:00')) { throw 'Scheduled Task has a finite execution limit' }
  if (Get-DesktopUiRunning) { throw 'Silent Setup opened the Desktop UI' }
  Assert-NoFirewallInboundRule
  return @{ daemon = (Get-FileHash -LiteralPath $daemon -Algorithm SHA256).Hash; desktop = (Get-FileHash -LiteralPath $desktop -Algorithm SHA256).Hash; runtimeVerificationCli = $true; taskState = [string]$task.State; taskEnabled = [bool]$task.Settings.Enabled }
}

function Assert-TaskConfigurationState([bool]$configured) {
  $task = Get-TaskOrNull
  if ($null -eq $task) { throw 'Scheduled Task is missing after Setup' }
  if ([bool]$task.Settings.Enabled -ne $configured) {
    throw "Scheduled Task enabled state does not match configured=$configured"
  }
  if (-not $configured -and [string]$task.State -eq 'Running') {
    throw 'Unconfigured Scheduled Task is running after Setup'
  }
}

function Get-DaemonFirewallRules {
  $daemonPath = [IO.Path]::GetFullPath((Join-Path (Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment") 'beecodeai.exe'))
  foreach ($rule in @(Get-NetFirewallRule -ErrorAction SilentlyContinue)) {
    foreach ($filter in @(Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
      if ([string]$filter.Program -and [IO.Path]::GetFullPath([string]$filter.Program) -ieq $daemonPath) {
        [pscustomobject]@{ rule = $rule; filter = $filter }
        break
      }
    }
  }
}

function Assert-NoFirewallInboundRule {
  # D3=A：listener 绑 loopback，安装器不创建任何入站规则；这里断言它确实没创建。
  $rules = @(Get-DaemonFirewallRules)
  if ($rules.Count -ne 0) { throw 'BeeCodeAI created an inbound firewall rule, but the loopback listener must not need one' }
}

function Assert-Uninstalled([string]$markerName, [string]$markerValue) {
  $daemon = Join-Path $root 'beecodeai.exe'
  # 应用文件消失即可；Velopack uninstaller 自身（Update.exe）允许留在 packId 根下。
  if (Test-Path -LiteralPath (Join-Path $desktopRoot 'current')) { throw 'Velopack desktop current 目录未删除' }
  if (Test-Path -LiteralPath (Join-Path $desktopRoot 'packages')) { throw 'Velopack desktop packages 目录未删除' }
  if (-not (Test-Path -LiteralPath $root)) { throw 'daemon 目录（BeeCodeAI-<代号>）被卸载删除，应保留' }
  # deployment marker 由 daemon uninstall 删除（预期）；重装时 install hook 的 ensure_daemon_seed 重写。
  $dataDir = Join-Path $env:USERPROFILE ".beecodeai-$Deployment"
  if (-not (Test-Path -LiteralPath $dataDir)) { throw '部署数据目录 .beecodeai-<代号> 被卸载删除，应保留' }
  $orphans = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and (
      [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq [IO.Path]::GetFullPath($daemon) -or
      [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq [IO.Path]::GetFullPath((Join-Path $desktopRoot 'current\beecodeai-desktop.exe'))
    )
  })
  if ($orphans.Count -ne 0) { throw '卸载后仍有 BeeCodeAI 进程残留' }
  if ($null -ne (Get-TaskOrNull)) { throw 'Scheduled Task remains after uninstall' }
  if ((Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name "BeeCodeAI $Deployment" -ErrorAction SilentlyContinue)) { throw 'Run entry remains after uninstall' }
  $arpStale = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue | Where-Object { (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).DisplayName -like "*$Deployment*" })
  if ($arpStale.Count -ne 0) { throw 'ARP entry remains after uninstall' }
  foreach ($rule in @(Get-NetFirewallRule -ErrorAction SilentlyContinue)) {
    foreach ($filter in @(Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
      if ([string]$filter.Program -and [IO.Path]::GetFullPath([string]$filter.Program) -ieq [IO.Path]::GetFullPath($daemon)) {
        throw 'BeeCodeAI firewall rule remains after uninstall'
      }
    }
  }
  $marker = Join-Path (Join-Path $env:USERPROFILE ".beecodeai-$Deployment") $markerName
  if (-not (Test-Path -LiteralPath $marker) -or (Get-Content -Raw -LiteralPath $marker).Trim() -ne $markerValue) { throw 'Acceptance data marker was not preserved' }
  Remove-Item -LiteralPath $marker -Force
}

function Invoke-DaemonCli {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)
  $previous = $env:BEECODEAI_ENV
  try {
    $env:BEECODEAI_ENV = $Deployment
    $output = & (Join-Path $root 'beecodeai.exe') @Arguments 2>&1 | Out-String
    return @{ exitCode = $LASTEXITCODE; output = $output }
  } finally {
    if ($null -eq $previous) { Remove-Item Env:BEECODEAI_ENV -ErrorAction SilentlyContinue }
    else { $env:BEECODEAI_ENV = $previous }
  }
}

function Invoke-BareCli([string]$executableName, [string]$arguments) {
  # 不设置 BEECODEAI_ENV 运行安装目录内的 exe，用于验证「裸调用」部署代号解析。
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  if ($executableName -eq 'beecodeai-desktop.exe') { $startInfo.FileName = $hostExe } else { $startInfo.FileName = Join-Path $root $executableName }
  $startInfo.Arguments = $arguments
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $startInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  [void]$startInfo.EnvironmentVariables.Remove('BEECODEAI_ENV')
  $process = [System.Diagnostics.Process]::Start($startInfo)
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  return @{ exitCode = $process.ExitCode; stdout = $stdout; stderr = $stderr }
}

function Invoke-DaemonStartHealthy {
  $start = Invoke-DaemonCli 'daemon' 'start'
  if ($start.exitCode -ne 0) { throw "daemon start failed: $($start.output)" }
  for ($i = 0; $i -lt 60; $i++) {
    if (Test-DaemonHealth) { return }
    Start-Sleep -Milliseconds 250
  }
  throw 'daemon did not become healthy after start'
}

function Measure-DaemonStatus {
  $stopwatch = [Diagnostics.Stopwatch]::StartNew()
  $result = Invoke-DaemonCli 'daemon' 'status' '--json'
  $stopwatch.Stop()
  if ($result.exitCode -ne 0) { throw "daemon status failed: $($result.output)" }
  return @{ milliseconds = $stopwatch.ElapsedMilliseconds; status = ($result.output | ConvertFrom-Json) }
}

function Start-DaemonCliProcess([string]$arguments) {
  # 用 .NET Process 直接启动：Start-Process -PassThru 的 ExitCode 在非 -Wait 场景不可靠。
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = Join-Path $root 'beecodeai.exe'
  $startInfo.Arguments = $arguments
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $startInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $startInfo.EnvironmentVariables['BEECODEAI_ENV'] = $Deployment
  return [System.Diagnostics.Process]::Start($startInfo)
}

$request = Read-Request
$Deployment = [string]$request.deployment
$TaskName = "BeeCodeAI Daemon $Deployment"
$root = Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment"
$desktopRoot = Join-Path $env:LOCALAPPDATA "BeeCodeAI-Desktop-$Deployment"
$hostExe = Join-Path (Join-Path $desktopRoot 'current') 'beecodeai-desktop.exe'
$velopackUpdate = Join-Path $desktopRoot 'Update.exe'
$markerName = ".acceptance-marker-$([Guid]::NewGuid()).txt"
$markerValue = [Guid]::NewGuid().ToString()
$data = Join-Path $env:USERPROFILE ".beecodeai-$Deployment"
$configPath = Join-Path $data 'daemon-config.json'
New-Item -ItemType Directory -Force -Path $data | Out-Null
Set-Content -LiteralPath (Join-Path $data $markerName) -Value $markerValue -NoNewline
$originalConfig = Get-ConfigSnapshot $configPath
$expectedConfigured = [bool]$originalConfig.present
$evidence = [ordered]@{ target = $request.target; deployment = $Deployment; buildId = $request.buildId; phases = @() }
try {
  $exitCode = Invoke-Setup ([string]$request.setupPath)
  if ($exitCode -ne 0) { throw "clean Setup failed with exit code $exitCode" }
  Assert-ConfigSnapshot $configPath $originalConfig
  Assert-TaskConfigurationState $expectedConfigured
  $evidence.phases += @{ name = 'clean-install'; result = (Assert-Installed ([string]$request.buildId)) }

  $exitCode = Invoke-Setup ([string]$request.setupPath)
  if ($exitCode -ne 0) { throw "same-version Setup failed with exit code $exitCode" }
  Assert-ConfigSnapshot $configPath $originalConfig
  Assert-TaskConfigurationState $expectedConfigured
  $evidence.phases += @{ name = 'same-version-reinstall'; result = (Assert-Installed ([string]$request.buildId)) }

  if ($request.daemonInstallConfig) {
    $configuredExit = Invoke-Setup ([string]$request.setupPath)
    if ($configuredExit -ne 0) { throw "configured Setup failed with exit code $configuredExit" }
    $installExit = Invoke-DaemonInstallConfig ([string]$request.daemonInstallConfig)
    if ($installExit -ne 0) { throw "daemon install --config failed with exit code $installExit" }
    Assert-Configured $configPath ([string]$request.daemonInstallConfig)
    $expectedConfigured = $true
    Assert-TaskConfigurationState $true
    $evidence.phases += @{ name = 'configured-silent-install'; result = (Assert-Installed ([string]$request.buildId)) }

    # A9 失败用例：配置无效 / seed 缺失 / Setup 非零（+ Setup 文件缺失），均不改动现有配置。
    $beforeA9 = Get-ConfigSnapshot $configPath
    $failedConfigExit = Invoke-DaemonInstallConfig 'invalid-config'
    if ($failedConfigExit -eq 0) { throw 'invalid install config unexpectedly succeeded' }
    Assert-ConfigSnapshot $configPath $beforeA9

    # seed 缺失：target 与 seed 一起移走（ensure_daemon_seed 只在 target 缺失时才读 seed），
    # 并清空 hook 日志，避免旧 append 记录造成假通过。
    $target = Join-Path $root 'beecodeai.exe'
    $seed = Join-Path $desktopRoot 'current\daemon\beecodeai.exe'
    $hookLog = Join-Path $root 'logs\install-hook.log'
    $seedBackupDir = Join-Path $env:TEMP ("acceptance-seed-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $seedBackupDir | Out-Null
    if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination (Join-Path $seedBackupDir 'target.exe') -Force }
    if (Test-Path -LiteralPath $seed) { Move-Item -LiteralPath $seed -Destination (Join-Path $seedBackupDir 'seed.exe') -Force }
    Remove-Item -LiteralPath $hookLog -Force -ErrorAction SilentlyContinue
    try {
      # Velopack 只在「钩子名 + 合法 semver 版本号」两个参数都存在时触发 hook（app.rs:130）；
      # 版本号由 Update.exe 传入，hook 回调本身不消费它。这里必须带一个合法版本号。
      [void](Start-Process -FilePath $hostExe -ArgumentList @('--veloapp-install', '0.0.1') -Wait -PassThru)
      if (-not (Test-Path -LiteralPath $hookLog)) { throw 'missing-seed: install hook did not write install-hook.log' }
      if ((Get-Content -Raw -LiteralPath $hookLog) -notmatch 'seed failed') { throw 'missing-seed did not log a seed failure' }
    } finally {
      if (Test-Path -LiteralPath (Join-Path $seedBackupDir 'target.exe')) { Move-Item -LiteralPath (Join-Path $seedBackupDir 'target.exe') -Destination $target -Force }
      if (Test-Path -LiteralPath (Join-Path $seedBackupDir 'seed.exe')) { Move-Item -LiteralPath (Join-Path $seedBackupDir 'seed.exe') -Destination $seed -Force }
    }

    # Setup 退出码非零：一个退出码 7 的 .cmd 冒充 Setup。
    $fakeSetup = Join-Path $env:TEMP 'acceptance-nonzero-setup.cmd'
    Set-Content -LiteralPath $fakeSetup -Value '@exit /b 7' -Encoding ascii
    try {
      $nonZeroExit = Invoke-Setup $fakeSetup
      if ($nonZeroExit -eq 0) { throw 'non-zero Setup unexpectedly succeeded' }
    } finally {
      Remove-Item -LiteralPath $fakeSetup -Force -ErrorAction SilentlyContinue
    }

    # Setup 文件缺失：Test-Path 明确失败（额外用例，不是第三例）。
    $missingSetupFailed = $false
    try { [void](Invoke-Setup (Join-Path $env:TEMP 'acceptance-missing-setup.exe')) } catch { $missingSetupFailed = $true }
    if (-not $missingSetupFailed) { throw 'missing Setup unexpectedly succeeded' }

    Assert-ConfigSnapshot $configPath $beforeA9
    Assert-TaskConfigurationState $expectedConfigured
    $evidence.phases += @{ name = 'failure-cases'; invalidConfig = $failedConfigExit; missingSeed = $true; nonZeroSetup = $nonZeroExit; missingSetup = $true; result = (Assert-Installed ([string]$request.buildId)) }
  }

  if ($request.oldSetupPath) {
    $oldExit = Invoke-Setup ([string]$request.oldSetupPath)
    if ($oldExit -ne 0) { throw "old Setup failed with exit code $oldExit" }
    $oldBuild = (& (Join-Path $root 'beecodeai.exe') --version 2>$null | Out-String).Trim()
    # 升级保留日志：旧安装写入 marker，升级后必须仍在 logs/daemon.log。
    $upgradeLogDir = Join-Path $root 'logs'
    New-Item -ItemType Directory -Force -Path $upgradeLogDir | Out-Null
    $upgradeMarker = "ACCEPTANCE-UPGRADE-MARKER-$([Guid]::NewGuid().ToString('N'))"
    Set-Content -LiteralPath (Join-Path $upgradeLogDir 'daemon.log') -Value $upgradeMarker -Encoding UTF8
    $newExit = Invoke-Setup ([string]$request.setupPath)
    if ($newExit -ne 0) { throw "upgrade Setup failed with exit code $newExit" }
    Assert-TaskConfigurationState $expectedConfigured
    $upgradedLog = Join-Path $upgradeLogDir 'daemon.log'
    if (-not (Test-Path -LiteralPath $upgradedLog) -or (Get-Content -Raw -LiteralPath $upgradedLog) -notmatch 'ACCEPTANCE-UPGRADE-MARKER-') {
      throw 'upgrade did not preserve daemon logs'
    }
    $evidence.phases += @{ name = 'upgrade'; oldBuildId = $oldBuild; logPreserved = $true; result = (Assert-Installed ([string]$request.buildId)) }
  }

  if (-not $expectedConfigured) {
    # 无有效配置的机器无法 daemon start / 注册；这些阶段只在已配置机器上跑，其他机器仍由前面的
    # Assert-TaskConfigurationState 断言任务为 Disabled。
    $evidence.phases += @{ name = 'daemon-start-status'; skipped = 'machine has no valid configuration' }
  } else {
  Invoke-DaemonStartHealthy
  $statusMeasure = Measure-DaemonStatus
  if ($statusMeasure.milliseconds -gt 200) { throw "CLI daemon status took $($statusMeasure.milliseconds) ms (>= 200ms)" }
  if ($statusMeasure.status.health -ne $true) { throw 'daemon status reports unhealthy after start' }
  if ($expectedConfigured -and $statusMeasure.status.registered -ne $true) { throw 'daemon status is not registered after configured start' }
  $evidence.phases += @{ name = 'daemon-start-status'; statusMs = $statusMeasure.milliseconds; health = [bool]$statusMeasure.status.health; registered = [bool]$statusMeasure.status.registered; taskState = [string]$statusMeasure.status.taskState }

  $concurrentProcesses = @()
  $concurrentStopwatch = [Diagnostics.Stopwatch]::StartNew()
  for ($i = 0; $i -lt 4; $i++) { $concurrentProcesses += Start-DaemonCliProcess 'daemon status --json' }
  $concurrentExited = $true
  foreach ($process in $concurrentProcesses) {
    if (-not $process.WaitForExit(8000)) {
      $concurrentExited = $false
      $process.Kill()
    }
    else {
      $process.WaitForExit()
      [void]$process.StandardOutput.ReadToEnd()
      if ($process.ExitCode -ne 0) { $concurrentExited = $false }
    }
  }
  $concurrentStopwatch.Stop()
  if (-not $concurrentExited) { throw 'concurrent daemon status hung' }
  if ($concurrentStopwatch.ElapsedMilliseconds -gt 1000) { throw "4 concurrent daemon status took $($concurrentStopwatch.ElapsedMilliseconds) ms (>= 1s)" }
  $evidence.phases += @{ name = 'concurrent-status'; count = 4; milliseconds = $concurrentStopwatch.ElapsedMilliseconds }

  # 桌面端 4s 轮询与用户 restart 并发：断言都不挂。
  $restartProcesses = @()
  for ($i = 0; $i -lt 4; $i++) { $restartProcesses += Start-DaemonCliProcess 'daemon status --json' }
  $restartStopwatch = [Diagnostics.Stopwatch]::StartNew()
  $restart = Start-DaemonCliProcess 'daemon restart'
  $restartExited = $restart.WaitForExit(60000)
  if (-not $restartExited) {
    $restart.Kill()
    throw 'daemon restart hung under concurrent polling'
  }
  $restart.WaitForExit()
  [void]$restart.StandardOutput.ReadToEnd()
  if ($restart.ExitCode -ne 0) { throw "daemon restart failed with exit code $($restart.ExitCode)" }
  $restartPollsExited = $true
  foreach ($process in $restartProcesses) {
    if (-not $process.WaitForExit(12000)) {
      $restartPollsExited = $false
      $process.Kill()
    }
    else {
      $process.WaitForExit()
      [void]$process.StandardOutput.ReadToEnd()
      if ($process.ExitCode -ne 0) { $restartPollsExited = $false }
    }
  }
  $restartStopwatch.Stop()
  if (-not $restartPollsExited) { throw 'daemon status hung under concurrent restart' }
  $evidence.phases += @{ name = 'restart-under-concurrent-poll'; milliseconds = $restartStopwatch.ElapsedMilliseconds }
  }

  # 部署代号解析：无 env 裸调用 / 无 marker 仅凭目录名 / marker 冲突 / 桌面端同规则。
  $markerPath = Join-Path $root 'deployment'
  $markerBackup = Join-Path $env:TEMP "acceptance-marker-$Deployment.bak"
  $previousEnv = $env:BEECODEAI_ENV
  Remove-Item Env:BEECODEAI_ENV -ErrorAction SilentlyContinue
  try {
    $noEnv = Invoke-BareCli 'beecodeai.exe' 'daemon status --json'
    if ($noEnv.exitCode -ne 0) { throw "bare daemon status failed: $($noEnv.stderr)$($noEnv.stdout)" }
    $noEnvStatus = $noEnv.stdout | ConvertFrom-Json
    if ([string]$noEnvStatus.service -ne "BeeCodeAI Daemon $Deployment") { throw "bare daemon status resolved the wrong deployment: $($noEnvStatus.service)" }
    $evidence.phases += @{ name = 'deployment-resolution-no-env'; service = [string]$noEnvStatus.service; markerPresent = (Test-Path -LiteralPath $markerPath) }

    if (Test-Path -LiteralPath $markerPath) { Move-Item -LiteralPath $markerPath -Destination $markerBackup -Force }
    $noMarker = Invoke-BareCli 'beecodeai.exe' 'daemon status --json'
    if ($noMarker.exitCode -ne 0) { throw "dir-name daemon status failed: $($noMarker.stderr)$($noMarker.stdout)" }
    $noMarkerStatus = $noMarker.stdout | ConvertFrom-Json
    if ([string]$noMarkerStatus.service -ne "BeeCodeAI Daemon $Deployment") { throw "dir-name daemon status resolved the wrong deployment: $($noMarkerStatus.service)" }
    $evidence.phases += @{ name = 'deployment-resolution-dir-name'; service = [string]$noMarkerStatus.service }

    Set-Content -LiteralPath $markerPath -Value 'conflict' -Encoding ascii
    $conflict = Invoke-BareCli 'beecodeai.exe' 'daemon status --json'
    if ($conflict.exitCode -eq 0) { throw 'marker/dir-name mismatch unexpectedly succeeded' }
    if (($conflict.stderr + $conflict.stdout) -notmatch '不一致') { throw "marker/dir-name mismatch did not report a clear error: $($conflict.stderr)$($conflict.stdout)" }
    Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
    $evidence.phases += @{ name = 'deployment-resolution-conflict'; exitCode = $conflict.exitCode }

    $desktop = Invoke-BareCli 'beecodeai-desktop.exe' '--internal-status'
    if ($desktop.exitCode -ne 0) { throw "desktop bare resolution failed: $($desktop.stderr)$($desktop.stdout)" }
    $desktopStatus = $desktop.stdout | ConvertFrom-Json
    if ([bool]$desktopStatus.configured -ne $expectedConfigured) { throw "desktop configured=$($desktopStatus.configured) expected=$expectedConfigured" }
    $evidence.phases += @{ name = 'deployment-resolution-desktop'; configured = [bool]$desktopStatus.configured; message = [string]$desktopStatus.message }
  } finally {
    Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $markerBackup) { Move-Item -LiteralPath $markerBackup -Destination $markerPath -Force }
    if ($null -ne $previousEnv) { $env:BEECODEAI_ENV = $previousEnv }
  }

  $uninstall = Start-Process -FilePath $velopackUpdate -ArgumentList @('--uninstall') -Wait -PassThru -WorkingDirectory $desktopRoot
  if ($uninstall.ExitCode -ne 0) { throw "uninstall failed with exit code $($uninstall.ExitCode)" }
  Assert-Uninstalled $markerName $markerValue
  Restore-ConfigSnapshot $configPath $originalConfig
  $evidence.phases += @{ name = 'uninstall'; result = 'ok' }

  # A8：卸载后重装可用。
  $reinstallExit = Invoke-Setup ([string]$request.setupPath)
  if ($reinstallExit -ne 0) { throw "reinstall after uninstall failed with exit code $reinstallExit" }
  $evidence.phases += @{ name = 'reinstall-after-uninstall'; result = (Assert-Installed ([string]$request.buildId)) }
  $evidence.ok = $true
} catch {
  $evidence.ok = $false
  $evidence.error = $_.Exception.Message
  [Console]::Out.WriteLine(($evidence | ConvertTo-Json -Depth 8 -Compress))
  exit 1
}
[Console]::Out.WriteLine(($evidence | ConvertTo-Json -Depth 8 -Compress))
