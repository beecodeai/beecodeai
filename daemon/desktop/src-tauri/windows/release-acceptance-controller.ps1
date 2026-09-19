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

function Invoke-Setup([string]$path, [string]$failurePhase = '', [string]$daemonInstallConfig = '') {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Setup is missing: $path" }
  $previousFailure = $env:BEECODEAI_INSTALL_FAIL_PHASE
  try {
    if ($failurePhase) { $env:BEECODEAI_INSTALL_FAIL_PHASE = $failurePhase }
    else { Remove-Item Env:BEECODEAI_INSTALL_FAIL_PHASE -ErrorAction SilentlyContinue }
    $arguments = @('/S')
    if ($daemonInstallConfig) { $arguments += @('--config', $daemonInstallConfig) }
    $process = Start-Process -FilePath $path -ArgumentList $arguments -Wait -PassThru -WorkingDirectory (Split-Path -Parent $path)
    return $process.ExitCode
  } finally {
    if ($null -eq $previousFailure) { Remove-Item Env:BEECODEAI_INSTALL_FAIL_PHASE -ErrorAction SilentlyContinue }
    else { $env:BEECODEAI_INSTALL_FAIL_PHASE = $previousFailure }
  }
}

function Get-TaskOrNull {
  return Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

function Get-DesktopUiRunning {
  $desktop = [IO.Path]::GetFullPath((Join-Path (Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment") 'beecodeai-desktop.exe'))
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
  $root = Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment"
  $daemon = Join-Path $root 'beecodeai.exe'
  $desktop = Join-Path $root 'beecodeai-desktop.exe'
  foreach ($path in @($daemon, $desktop)) { if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Installed file is missing: $path" } }
  if ((& $daemon --version 2>$null | Out-String).Trim() -ne $buildId) { throw 'Installed daemon Build ID mismatch' }
  $runtimeVerificationHelp = (& $daemon daemon verify-runtime --help 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $runtimeVerificationHelp.Contains('verify-runtime')) { throw 'Installed daemon Runtime verification CLI is unavailable' }
  $desktopBytes = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($desktop))
  if (-not $desktopBytes.Contains($buildId)) { throw 'Installed Desktop Build ID mismatch' }
  $task = Get-TaskOrNull
  if ($null -eq $task) { throw 'Scheduled Task is missing after Setup' }
  if ([string]$task.Actions[0].Execute -notlike '*beecodeai-desktop.exe') { throw 'Scheduled Task host mismatch' }
  if ([string]$task.Settings.ExecutionTimeLimit -notin @('PT0S', '00:00:00')) { throw 'Scheduled Task has a finite execution limit' }
  if (Get-DesktopUiRunning) { throw 'Silent Setup opened the Desktop UI' }
  Assert-FirewallAllowAny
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

function Get-DaemonFirewallPort {
  $rules = @(Get-DaemonFirewallRules)
  if ($rules.Count -eq 0) { return '' }
  $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rules[0].rule -ErrorAction SilentlyContinue
  if ($null -eq $portFilter) { return '' }
  return [string]$portFilter.LocalPort
}

function Get-FirewallSnapshot {
  $snapshot = @(Get-DaemonFirewallRules | ForEach-Object {
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $_.rule -ErrorAction SilentlyContinue
    [ordered]@{
      name = [string]$_.rule.Name
      action = [string]$_.rule.Action
      enabled = [string]$_.rule.Enabled
      localPort = if ($null -ne $portFilter) { [string]$portFilter.LocalPort } else { '' }
    }
  } | Sort-Object { [string]$_.name })
  return ConvertTo-Json -InputObject $snapshot -Depth 3 -Compress
}

function Assert-FirewallAllowAny {
  $rules = @(Get-DaemonFirewallRules)
  if ($rules.Count -eq 0) { throw 'BeeCodeAI firewall rule is missing after install' }
  foreach ($match in $rules) {
    if ([string]$match.rule.Action -ne 'Allow') { throw "Firewall rule action is $($match.rule.Action), expected Allow" }
    if (-not [bool]$match.rule.Enabled) { throw 'Firewall rule is not enabled' }
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $match.rule -ErrorAction SilentlyContinue
    if ($null -ne $portFilter -and [string]$portFilter.LocalPort -ne 'Any') {
      throw "Firewall rule still restricts LocalPort to $($portFilter.LocalPort)"
    }
  }
}

function Set-DaemonFirewallLegacyPort([int]$port = 9690) {
  $daemonPath = [IO.Path]::GetFullPath((Join-Path (Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment") 'beecodeai.exe'))
  $rules = @(Get-DaemonFirewallRules)
  if ($rules.Count -eq 0) {
    New-NetFirewallRule -Name "BeeCodeAI-$Deployment-Legacy-9690" -DisplayName "BeeCodeAI $Deployment legacy" -Direction Inbound -Program $daemonPath -Protocol TCP -LocalPort $port -Action Allow -Enabled True -ErrorAction Stop | Out-Null
    return
  }
  foreach ($match in $rules) {
    Get-NetFirewallPortFilter -AssociatedNetFirewallRule $match.rule -ErrorAction Stop | Set-NetFirewallPortFilter -LocalPort $port -ErrorAction Stop
  }
}

function Assert-Uninstalled([string]$markerName, [string]$markerValue) {
  $root = Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment"
  $daemon = Join-Path $root 'beecodeai.exe'
  if (Test-Path -LiteralPath $root) { throw 'BeeCodeAI installation root remains after uninstall' }
  if ($null -ne (Get-TaskOrNull)) { throw 'Scheduled Task remains after uninstall' }
  if ((Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name "BeeCodeAI $Deployment" -ErrorAction SilentlyContinue)) { throw 'Run entry remains after uninstall' }
  if (Test-Path -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI $Deployment") { throw 'ARP entry remains after uninstall' }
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

$request = Read-Request
$Deployment = [string]$request.deployment
$TaskName = "BeeCodeAI Daemon $Deployment"
$root = Join-Path $env:LOCALAPPDATA "BeeCodeAI-$Deployment"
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
  if ($request.failurePhase) {
    if (@(Get-DaemonFirewallRules).Count -ne 0) { throw 'acceptance machine is not clean: BeeCodeAI firewall rule exists' }
    $freshFailureExit = Invoke-Setup ([string]$request.setupPath) ([string]$request.failurePhase)
    if ($freshFailureExit -eq 0) { throw 'fresh failure injection unexpectedly succeeded' }
    if (@(Get-DaemonFirewallRules).Count -ne 0) { throw 'rollback did not remove the firewall rule created by a failed fresh install' }
    $evidence.phases += @{ name = 'fresh-failure-firewall-rollback'; phase = $request.failurePhase; exitCode = $freshFailureExit }
  }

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
    $configuredExit = Invoke-Setup ([string]$request.setupPath) '' ([string]$request.daemonInstallConfig)
    if ($configuredExit -ne 0) { throw "configured Setup failed with exit code $configuredExit" }
    Assert-Configured $configPath ([string]$request.daemonInstallConfig)
    $expectedConfigured = $true
    Assert-TaskConfigurationState $true
    $evidence.phases += @{ name = 'configured-silent-install'; result = (Assert-Installed ([string]$request.buildId)) }

    $beforeInvalidConfig = Get-ConfigSnapshot $configPath
    $failedConfigExit = Invoke-Setup ([string]$request.setupPath) '' 'invalid-config'
    if ($failedConfigExit -eq 0) { throw 'invalid install config unexpectedly succeeded' }
    Assert-ConfigSnapshot $configPath $beforeInvalidConfig
    Assert-TaskConfigurationState $expectedConfigured
    $evidence.phases += @{ name = 'invalid-config-rollback'; exitCode = $failedConfigExit; result = (Assert-Installed ([string]$request.buildId)) }
  }

  if ($request.oldSetupPath) {
    $oldExit = Invoke-Setup ([string]$request.oldSetupPath)
    if ($oldExit -ne 0) { throw "old Setup failed with exit code $oldExit" }
    $oldBuild = (& (Join-Path $root 'beecodeai.exe') --version 2>$null | Out-String).Trim()
    Set-DaemonFirewallLegacyPort 9690
    if ((Get-DaemonFirewallPort) -ne '9690') { throw 'failed to stage the legacy fixed firewall port' }
    $newExit = Invoke-Setup ([string]$request.setupPath)
    if ($newExit -ne 0) { throw "upgrade Setup failed with exit code $newExit" }
    Assert-TaskConfigurationState $expectedConfigured
    $evidence.phases += @{ name = 'firewall-migration'; before = '9690'; after = (Get-DaemonFirewallPort) }
    $evidence.phases += @{ name = 'upgrade'; oldBuildId = $oldBuild; result = (Assert-Installed ([string]$request.buildId)) }
  }

  if ($request.failurePhase) {
    $before = Get-FileHash -LiteralPath (Join-Path $root 'beecodeai.exe') -Algorithm SHA256
    $beforeFailureConfig = Get-ConfigSnapshot $configPath
    Set-DaemonFirewallLegacyPort 9690
    $beforeFailureFirewall = Get-FirewallSnapshot
    $failedExit = Invoke-Setup ([string]$request.setupPath) ([string]$request.failurePhase)
    if ($failedExit -eq 0) { throw 'failure injection unexpectedly succeeded' }
    $after = Get-FileHash -LiteralPath (Join-Path $root 'beecodeai.exe') -Algorithm SHA256
    if ($before.Hash -ne $after.Hash) { throw 'rollback did not restore the previous daemon' }
    Assert-ConfigSnapshot $configPath $beforeFailureConfig
    if ((Get-FirewallSnapshot) -ne $beforeFailureFirewall) { throw 'rollback did not restore the firewall state' }
    $evidence.phases += @{ name = 'failure-rollback'; phase = $request.failurePhase; exitCode = $failedExit; firewall = $beforeFailureFirewall }
  }

  $uninstaller = Join-Path $root 'uninstall.exe'
  $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WorkingDirectory $root
  if ($uninstall.ExitCode -ne 0) { throw "uninstall failed with exit code $($uninstall.ExitCode)" }
  Assert-Uninstalled $markerName $markerValue
  Restore-ConfigSnapshot $configPath $originalConfig
  $evidence.phases += @{ name = 'uninstall'; result = 'ok' }
  $evidence.ok = $true
} catch {
  $evidence.ok = $false
  $evidence.error = $_.Exception.Message
  [Console]::Out.WriteLine(($evidence | ConvertTo-Json -Depth 8 -Compress))
  exit 1
}
[Console]::Out.WriteLine(($evidence | ConvertTo-Json -Depth 8 -Compress))
