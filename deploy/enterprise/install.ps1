# BeeCodeAI daemon installer, published at /dl/<buildId>/install.ps1.
#
# 在线: .\install.ps1 -Server <serverUrl> -Build <buildId> -Config <配置码>
# 离线: .\install.ps1 -Config <配置码>   （脚本同目录有 metadata.json 与 BeeCodeAI-Setup.exe）
#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$Server,
  [string]$Build,
  [string]$Config
)

$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
  Write-Error "BeeCodeAI install failed: $Message"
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

# 安装必须使用 NSIS 安装器 target；裸 daemon exe（windows-x64）只供 hostSync 原地替换。
$target = $metadata.targets | Where-Object { $_.target -eq 'windows-x64-setup' } | Select-Object -First 1
if (-not $target) { Fail 'metadata.json 不含 target: windows-x64-setup' }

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

  # 新安装以当前用户权限运行（安装器 RequestExecutionLevel user，零提权、不弹 UAC）。
  $process = Start-Process -FilePath $setup -ArgumentList @('/S', '--config', $Config) -Wait -PassThru
  if ($process.ExitCode -ne 0) { Fail ('BeeCodeAI-Setup.exe 退出码 ' + $process.ExitCode) }
} finally {
  Remove-Item -Path $setup -Force -ErrorAction SilentlyContinue
}
Write-Host 'BeeCodeAI daemon installed.'
