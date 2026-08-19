param(
[Parameter(Mandatory = $true)][ValidateSet('snapshot', 'stop', 'validate', 'cleanup', 'rollback')][string]$Phase,
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$TaskName = 'BeeCodeAI Daemon v6'
)

$ErrorActionPreference = 'Stop'
$previous = Join-Path $Root '.previous'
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

switch ($Phase) {
  'snapshot' {
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $previous | Out-Null
    $task = Get-Task
    if ($null -ne $task) {
      Export-ScheduledTask -TaskName $TaskName -TaskPath $task.TaskPath | Set-Content -LiteralPath $taskXml -Encoding UTF8
      [string]$task.State | Set-Content -LiteralPath $taskState -Encoding UTF8
      [string][bool]$task.Settings.Enabled | Set-Content -LiteralPath $taskEnabled -Encoding UTF8
    }
    if (Test-Path -LiteralPath $daemon -PathType Leaf) { Copy-Item -LiteralPath $daemon -Destination (Join-Path $previous 'beecodeai.exe') -Force }
    if (Test-Path -LiteralPath $desktop -PathType Leaf) { Copy-Item -LiteralPath $desktop -Destination (Join-Path $previous 'beecodeai-desktop.exe') -Force }
  }
  'stop' {
    Stop-Desktop
    Stop-Task
  }
  'validate' {
    if (-not (Test-Path -LiteralPath $daemon -PathType Leaf)) { throw 'Installed daemon executable is missing' }
    if (-not (Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Installed desktop executable is missing' }
  }
  'cleanup' {
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
  }
  'rollback' {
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
