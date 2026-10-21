# BeeCodeAI daemon installer, published at /dl/<buildId>/install.ps1.
#
# 在线: .\install.ps1 -Server <serverUrl> -Build <buildId> -Config <配置码>
# 离线: .\install.ps1 -Config <配置码>   （脚本同目录有 metadata.json 与安装包）
#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$Server,
  [string]$Build,
  [string]$Config
)

$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
  Write-Error "艺爪编程 install failed: $Message"
  exit 1
}

if ($Server) {
  if (-not $Build) { Fail '在线模式必须提供 -Build <buildId>' }
  $base = $Server.TrimEnd('/') + '/dl/' + $Build
  try {
    $metadata = Invoke-RestMethod -Uri ($base + '/metadata.json') -UseBasicParsing
  } catch {
    Fail ('无法下载 ' + $base + '/metadata.json')
  }
} else {
  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $metadataPath = Join-Path $scriptDir 'metadata.json'
  if (-not (Test-Path $metadataPath)) {
    Fail ('脚本同目录缺少 metadata.json: ' + $metadataPath)
  }
  $metadata = Get-Content -Raw -Path $metadataPath | ConvertFrom-Json
  $base = $scriptDir
}

if (-not $Build) { $Build = $metadata.buildId }
if (-not $Config) { Fail '必须提供 -Config <配置码>' }

# 安装必须使用 Velopack Setup target；裸 daemon exe（windows-x64）只供 hostSync 原地替换。
$target = $metadata.targets | Where-Object { $_.target -eq 'windows-x64-setup' } | Select-Object -First 1
if (-not $target) { Fail 'metadata.json 不含 target: windows-x64-setup' }
$Deployment = $target.deployment
if (-not $Deployment) { Fail 'metadata.json 的 windows-x64-setup 缺少 deployment' }

$setup = Join-Path $env:TEMP ('BeeCodeAI-Setup-' + $Build + '.exe')
try {
  if ($Server) {
    try {
      Invoke-WebRequest -Uri ($base + '/' + $target.file) -OutFile $setup -UseBasicParsing
    } catch {
      Fail ('无法下载 ' + $target.file)
    }
  } else {
    $source = Join-Path $scriptDir $target.file
    if (-not (Test-Path $source)) { Fail ('同目录缺少 ' + $target.file) }
    Copy-Item -Path $source -Destination $setup -Force
  }

  $actual = (Get-FileHash -Algorithm SHA256 -Path $setup).Hash.ToLowerInvariant()
  if ($actual -ne $target.sha256) { Fail ($target.file + ' sha256 校验失败') }

  # Velopack Setup 零提权、当前用户安装；--silent 不启动 GUI（随后由脚本配置并启动 daemon）。
  $process = Start-Process -FilePath $setup -ArgumentList @('--silent') -Wait -PassThru
  if ($process.ExitCode -ne 0) { Fail ($target.file + ' 退出码 ' + $process.ExitCode) }
  $desktopDir = Join-Path $env:LOCALAPPDATA ('BeeCodeAI-Desktop-' + $Deployment)
  $daemonDir = Join-Path $env:LOCALAPPDATA ('BeeCodeAI-' + $Deployment)
  if (-not (Test-Path (Join-Path $daemonDir 'beecodeai.exe'))) {
    New-Item -ItemType Directory -Force -Path $daemonDir | Out-Null
    Copy-Item (Join-Path $desktopDir 'current\daemon\beecodeai.exe') (Join-Path $daemonDir 'beecodeai.exe')
  }
  Set-Content -NoNewline -Path (Join-Path $daemonDir 'deployment') -Value $Deployment
  $daemon = Join-Path $daemonDir 'beecodeai.exe'
  & $daemon daemon install --deployment $Deployment --no-start --config $Config --host-executable (Join-Path $desktopDir 'current\beecodeai-desktop.exe')
  if ($LASTEXITCODE -ne 0) { Fail ('daemon install 退出码 ' + $LASTEXITCODE) }
  # --no-start 先保证配置落盘；配置就绪后必须启动并等待 ready，静默安装才算完成。
  & $daemon daemon start
  if ($LASTEXITCODE -ne 0) { Fail ('daemon start 退出码 ' + $LASTEXITCODE + '；文件与配置已保留，登录后会自动启动') }
} finally {
  Remove-Item -Path $setup -Force -ErrorAction SilentlyContinue
}
Write-Host '艺爪编程 daemon installed and started.'
