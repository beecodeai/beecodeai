import type { DaemonArtifactMetadata } from './daemon-artifacts.js'
import { findArtifactFile } from './daemon-artifacts.js'

/**
 * Server 生成的 daemon 安装引导脚本（GET /install.sh、GET /install.ps1）。
 *
 * 引导只做「CLI 落盘之前无法做的事」：认平台/架构 → 下载裸 daemon + 裸 desktop →
 * 校验 sha256 → 交给 daemon install。serverUrl/buildId/deployment 与文件身份在请求时
 * 由 Server 从当前 metadata 解析后烧进脚本；脚本不解析 JSON。
 */

export const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

const POSIX_TARGETS = [
  { platform: 'linux', arch: 'x64', key: 'linux-x64' },
  { platform: 'linux', arch: 'arm64', key: 'linux-arm64' },
  { platform: 'macos', arch: 'x64', key: 'macos-x64' },
  { platform: 'macos', arch: 'arm64', key: 'macos-arm64' },
] as const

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

/** 生成 POSIX 最小引导脚本。没有可用的 daemon/desktop 组合时返回 null。 */
export function buildPosixInstallBootstrap(
  input: DaemonInstallBootstrapInput & { deployment: string },
): string | null {
  const cases: string[] = []
  for (const spec of POSIX_TARGETS) {
    const daemon = findArtifactFile(input.metadata, 'daemon', spec.platform, spec.arch)
    const desktop = findArtifactFile(input.metadata, 'desktop', spec.platform, spec.arch)
    if (!daemon || !desktop) continue
    cases.push(
      `  ${spec.key}) DAEMON_FILE=${shellQuote(daemon.file)}; DAEMON_SHA=${shellQuote(daemon.sha256)}; DESKTOP_FILE=${shellQuote(desktop.file)}; DESKTOP_SHA=${shellQuote(desktop.sha256)} ;;`,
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
    'curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60 "$SERVER/dl/$BUILD/$DAEMON_FILE" -o "$TMP/beecodeai"',
    'curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60 "$SERVER/dl/$BUILD/$DESKTOP_FILE" -o "$TMP/beecodeai-desktop"',
    'if command -v sha256sum >/dev/null 2>&1; then',
    '  DAEMON_ACTUAL=$(sha256sum "$TMP/beecodeai" | awk \'{print $1}\')',
    '  DESKTOP_ACTUAL=$(sha256sum "$TMP/beecodeai-desktop" | awk \'{print $1}\')',
    'elif command -v shasum >/dev/null 2>&1; then',
    '  DAEMON_ACTUAL=$(shasum -a 256 "$TMP/beecodeai" | awk \'{print $1}\')',
    '  DESKTOP_ACTUAL=$(shasum -a 256 "$TMP/beecodeai-desktop" | awk \'{print $1}\')',
    'else',
    '  echo "艺爪编程 install failed: sha256sum or shasum is required" >&2; exit 1',
    'fi',
    '[ "$DAEMON_ACTUAL" = "$DAEMON_SHA" ] || { echo "艺爪编程 install failed: $DAEMON_FILE sha256 校验失败" >&2; exit 1; }',
    '[ "$DESKTOP_ACTUAL" = "$DESKTOP_SHA" ] || { echo "艺爪编程 install failed: $DESKTOP_FILE sha256 校验失败" >&2; exit 1; }',
    'chmod +x "$TMP/beecodeai" "$TMP/beecodeai-desktop"',
    '"$TMP/beecodeai" daemon install --deployment "$DEPLOYMENT" --desktop-executable "$TMP/beecodeai-desktop" "$@"',
    `echo "艺爪编程接入器（\${DEPLOYMENT}）安装完成"`,
    '',
  ].join('\n')
}

/** 生成 Windows 自动化安装引导脚本（GET /install.ps1）。没有 setup 时返回 null。 */
export function buildWindowsInstallBootstrap(
  input: DaemonInstallBootstrapInput & { deployment: string },
): string | null {
  const setup = findArtifactFile(input.metadata, 'setup', 'windows', 'x64')
  if (!setup) return null
  // setup 对外就是 ZIP：下载后先验 ZIP，再解压运行里面的安装程序。
  const url = `${input.serverUrl}/dl/${input.buildId}/${setup.file}`
  const zipName = setup.file
  const exeName = zipName.replace(/\.zip$/i, '.exe')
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
      `$zip = Join-Path $env:TEMP ${powershellQuote(zipName)}`,
      "$extract = Join-Path $env:TEMP ('beecodeai-setup-' + [guid]::NewGuid())",
      'try {',
      `  Invoke-WebRequest -Uri ${powershellQuote(url)} -OutFile $zip -UseBasicParsing`,
      '  $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()',
      `  if ($actual -ne ${powershellQuote(setup.sha256)}) { Fail ${powershellQuote(`${zipName} sha256 校验失败`)} }`,
      '  Expand-Archive -Path $zip -DestinationPath $extract -Force',
      `  $setup = Join-Path $extract ${powershellQuote(exeName)}`,
      "  if (-not (Test-Path $setup)) { Fail 'ZIP 里没有找到安装程序' }",
      "  $process = Start-Process -FilePath $setup -ArgumentList @('--silent') -Wait -PassThru",
      `  if ($process.ExitCode -ne 0) { Fail (${powershellQuote(`${exeName} 退出码 `)} + $process.ExitCode) }`,
      "  if (-not (Test-Path (Join-Path $daemonDir 'beecodeai.exe'))) {",
      '    New-Item -ItemType Directory -Force -Path $daemonDir | Out-Null',
      "    Copy-Item (Join-Path $desktopDir 'current\\daemon\\beecodeai.exe') (Join-Path $daemonDir 'beecodeai.exe')",
      '  }',
      "  Set-Content -NoNewline -Path (Join-Path $daemonDir 'deployment') -Value $Deployment",
      "  $daemon = Join-Path $daemonDir 'beecodeai.exe'",
      "  & $daemon daemon install --deployment $Deployment --no-start --config $Config --desktop-executable (Join-Path $desktopDir 'current\\beecodeai-desktop.exe')",
      "  if ($LASTEXITCODE -ne 0) { Fail ('daemon install 退出码 ' + $LASTEXITCODE) }",
      '  & $daemon daemon start',
      "  if ($LASTEXITCODE -ne 0) { Fail ('daemon start 退出码 ' + $LASTEXITCODE + '；文件与配置已保留，登录后会自动启动') }",
      '} finally {',
      '  Remove-Item -Path $zip -Force -ErrorAction SilentlyContinue',
      '  Remove-Item -Path $extract -Recurse -Force -ErrorAction SilentlyContinue',
      '}',
      'Write-Host "艺爪编程接入器（$Deployment）已安装并启动"',
      '',
    ].join('\n')
  )
}
