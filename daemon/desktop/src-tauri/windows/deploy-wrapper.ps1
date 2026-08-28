param(
  [Parameter(Mandatory = $true)][string]$ControllerPath,
  [Parameter(Mandatory = $true)][string]$RequestPath,
  [Parameter(Mandatory = $true)][string]$EvidencePath,
  [ValidateRange(1000, 3600000)][int]$TimeoutMilliseconds = 300000
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ControllerPath -PathType Leaf)) { throw "Controller is missing: $ControllerPath" }
if (-not (Test-Path -LiteralPath $RequestPath -PathType Leaf)) { throw "Request is missing: $RequestPath" }
$request = Get-Content -Raw -LiteralPath $RequestPath
if ([string]::IsNullOrWhiteSpace($request)) { throw 'Request is empty' }

$parent = Split-Path -Parent ([IO.Path]::GetFullPath($EvidencePath))
New-Item -ItemType Directory -Force -Path $parent | Out-Null
$stderrPath = "$EvidencePath.stderr"
$psi = [Diagnostics.ProcessStartInfo]::new()
$psi.FileName = 'powershell.exe'
$psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$ControllerPath`""
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$process = [Diagnostics.Process]::new()
$process.StartInfo = $psi
if (-not $process.Start()) { throw 'Unable to start acceptance controller' }
$process.StandardInput.Write($request)
$process.StandardInput.Close()
if (-not $process.WaitForExit($TimeoutMilliseconds)) {
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $killOutput = & taskkill.exe /PID $process.Id /T /F 2>&1
    $killExitCode = $LASTEXITCODE
  } catch {
    $killOutput = @($_ | Out-String)
    $killExitCode = 1
  } finally {
    $ErrorActionPreference = $previousErrorActionPreference
  }
  $killed = $killExitCode -eq 0
  $killMessage = ($killOutput | Out-String).Trim()
  $timeout = [ordered]@{
    ok = $false
    error = "controller timed out after ${TimeoutMilliseconds}ms"
    processTreeKilled = $killed
    processTreeKillExitCode = $killExitCode
  }
  if ($killMessage) { $timeout.processTreeKillOutput = $killMessage }
  $timeout | ConvertTo-Json -Compress | Set-Content -LiteralPath $EvidencePath -Encoding utf8
  @("controller timed out after ${TimeoutMilliseconds}ms", "processTreeKilled=$killed", $killMessage) |
    Set-Content -LiteralPath $stderrPath -Encoding utf8
  exit 124
}
$stdout = $process.StandardOutput.ReadToEnd()
$stderr = $process.StandardError.ReadToEnd()
$stderr | Set-Content -LiteralPath $stderrPath -Encoding utf8
if ([string]::IsNullOrWhiteSpace($stdout)) {
  $failure = [ordered]@{ ok = $false; error = "controller exited with code $($process.ExitCode)"; stderrFile = $stderrPath }
  $failure | ConvertTo-Json -Compress | Set-Content -LiteralPath $EvidencePath -Encoding utf8
} else {
  $stdout | Set-Content -LiteralPath $EvidencePath -Encoding utf8
}
if ($process.ExitCode -ne 0) { exit $process.ExitCode }
