param(
[Parameter(Mandatory = $true)][ValidateSet('snapshot', 'stop', 'register', 'validate', 'cleanup', 'rollback')][string]$Phase,
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$TaskName = 'BeeCodeAI Daemon v6',
  [string]$BuildId = ''
)

$ErrorActionPreference = 'Stop'
$previous = Join-Path $Root '.previous'
$staging = Join-Path $Root '.previous.staging'
$backup = Join-Path $Root '.previous.old'
$complete = Join-Path $previous 'complete.marker'
$taskXml = Join-Path $previous 'daemon-task.xml'
$taskState = Join-Path $previous 'daemon-state.txt'
$taskEnabled = Join-Path $previous 'daemon-enabled.txt'
$daemon = Join-Path $Root 'beecodeai.exe'
$desktop = Join-Path $Root 'beecodeai-desktop.exe'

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

function Stop-Desktop {
  $resolved = [IO.Path]::GetFullPath($desktop)
  $processes = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $resolved
  })
  foreach ($process in $processes) {
    Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
  }
}

function Register-TaskIfMissing {
  if ($null -ne (Get-Task)) { return }
  $action = New-ScheduledTaskAction -Execute $desktop -Argument '--daemon-host' -WorkingDirectory $Root
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'BeeCodeAI user daemon' -Force | Out-Null
}

switch ($Phase) {
  'snapshot' {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    $task = Get-Task
    if ($null -ne $task) {
      Export-ScheduledTask -TaskName $TaskName -TaskPath $task.TaskPath | Set-Content -LiteralPath (Join-Path $staging 'daemon-task.xml') -Encoding UTF8
      [string]$task.State | Set-Content -LiteralPath (Join-Path $staging 'daemon-state.txt') -Encoding UTF8
      [string][bool]$task.Settings.Enabled | Set-Content -LiteralPath (Join-Path $staging 'daemon-enabled.txt') -Encoding UTF8
    }
    if (Test-Path -LiteralPath $daemon -PathType Leaf) { Copy-Item -LiteralPath $daemon -Destination (Join-Path $staging 'beecodeai.exe') -Force }
    if (Test-Path -LiteralPath $desktop -PathType Leaf) { Copy-Item -LiteralPath $desktop -Destination (Join-Path $staging 'beecodeai-desktop.exe') -Force }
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
    Stop-Desktop
    Stop-Task
  }
  'register' {
    Register-TaskIfMissing
  }
  'validate' {
    if (-not (Test-Path -LiteralPath $daemon -PathType Leaf)) { throw 'Installed daemon executable is missing' }
    if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Installed desktop executable is missing' }
    if ($BuildId) {
      $daemonBuildId = (& $daemon --version 2>$null | Out-String).Trim()
      $desktopBuildId = (& $desktop --build-id 2>$null | Out-String).Trim()
      if ($daemonBuildId -ne $BuildId) { throw "Installed daemon Build ID mismatch: $daemonBuildId" }
      if ($desktopBuildId -ne $BuildId) { throw "Installed Desktop Build ID mismatch: $desktopBuildId" }
    }
    if (Test-Path -LiteralPath $taskXml) {
      $enabled = (Get-Content -Raw -LiteralPath $taskEnabled).Trim() -eq 'True'
      if ($enabled) { Enable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null }
      else { Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null }
    }
    if ((Test-Path -LiteralPath $taskState) -and (Get-Content -Raw -LiteralPath $taskState).Trim() -eq 'Running') {
      Enable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null
      Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
      for ($i = 0; $i -lt 60; $i++) {
        $health = $false
        try { $health = (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:9690/api/daemon/status' -TimeoutSec 1).StatusCode -eq 200 } catch {}
        if ($health) { break }
        Start-Sleep -Milliseconds 250
        if ($i -eq 59) { throw 'Restored BeeCodeAI task did not become healthy within 15 seconds' }
      }
    }
  }
  'cleanup' {
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
  }
  'rollback' {
    if (-not (Test-Path -LiteralPath $complete -PathType Leaf)) { throw 'BeeCodeAI rollback snapshot is incomplete' }
    Stop-Desktop
    Stop-Task
    $oldDaemon = Join-Path $previous 'beecodeai.exe'
    $oldDesktop = Join-Path $previous 'beecodeai-desktop.exe'
    if (Test-Path -LiteralPath $oldDaemon -PathType Leaf) { Copy-Item -LiteralPath $oldDaemon -Destination $daemon -Force }
    if (Test-Path -LiteralPath $oldDesktop -PathType Leaf) { Copy-Item -LiteralPath $oldDesktop -Destination $desktop -Force }
    else { Remove-Item -LiteralPath $desktop -Force -ErrorAction SilentlyContinue }
    if (-not (Test-Path -LiteralPath $oldDaemon -PathType Leaf)) { Remove-Item -LiteralPath $daemon -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $taskXml -PathType Leaf) {
      Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath $taskXml) -Force | Out-Null
      if ((Get-Content -Raw -LiteralPath $taskEnabled).Trim() -eq 'True') { Enable-ScheduledTask -TaskName $TaskName | Out-Null } else { Disable-ScheduledTask -TaskName $TaskName | Out-Null }
      if ((Get-Content -Raw -LiteralPath $taskState).Trim() -eq 'Running') { Start-ScheduledTask -TaskName $TaskName }
    }
  }
}
