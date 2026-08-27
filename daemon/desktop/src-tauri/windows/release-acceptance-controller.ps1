$ErrorActionPreference = 'Stop'

function Read-Request {
  $text = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrWhiteSpace($text)) { throw 'Windows acceptance request is empty' }
  $request = $text | ConvertFrom-Json
  foreach ($name in @('setupPath', 'buildId', 'target')) {
    if ([string]::IsNullOrWhiteSpace([string]$request.$name)) { throw "Windows acceptance request is missing $name" }
  }
  return $request
}

function Invoke-Setup([string]$path, [string]$failurePhase = '') {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Setup is missing: $path" }
  $previousFailure = $env:BEECODEAI_INSTALL_FAIL_PHASE
  try {
    if ($failurePhase) { $env:BEECODEAI_INSTALL_FAIL_PHASE = $failurePhase }
    else { Remove-Item Env:BEECODEAI_INSTALL_FAIL_PHASE -ErrorAction SilentlyContinue }
    $process = Start-Process -FilePath $path -ArgumentList '/S' -Wait -PassThru -WorkingDirectory (Split-Path -Parent $path)
    return $process.ExitCode
  } finally {
    if ($null -eq $previousFailure) { Remove-Item Env:BEECODEAI_INSTALL_FAIL_PHASE -ErrorAction SilentlyContinue }
    else { $env:BEECODEAI_INSTALL_FAIL_PHASE = $previousFailure }
  }
}

function Get-TaskOrNull {
  try { return Get-ScheduledTask -TaskName 'BeeCodeAI Daemon v6' -ErrorAction Stop }
  catch { if ($_.Exception.Message -match 'cannot find|not exist|not found|0x80070002') { return $null }; throw }
}

function Assert-Installed([string]$buildId) {
  $root = Join-Path $env:LOCALAPPDATA 'BeeCodeAI'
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
  if ($task.Settings.ExecutionTimeLimit -ne [TimeSpan]::Zero) { throw 'Scheduled Task has a finite execution limit' }
  return @{ daemon = (Get-FileHash -LiteralPath $daemon -Algorithm SHA256).Hash; desktop = (Get-FileHash -LiteralPath $desktop -Algorithm SHA256).Hash; runtimeVerificationCli = $true; taskState = [string]$task.State; taskEnabled = [bool]$task.Settings.Enabled }
}

function Assert-Uninstalled([string]$markerName, [string]$markerValue) {
  $root = Join-Path $env:LOCALAPPDATA 'BeeCodeAI'
  $daemon = Join-Path $root 'beecodeai.exe'
  if (Test-Path -LiteralPath $root) { throw 'BeeCodeAI installation root remains after uninstall' }
  if ($null -ne (Get-TaskOrNull)) { throw 'Scheduled Task remains after uninstall' }
  if ((Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name BeeCodeAI -ErrorAction SilentlyContinue)) { throw 'Run entry remains after uninstall' }
  if (Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BeeCodeAI') { throw 'ARP entry remains after uninstall' }
  foreach ($rule in @(Get-NetFirewallRule -ErrorAction SilentlyContinue)) {
    foreach ($filter in @(Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
      if ([string]$filter.Program -and [IO.Path]::GetFullPath([string]$filter.Program) -ieq [IO.Path]::GetFullPath($daemon)) {
        throw 'BeeCodeAI firewall rule remains after uninstall'
      }
    }
  }
  $marker = Join-Path (Join-Path $env:USERPROFILE '.beecodeai-v6') $markerName
  if (-not (Test-Path -LiteralPath $marker) -or (Get-Content -Raw -LiteralPath $marker).Trim() -ne $markerValue) { throw 'Acceptance data marker was not preserved' }
  Remove-Item -LiteralPath $marker -Force
}

$request = Read-Request
$root = Join-Path $env:LOCALAPPDATA 'BeeCodeAI'
$markerName = ".acceptance-marker-$([Guid]::NewGuid()).txt"
$markerValue = [Guid]::NewGuid().ToString()
$data = Join-Path $env:USERPROFILE '.beecodeai-v6'
New-Item -ItemType Directory -Force -Path $data | Out-Null
Set-Content -LiteralPath (Join-Path $data $markerName) -Value $markerValue -NoNewline
$evidence = [ordered]@{ target = $request.target; buildId = $request.buildId; phases = @() }
try {
  $exitCode = Invoke-Setup ([string]$request.setupPath)
  if ($exitCode -ne 0) { throw "clean Setup failed with exit code $exitCode" }
  $evidence.phases += @{ name = 'clean-install'; result = (Assert-Installed ([string]$request.buildId)) }

  $exitCode = Invoke-Setup ([string]$request.setupPath)
  if ($exitCode -ne 0) { throw "same-version Setup failed with exit code $exitCode" }
  $evidence.phases += @{ name = 'same-version-reinstall'; result = (Assert-Installed ([string]$request.buildId)) }

  if ($request.oldSetupPath) {
    $oldExit = Invoke-Setup ([string]$request.oldSetupPath)
    if ($oldExit -ne 0) { throw "old Setup failed with exit code $oldExit" }
    $oldBuild = (& (Join-Path $root 'beecodeai.exe') --version 2>$null | Out-String).Trim()
    $newExit = Invoke-Setup ([string]$request.setupPath)
    if ($newExit -ne 0) { throw "upgrade Setup failed with exit code $newExit" }
    $evidence.phases += @{ name = 'upgrade'; oldBuildId = $oldBuild; result = (Assert-Installed ([string]$request.buildId)) }
  }

  if ($request.failurePhase) {
    $before = Get-FileHash -LiteralPath (Join-Path $root 'beecodeai.exe') -Algorithm SHA256
    $failedExit = Invoke-Setup ([string]$request.setupPath) ([string]$request.failurePhase)
    if ($failedExit -eq 0) { throw 'failure injection unexpectedly succeeded' }
    $after = Get-FileHash -LiteralPath (Join-Path $root 'beecodeai.exe') -Algorithm SHA256
    if ($before.Hash -ne $after.Hash) { throw 'rollback did not restore the previous daemon' }
    $evidence.phases += @{ name = 'failure-rollback'; phase = $request.failurePhase; exitCode = $failedExit }
  }

  $uninstaller = Join-Path $root 'uninstall.exe'
  $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WorkingDirectory $root
  if ($uninstall.ExitCode -ne 0) { throw "uninstall failed with exit code $($uninstall.ExitCode)" }
  Assert-Uninstalled $markerName $markerValue
  $evidence.phases += @{ name = 'uninstall'; result = 'ok' }
  $evidence.ok = $true
} catch {
  $evidence.ok = $false
  $evidence.error = $_.Exception.Message
  exit 1
}
[Console]::Out.WriteLine(($evidence | ConvertTo-Json -Depth 8 -Compress))
