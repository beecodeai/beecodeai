param(
  [Parameter(Mandatory = $true)][string]$ControllerPath,
  [Parameter(Mandatory = $true)][string]$RequestPath,
  [Parameter(Mandatory = $true)][string]$EvidencePath
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $ControllerPath -PathType Leaf)) { throw "Controller is missing: $ControllerPath" }
if (-not (Test-Path -LiteralPath $RequestPath -PathType Leaf)) { throw "Request is missing: $RequestPath" }
$request = Get-Content -Raw -LiteralPath $RequestPath
if ([string]::IsNullOrWhiteSpace($request)) { throw 'Request is empty' }

$parent = Split-Path -Parent ([IO.Path]::GetFullPath($EvidencePath))
New-Item -ItemType Directory -Force -Path $parent | Out-Null
$output = $request | & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ControllerPath
$exitCode = $LASTEXITCODE
$output | Set-Content -LiteralPath $EvidencePath -Encoding utf8
if ($exitCode -ne 0) { exit $exitCode }
