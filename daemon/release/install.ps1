$ErrorActionPreference = "Stop"
$ForwardedArgs = @($args)
$Source = Join-Path $PSScriptRoot "beecodeai.exe"
$BinDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\bin"
$Destination = Join-Path $BinDirectory "beecodeai.exe"
$StageDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.install-staging"
$Backup = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.previous\beecodeai.exe"
$TaskBackup = Join-Path $env:LOCALAPPDATA "BeeCodeAI\.previous\daemon-task.xml"
$TaskName = "BeeCodeAI Daemon v6"

if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
  throw "beecodeai.exe must be next to install.ps1"
}

New-Item -ItemType Directory -Force -Path $BinDirectory | Out-Null
$previousTask = $null
try {
  $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $existingTask) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TaskBackup) | Out-Null
    Export-ScheduledTask -TaskName $TaskName -TaskPath $existingTask.TaskPath | Set-Content -LiteralPath $TaskBackup -Encoding UTF8
    $previousTask = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath $existingTask.TaskPath
  }
} catch {
  throw "Unable to snapshot the existing BeeCodeAI task before upgrade: $($_.Exception.Message)"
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
} catch {
  $failure = $_.Exception.Message
  try {
    & $Destination daemon stop 2>$null
    if (Test-Path -LiteralPath $Backup -PathType Leaf) {
      Copy-Item -LiteralPath $Backup -Destination $Destination -Force
    }
    if (Test-Path -LiteralPath $TaskBackup -PathType Leaf) {
      Register-ScheduledTask -TaskName $TaskName -Xml (Get-Content -Raw -LiteralPath $TaskBackup) -Force | Out-Null
      if ($null -ne $previousTask -and $previousTask.LastTaskResult -eq 0) {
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
