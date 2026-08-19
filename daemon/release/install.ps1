$ErrorActionPreference = "Stop"
$ForwardedArgs = @($args)
$Source = Join-Path $PSScriptRoot "beecodeai.exe"
$BinDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\bin"
$Destination = Join-Path $BinDirectory "beecodeai.exe"
$StageDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.install-staging"
$Backup = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.previous\beecodeai.exe"
$TaskBackup = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.previous\daemon-task.xml"
$ConfigPath = Join-Path $env:USERPROFILE ".beecodeai-v6\daemon-config.json"
$ConfigBackup = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.previous\daemon-config.json"
$TaskName = "BeeCodeAI Daemon v6"

if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
  throw "beecodeai.exe must be next to install.ps1"
}

New-Item -ItemType Directory -Force -Path $BinDirectory | Out-Null
$previousTask = $null
$previousState = $null
$previousEnabled = $null
try {
  $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $existingTask) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TaskBackup) | Out-Null
    Export-ScheduledTask -TaskName $TaskName -TaskPath $existingTask.TaskPath | Set-Content -LiteralPath $TaskBackup -Encoding UTF8
    $previousTask = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath $existingTask.TaskPath
    $previousState = [string]$existingTask.State
    $previousEnabled = [bool]$existingTask.Settings.Enabled
  }
  if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ConfigBackup) | Out-Null
    Copy-Item -LiteralPath $ConfigPath -Destination $ConfigBackup -Force
  }
} catch {
  throw "Unable to snapshot the existing BeeCodeAI task before upgrade: $($_.Exception.Message)"
}

if (Test-Path -LiteralPath $Destination -PathType Leaf) {
  & $Destination daemon stop 2>$null
  if ($LASTEXITCODE -ne 0) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
}
New-Item -ItemType Directory -Force -Path $StageDirectory | Out-Null
Copy-Item -LiteralPath $Source -Destination (Join-Path $StageDirectory "beecodeai.exe") -Force
if (Test-Path -LiteralPath $Destination -PathType Leaf) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Backup) | Out-Null
  Copy-Item -LiteralPath $Destination -Destination $Backup -Force
}
Move-Item -LiteralPath (Join-Path $StageDirectory "beecodeai.exe") -Destination $Destination -Force
$env:BEECODEAI_ENV = "v6"
try {
  & $Destination daemon install @ForwardedArgs
  if ($LASTEXITCODE -ne 0) {
    throw "BeeCodeAI daemon install failed with exit code $LASTEXITCODE"
  }
  if ($null -ne $previousEnabled -and -not $previousEnabled) {
    Disable-ScheduledTask -TaskName $TaskName | Out-Null
  }
  if ($null -ne $previousState -and $previousState -ne "Running") {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $Backup, $TaskBackup, $ConfigBackup -Force -ErrorAction SilentlyContinue
} catch {
  $failure = $_.Exception.Message
  try {
    & $Destination daemon stop 2>$null
    if (Test-Path -LiteralPath $Backup -PathType Leaf) {
      Copy-Item -LiteralPath $Backup -Destination $Destination -Force
    }
    if (Test-Path -LiteralPath $ConfigBackup -PathType Leaf) {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ConfigPath) | Out-Null
      Copy-Item -LiteralPath $ConfigBackup -Destination $ConfigPath -Force
    } elseif (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
      Remove-Item -LiteralPath $ConfigPath -Force
    }
    if (Test-Path -LiteralPath $TaskBackup -PathType Leaf) {
      Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath $TaskBackup) -Force | Out-Null
      if ($null -ne $previousEnabled -and $previousEnabled) {
        Enable-ScheduledTask -TaskName $TaskName | Out-Null
      } elseif ($null -ne $previousEnabled) {
        Disable-ScheduledTask -TaskName $TaskName | Out-Null
      }
      if ($previousState -eq "Running") {
        Start-ScheduledTask -TaskName $TaskName
      }
    } else {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
  } catch {
    throw "BeeCodeAI install failed: $failure; rollback also failed: $($_.Exception.Message)"
  }
  throw "BeeCodeAI install failed and was rolled back: $failure"
} finally {
  Remove-Item -LiteralPath $StageDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
