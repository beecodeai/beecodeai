param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Install", "Uninstall")]
  [string]$Action,
  [string]$ServerUrl,
  [long]$ComputerId
)

$ErrorActionPreference = "Stop"
$Source = Join-Path $PSScriptRoot "beecodeai.exe"
$BinDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\bin"
$Destination = Join-Path $BinDirectory "beecodeai.exe"

function Update-UserPath([bool]$Add) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @($current -split ";" | Where-Object { $_ -and $_ -ne $BinDirectory })
  if ($Add) { $entries += $BinDirectory }
  [Environment]::SetEnvironmentVariable("Path", ($entries -join ";"), "User")
}

if ($Action -eq "Uninstall") {
  if (Test-Path -LiteralPath $Destination) {
    try {
      Remove-Item -Force -ErrorAction Stop $Destination
    } catch {
      throw "Cannot remove $Destination. Stop the running Daemon and retry. $($_.Exception.Message)"
    }
  }
  Update-UserPath $false
  Write-Host "BeeCodeAI Daemon uninstalled; data kept at $HOME\.beecodeai-v6"
  exit 0
}

if (-not $ServerUrl) { throw "-ServerUrl is required" }
if ($ComputerId -le 0) { throw "-ComputerId must be a positive integer" }
if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
  throw "beecodeai.exe must be next to install.ps1"
}

New-Item -ItemType Directory -Force -Path $BinDirectory | Out-Null
try {
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
} catch {
  throw "Cannot replace $Destination. Stop the running Daemon and retry. $($_.Exception.Message)"
}
Update-UserPath $true
$env:BEECODEAI_ENV = "v6"
& $Destination config set-computer --computer-id $ComputerId --server-url $ServerUrl
if ($LASTEXITCODE -ne 0) { throw "BeeCodeAI configuration failed with exit code $LASTEXITCODE" }
& $Destination --version
if ($LASTEXITCODE -ne 0) { throw "BeeCodeAI executable check failed with exit code $LASTEXITCODE" }
Write-Host "BeeCodeAI installed: $Destination"
Write-Host 'Run: $env:BEECODEAI_ENV = "v6"; beecodeai daemon run'
