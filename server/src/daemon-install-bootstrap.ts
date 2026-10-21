import type { DaemonArtifactMetadata } from './daemon-artifacts.js'

/**
 * Server 生成的 daemon 安装引导脚本（GET /install.sh、GET /install.ps1）。
 *
 * 引导只做「CLI 落盘之前无法做的事」：认平台 → 下载平台包 → 校验 sha256 → 整包解压
 * （beecodeai；Linux/macOS 包同时含 host `beecodeai-desktop`，与 daemon 同目录，校验其存在）→ 交给
 * `daemon install`。serverUrl/buildId/deployment 与各 target 的
 * file+sha256 在请求时由 Server 用 TS 从最新 metadata 解析后烧进脚本，脚本不解析 JSON、
 * 不额外下载 sha 文件。旧命令形状（--server/--build/--deployment、/dl/<buildId>/install.sh
 * 作为用户入口）不再生成。
 */

/** 部署代号与 daemon 的 validateDeploymentCode 同口径：小写字母数字与连字符，不以连字符开头。 */
export const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

/** POSIX 引导支持的目标：canonical target 名 → uname 分支与解包格式。 */
const POSIX_TARGETS = [
  { target: 'linux-x64', key: 'linux-x64', format: 'tar' },
  { target: 'linux-arm64', key: 'linux-arm64', format: 'tar' },
  { target: 'macos-x64', key: 'macos-x64', format: 'zip' },
  { target: 'macos-arm64', key: 'macos-arm64', format: 'zip' },
] as const

/** Windows 首次安装用 Velopack Setup；裸 daemon exe 归 hostSync 原地升级。 */
const WINDOWS_SETUP_TARGET = 'windows-x64-setup'

/** POSIX shell 单引号字面量，内部单引号转义为 '\''。 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** PowerShell 单引号字面量，内部单引号翻倍。 */
export function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export interface DaemonInstallBootstrapInput {
  /** 已规范化为 origin 的 Server 地址。 */
  serverUrl: string
  buildId: string
  metadata: DaemonArtifactMetadata
}

/**
 * 生成 POSIX 最小引导脚本。metadata 不含任何 POSIX target 时返回 null（调用方按无制品处理）。
 */
export function buildPosixInstallBootstrap(
  input: DaemonInstallBootstrapInput & { deployment: string },
): string | null {
  const byTarget = new Map(input.metadata.targets.map((target) => [target.target, target]))
  const cases: string[] = []
  for (const spec of POSIX_TARGETS) {
    const target = byTarget.get(spec.target)
    if (!target) continue
    cases.push(
      `  ${spec.key}) FILE=${shellQuote(target.file)}; SHA=${shellQuote(target.sha256)}; FMT=${spec.format} ;;`,
    )
  }
  if (cases.length === 0) return null
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `SERVER=${shellQuote(input.serverUrl)}`,
    `BUILD=${shellQuote(input.buildId)}`,
    `DEPLOYMENT=${shellQuote(input.deployment)}`,
    'case "$(uname -s)" in',
    '  Linux) OS=linux ;;',
    '  Darwin) OS=macos ;;',
    '  *) echo "艺爪编程 install failed: unsupported operating system: $(uname -s)" >&2; exit 1 ;;',
    'esac',
    'case "$(uname -m)" in',
    '  x86_64|amd64) ARCH=x64 ;;',
    '  arm64|aarch64) ARCH=arm64 ;;',
    '  *) echo "艺爪编程 install failed: unsupported CPU architecture: $(uname -m)" >&2; exit 1 ;;',
    'esac',
    'case "$OS-$ARCH" in',
    ...cases,
    '  *) echo "艺爪编程 install failed: unsupported target: $OS-$ARCH" >&2; exit 1 ;;',
    'esac',
    'command -v curl >/dev/null 2>&1 || { echo "艺爪编程 install failed: curl is required" >&2; exit 1; }',
    'TMP=$(mktemp -d)',
    'trap \'rm -rf "$TMP"\' EXIT',
    'curl -fsSL "$SERVER/dl/$BUILD/$FILE" -o "$TMP/pkg"',
    'if command -v sha256sum >/dev/null 2>&1; then',
    '  ACTUAL=$(sha256sum "$TMP/pkg" | awk \'{print $1}\')',
    'elif command -v shasum >/dev/null 2>&1; then',
    '  ACTUAL=$(shasum -a 256 "$TMP/pkg" | awk \'{print $1}\')',
    'else',
    '  echo "艺爪编程 install failed: sha256sum or shasum is required" >&2; exit 1',
    'fi',
    '[ "$ACTUAL" = "$SHA" ] || { echo "艺爪编程 install failed: $FILE sha256 校验失败" >&2; exit 1; }',
    'if [ "$FMT" = tar ]; then',
    '  tar -xzf "$TMP/pkg" -C "$TMP"',
    'else',
    '  command -v unzip >/dev/null 2>&1 || { echo "艺爪编程 install failed: unzip is required" >&2; exit 1; }',
    '  unzip -o -q "$TMP/pkg" -d "$TMP"',
    'fi',
    'case "$OS" in',
    '  linux|macos)',
    '    [ -f "$TMP/beecodeai-desktop" ] || { echo "艺爪编程 install failed: $OS 包缺少 host: beecodeai-desktop" >&2; exit 1; } ;;',
    'esac',
    'chmod +x "$TMP/beecodeai"',
    '"$TMP/beecodeai" daemon install --deployment "$DEPLOYMENT" "$@"',
    '',
  ].join('\n')
}

