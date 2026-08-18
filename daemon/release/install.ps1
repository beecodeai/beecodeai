$ErrorActionPreference = "Stop"
$ForwardedArgs = @($args)
$Source = Join-Path $PSScriptRoot "beecodeai.exe"
$BinDirectory = Join-Path $env:LOCALAPPDATA "BeeCodeAI\bin"
$Destination = Join-Path $BinDirectory "beecodeai.exe"

if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
  throw "beecodeai.exe must be next to install.ps1"
}

New-Item -ItemType Directory -Force -Path $BinDirectory | Out-Null
Copy-Item -LiteralPath $Source -Destination $Destination -Force
$env:BEECODEAI_ENV = "v6"
& $Destination daemon install @ForwardedArgs
if ($LASTEXITCODE -ne 0) {
  throw "BeeCodeAI daemon install failed with exit code $LASTEXITCODE"
}