/**
 * 生成 Windows 自动化安装引导脚本（GET /install.ps1）。metadata 不含 windows-x64-setup 时
 * 返回 null（调用方按无制品处理）。部署代号由 Setup 打包期烧入，这里只做提示与自描述。
 */
export function buildWindowsInstallBootstrap(
  input: DaemonInstallBootstrapInput & { deployment: string },
): string | null {
  const target = input.metadata.targets.find(
    (candidate) => candidate.target === WINDOWS_SETUP_TARGET,
  )
  if (!target) return null
  // 磁盘文件名由打包侧断言为纯 ASCII，URL 直接拼接即可，不做编码。
  const url = `${input.serverUrl}/dl/${input.buildId}/${target.file}`
  return (
    '\uFEFF' +
    [
      '#Requires -Version 5.1',
      '[CmdletBinding()]',
      'param([string]$Config)',
      `$Deployment = ${powershellQuote(input.deployment)}`,
      "$ErrorActionPreference = 'Stop'",
      'function Fail([string]$Message) { Write-Error "艺爪编程 install failed: $Message"; exit 1 }',
      "if (-not $Config) { Fail '必须提供 -Config <配置码>' }",
      "$desktopDir = Join-Path $env:LOCALAPPDATA ('BeeCodeAI-Desktop-' + $Deployment)",
      "$daemonDir = Join-Path $env:LOCALAPPDATA ('BeeCodeAI-' + $Deployment)",
      `$setup = Join-Path $env:TEMP ${powershellQuote(target.file)}`,
      'try {',
      `  Invoke-WebRequest -Uri ${powershellQuote(url)} -OutFile $setup -UseBasicParsing`,
      '  $actual = (Get-FileHash -Algorithm SHA256 -Path $setup).Hash.ToLowerInvariant()',
      `  if ($actual -ne ${powershellQuote(target.sha256)}) { Fail ${powershellQuote(`${target.file} sha256 校验失败`)} }`,
      "  $process = Start-Process -FilePath $setup -ArgumentList @('--silent') -Wait -PassThru",
      `  if ($process.ExitCode -ne 0) { Fail (${powershellQuote(`${target.file} 退出码 `)} + $process.ExitCode) }`,
      "  if (-not (Test-Path (Join-Path $daemonDir 'beecodeai.exe'))) {",
      '    New-Item -ItemType Directory -Force -Path $daemonDir | Out-Null',
      "    Copy-Item (Join-Path $desktopDir 'current\\daemon\\beecodeai.exe') (Join-Path $daemonDir 'beecodeai.exe')",
      '  }',
      "  Set-Content -NoNewline -Path (Join-Path $daemonDir 'deployment') -Value $Deployment",
      "  $daemon = Join-Path $daemonDir 'beecodeai.exe'",
      "  & $daemon daemon install --deployment $Deployment --no-start --config $Config --host-executable (Join-Path $desktopDir 'current\\beecodeai-desktop.exe')",
      "  if ($LASTEXITCODE -ne 0) { Fail ('daemon install 退出码 ' + $LASTEXITCODE) }",
      '  & $daemon daemon start',
      "  if ($LASTEXITCODE -ne 0) { Fail ('daemon start 退出码 ' + $LASTEXITCODE + '；文件与配置已保留，登录后会自动启动') }",
      '} finally {',
      '  Remove-Item -Path $setup -Force -ErrorAction SilentlyContinue',
      '}',
      'Write-Host "艺爪编程 daemon ($Deployment) installed and started."',
      '',
    ].join('\n')
  )
}
