import { getBeecodeaiDir } from '../env-config'
import { RpcError } from '../rpc'
import { isDeepSeekHarnessNodeVersionSupported } from '../runtime/deepseekharness/compatibility'
import {
  type DesktopDeepSeekHarnessProduct,
  type DesktopRuntimeOptions,
  isWindowsArm64,
  resolveDeepSeekHarnessProduct,
  resolveDesktopDeepSeekHarness,
} from '../runtime/deepseekharness/version'
import { canInstallEngineSeparately } from '../runtime/engine-install-support'
import { resolveExternalProduct } from '../runtime/external-product'
import { MANAGED_RUNTIME_MANIFEST } from '../runtime/managed-runtime-manifest'
import { getRuntimeManager } from '../runtime/manager'
import { isPiNodeVersionSupported } from '../runtime/pi/compatibility'
import { compareSemver, extractSemver, isNewerVersion } from '../runtime/version-utils'
import {
  clearLoginEnvironmentCache,
  getLoginEnvironment,
  LoginShellCommandError,
  runLoginShellCommand,
  runLoginShellProcess,
} from './login-shell'

export const INSTALLABLE_RUNTIME_TYPES = [
  'claude',
  'codex',
  'opencode',
  'codebuddy',
  'goose',
  'mimocode',
  'qwencode',
  'pi',
  'kimicode',
  'deepseekharness',
] as const

export type InstallableRuntimeType = (typeof INSTALLABLE_RUNTIME_TYPES)[number]
export type InstallableToolId = InstallableRuntimeType | 'ccusage'

const NPM_REGISTRY = 'https://registry.npmmirror.com'
const GOOSE_REGISTRY = 'https://registry.npmjs.org'
/**
 * npm 12 起默认拦截依赖包的 install 脚本。引擎自己的 postinstall 负责把本机原生
 * 二进制落地（@anthropic-ai/claude-code、opencode-ai 被拦后 CLI 直接报错退出），
 * 所以引擎安装显式放行全部脚本，行为与 npm 11 一致；pi 的依赖脚本非必需，保持
 * --ignore-scripts。
 */
const ALLOW_ALL_SCRIPTS_FLAG = '--dangerously-allow-all-scripts'
/** Pinned Node 24 patch shipped for runtime installs; bump with the daemon release. */
export const NODE_VERSION = '24.21.0'
const NODE_DIST_BASE = `https://registry.npmmirror.com/-/binary/node/v${NODE_VERSION}`
/** Windows npm global prefix root; the same directory holds node.exe and the shims. */
const WINDOWS_PREFIX = '$env:USERPROFILE\\.local'
/**
 * CodeBuddy CLI 固定版本：必须等于 @tencent-ai/agent-sdk 内置 cli/package.json 的版本（有测试断言），
 * 随 SDK 升级一起 bump。install 命令与可更新判定都以此为准，不再跟随 npm latest。
 */
export const CODEBUDDY_CLI_VERSION = '2.168.2'
const LATEST_VERSION_TTL_MS = 5 * 60 * 1000
/** Failed lookups retry sooner than successful ones, so a network blip hides an update briefly. */
const LATEST_VERSION_FAILURE_TTL_MS = 60 * 1000
const KIMI_LATEST_URL = 'https://code.kimi.com/kimi-code/latest'
const MIMO_INSTALLER_URL = 'https://mimo.xiaomi.com/install'

/** 官方 Windows 桌面版安装包；dsh 运行时在它自带的 app.asar 里。 */
const DESKTOP_INSTALLER_URL = 'https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe'

/**
 * 从官方 HTTPS 下载并做一次 Status=Valid 校验（拦“文件损坏/落盘后被改”）；
 * 发布者是谁由官方域名保证，不校验证书 CN/指纹。失败直接抛出，不回退 npm。
 */
function desktopDownloadCommand(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$file=Join-Path $env:TEMP 'dsh-desktop-installer.exe'",
    `Invoke-WebRequest -UseBasicParsing '${DESKTOP_INSTALLER_URL}' -OutFile $file`,
    '$sig=Get-AuthenticodeSignature $file',
    "if ($sig.Status -ne 'Valid') { throw 'installer signature is not valid' }",
  ].join('; ')
}

function desktopInstallCommand(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:TEMP 'dsh-desktop-installer.exe'",
    "$p=Start-Process -FilePath $file -ArgumentList '/S' -PassThru -Wait",
    'if ($p.ExitCode -ne 0) { throw "installer exited with $($p.ExitCode)" }',
    'Remove-Item $file -Force',
  ].join('; ')
}

/** 用户可见一句人话；原始错误留在 detail，进失败详情抽屉。 */
export class DesktopRuntimeInstallError extends Error {
  constructor(readonly detail: string) {
    super('DeepSeek Harness 桌面版安装失败，请重试')
    this.name = 'DesktopRuntimeInstallError'
  }
}

interface NpmVersionSource {
  pkg: string
  registry: string
  /**
   * npm dist-tag used when reading the latest version. The install command for
   * the same runtime must use this tag explicitly; defaults to `latest`.
   */
  tag?: string
  /** 固定版本；设置时不再联网查询 npm latest，直接作为唯一目标版本。 */
  pinnedVersion?: string
}

/** DSH 把 rc/beta 发布到 npm `next`，`latest` 只留给正式版（当前还没有正式版）。 */
const DEEPSEEK_HARNESS_NPM_TAG = 'next'

/** Target-version source for every runtime whose release is published to npm. */
const NPM_VERSION_SOURCES: Partial<Record<InstallableToolId, NpmVersionSource>> = {
  claude: { pkg: '@anthropic-ai/claude-code', registry: NPM_REGISTRY },
  codex: { pkg: '@openai/codex', registry: NPM_REGISTRY },
  opencode: { pkg: 'opencode-ai', registry: NPM_REGISTRY },
  codebuddy: {
    pkg: '@tencent-ai/codebuddy-code',
    registry: NPM_REGISTRY,
    pinnedVersion: CODEBUDDY_CLI_VERSION,
  },
  goose: { pkg: '@aaif/goose-acp', registry: GOOSE_REGISTRY },
  pi: { pkg: '@earendil-works/pi-coding-agent', registry: NPM_REGISTRY },
  deepseekharness: {
    pkg: '@deepseek-ai/dsh',
    registry: NPM_REGISTRY,
    tag: DEEPSEEK_HARNESS_NPM_TAG,
  },
  ccusage: { pkg: 'ccusage', registry: NPM_REGISTRY },
  qwencode: { pkg: '@qwen-code/qwen-code', registry: NPM_REGISTRY },
}

export type ToolInstallPhase = 'queued' | 'preparing' | 'installing' | 'verifying'

export interface ToolInstallState {
  installing: boolean
  phase?: ToolInstallPhase
  elapsedMs?: number
  error?: string
  errorDetail?: string
}

export interface RuntimeInstallTarget {
  latestVersion?: string
  installable: boolean
}

export type ToolInstallOutputHandler = (stream: 'stdout' | 'stderr', text: string) => void

interface InternalToolInstallState {
  installing: boolean
  phase?: ToolInstallPhase
  startedAt?: number
  error?: string
  errorDetail?: string
}

export interface ToolInstallerDependencies {
  platform: NodeJS.Platform
  arch: string
  run(
    command: string,
    env: Readonly<Record<string, string>>,
    label: string,
    onOutput?: ToolInstallOutputHandler,
  ): Promise<void>
  runCapture(command: string, env: Readonly<Record<string, string>>, label: string): Promise<string>
  fetchText(url: string): Promise<string>
  /** 取 JSON（npm registry 的 dist-tag），超时由调用方决定。 */
  fetchJson(url: string, timeoutMs: number): Promise<unknown>
  getEnvironment(): Promise<Readonly<Record<string, string>>>
  clearEnvironment(): void
  resolveVersion(
    command: string,
    env: Readonly<Record<string, string>>,
  ): Promise<string | undefined>
  /** 安装结束（成功或失败）后回调，用于让 runtimeInfo 的版本缓存失效。 */
  onInstallSettled?(toolId: InstallableToolId): void
  /** 测试注入 macOS 桌面版目录；生产不传，默认 /Applications 与 ~/Applications。 */
  desktopApplicationDirs?: string[]
}

const POSIX_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @anthropic-ai/claude-code@latest`,
  codex: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @openai/codex@latest`,
  opencode: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force opencode-ai@latest`,
  codebuddy: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @tencent-ai/codebuddy-code@${CODEBUDDY_CLI_VERSION}`,
  goose: `npm install --global --prefix "$HOME/.local" --registry=${GOOSE_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @aaif/goose-acp@latest`,
  mimocode: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
  qwencode:
    'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest',
  pi: `npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false --registry=${NPM_REGISTRY} --force @earendil-works/pi-coding-agent@latest`,
  kimicode: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  deepseekharness: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @deepseek-ai/dsh@${DEEPSEEK_HARNESS_NPM_TAG}`,
  ccusage: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force ccusage@latest`,
}

const WINDOWS_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @anthropic-ai/claude-code@latest`,
  codex: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @openai/codex@latest`,
  opencode: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force opencode-ai@latest`,
  codebuddy: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @tencent-ai/codebuddy-code@${CODEBUDDY_CLI_VERSION}`,
  goose: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${GOOSE_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @aaif/goose-acp@latest`,
  mimocode:
    "$script=Join-Path $env:TEMP 'mimo-install.ps1'; Invoke-WebRequest https://mimo.xiaomi.com/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  qwencode:
    "$script=Join-Path $env:TEMP 'qwen-install.ps1'; Invoke-WebRequest https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  pi: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @earendil-works/pi-coding-agent@latest`,
  kimicode:
    "$script=Join-Path $env:TEMP 'kimi-code-install.ps1'; Invoke-WebRequest https://code.kimi.com/kimi-code/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  deepseekharness: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force @deepseek-ai/dsh@${DEEPSEEK_HARNESS_NPM_TAG}`,
  ccusage: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} ${ALLOW_ALL_SCRIPTS_FLAG} --force ccusage@latest`,
}

/**
 * Install the pinned Node 24 into the single product bin directory.
 *
 * POSIX extracts to ~/.local/lib/node and links node/npm/npx into ~/.local/bin.
 * Windows extracts the zip into the npm prefix root %USERPROFILE%\.local so
 * node.exe, npm.cmd and the globally installed shims share one PATH entry.
 */
export function nodeInstallCommand(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') {
    const target = arch === 'arm64' ? 'win-arm64' : 'win-x64'
    const file = `node-v${NODE_VERSION}-${target}.zip`
    return [
      "$ErrorActionPreference='Stop'",
      `$file='${file}'`,
      `$base='${NODE_DIST_BASE}'`,
      "$tmp=Join-Path $env:TEMP ('beecodeai-node-' + [guid]::NewGuid().ToString('N'))",
      'New-Item -ItemType Directory -Force -Path $tmp | Out-Null',
      'Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile (Join-Path $tmp $file)',
      'Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt" -OutFile (Join-Path $tmp \'SHASUMS256.txt\')',
      "$line=Get-Content (Join-Path $tmp 'SHASUMS256.txt') | Where-Object { $_ -match [regex]::Escape($file) } | Select-Object -First 1",
      "if (-not $line) { throw 'Node checksum entry not found' }",
      "$expected=(($line -split '\\s+')[0]).ToLower()",
      '$actual=(Get-FileHash (Join-Path $tmp $file) -Algorithm SHA256).Hash.ToLower()',
      "if ($expected -ne $actual) { throw 'Node checksum mismatch' }",
      "$prefix=Join-Path $env:USERPROFILE '.local'",
      'New-Item -ItemType Directory -Force -Path $prefix | Out-Null',
      "$extract=Join-Path $tmp 'extract'",
      'Expand-Archive -Force -Path (Join-Path $tmp $file) -DestinationPath $extract',
      '$inner=Get-ChildItem -Path $extract -Directory | Select-Object -First 1',
      'Copy-Item -Recurse -Force (Join-Path $inner.FullName "*") $prefix',
      'Remove-Item -Recurse -Force $tmp',
    ].join('; ')
  }
  const os = platform === 'darwin' ? 'darwin' : 'linux'
  const target = arch === 'arm64' ? `${os}-arm64` : `${os}-x64`
  const file = `node-v${NODE_VERSION}-${target}.tar.gz`
  const extracted = `node-v${NODE_VERSION}-${target}`
  return [
    'set -e',
    `file='${file}'`,
    `base='${NODE_DIST_BASE}'`,
    'tmp="$(mktemp -d)"',
    'trap \'rm -rf "$tmp"\' EXIT',
    'curl -fsSL "$base/$file" -o "$tmp/$file"',
    'curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"',
    '( cd "$tmp" && expected=$(grep -E "[[:space:]]$file$" SHASUMS256.txt | awk \'{print $1}\') && actual=$({ sha256sum "$file" 2>/dev/null || shasum -a 256 "$file"; } | awk \'{print $1}\') && [ -n "$expected" ] && [ "$expected" = "$actual" ] )',
    'rm -rf "$HOME/.local/lib/node"',
    'mkdir -p "$HOME/.local/lib" "$HOME/.local/bin"',
    'tar -xzf "$tmp/$file" -C "$HOME/.local/lib"',
    `mv "$HOME/.local/lib/${extracted}" "$HOME/.local/lib/node"`,
    'for b in node npm npx; do ln -sf "$HOME/.local/lib/node/bin/$b" "$HOME/.local/bin/$b"; done',
  ].join('; ')
}

function installCommand(platform: NodeJS.Platform, toolId: InstallableToolId): string {
  return platform === 'win32' ? WINDOWS_INSTALL_COMMANDS[toolId] : POSIX_INSTALL_COMMANDS[toolId]
}

/** Whether the install command needs Node/npm available first. */
function isNpmInstallCommand(command: string): boolean {
  return command.startsWith('npm install')
}

export class ToolInstaller {
  private readonly states = new Map<InstallableToolId, InternalToolInstallState>()
  private readonly latestVersions = new Map<InstallableToolId, { at: number; version?: string }>()
  private readonly queue: InstallableToolId[] = []
  private running: InstallableToolId | undefined

  constructor(private readonly dependencies: ToolInstallerDependencies) {}

  getState(toolId: InstallableToolId): ToolInstallState {
    const state = this.states.get(toolId)
    if (!state) return { installing: false }
    return {
      installing: state.installing,
      ...(state.phase ? { phase: state.phase } : {}),
      ...(state.error ? { error: state.error } : {}),
      ...(state.errorDetail ? { errorDetail: state.errorDetail } : {}),
      ...(state.installing && state.startedAt !== undefined
        ? { elapsedMs: Date.now() - state.startedAt }
        : {}),
    }
  }

  isSupported(toolId: InstallableToolId): boolean {
    // 能在这台设备上跑：Android 只放行预装的 pi。
    // 注意这个判据同时决定"引擎列表里出不出现"（Agent 表单），不能拿来当"能否安装"，
    // 否则手机上唯一的引擎会被过滤掉（44613 评审）。
    if (this.dependencies.platform === 'android') return toolId === 'pi'
    // Windows 的 DSH 只有 x64 官方桌面版；daemon 可能是 x64 在 ARM64 上模拟，必须看 OS 架构。
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'win32') {
      return (
        this.dependencies.arch === 'x64' && !isWindowsArm64(process.env, this.dependencies.platform)
      )
    }
    return !(
      this.dependencies.platform === 'win32' &&
      this.dependencies.arch === 'arm64' &&
      ['opencode', 'goose', 'qwencode'].includes(toolId)
    )
  }

  /** 能否单独安装/升级：手机服务端版引擎随 APK 更新（npm 装到 ~/.local/bin，PATH 里没有）。 */
  canInstallSeparately(): boolean {
    return canInstallEngineSeparately(this.dependencies.platform)
  }

  isMacDeepSeekHarness(toolId: InstallableToolId): boolean {
    return toolId === 'deepseekharness' && this.dependencies.platform === 'darwin'
  }

  /**
   * 运行页的 T 与 installable。非 macOS DSH 完全保持原行为；
   * macOS DSH 在这里做 T clamp 和版本缓存窗口保护，避免把旧安装错误或
   * 缓存窗口里的假升级带到其它 runtime。
   */
  runtimeTarget(
    toolId: InstallableToolId,
    selectedVersion: string | undefined,
    rawLatest: string | undefined,
  ): RuntimeInstallTarget {
    if (!this.isSupported(toolId) || !this.canInstallSeparately()) {
      return { latestVersion: rawLatest, installable: false }
    }
    if (!this.isMacDeepSeekHarness(toolId)) {
      return { latestVersion: rawLatest, installable: true }
    }
    const desktop = this.desktopRuntime()
    // 版本缓存窗口：桌面版实时版本已比缓存 V 新，先不提示也不允许升级，等下一次刷新。
    if (desktop && selectedVersion && isNewerVersion(desktop.version, selectedVersion)) {
      return { latestVersion: selectedVersion, installable: false }
    }
    const latestVersion =
      rawLatest && selectedVersion && isNewerVersion(rawLatest, selectedVersion)
        ? rawLatest
        : selectedVersion
    const installable =
      desktop && selectedVersion === desktop.version
        ? isNewerVersion(latestVersion, selectedVersion)
        : true
    return { latestVersion, installable }
  }

  /**
   * 桌面检测必须用注入的 platform/arch，否则 Linux 单测构造的 win32 环境会失真。
   * ARM64 上 daemon 可能是 x64 模拟（dependencies.arch=x64），这里统一成 OS 架构，
   * 避免 status 说“已安装”、会话又说“暂不支持”。
   */
  private desktopOptions(): DesktopRuntimeOptions {
    const platform = this.dependencies.platform
    const arch = isWindowsArm64(process.env, platform) ? 'arm64' : this.dependencies.arch
    return {
      platform,
      arch,
      ...(this.dependencies.desktopApplicationDirs
        ? { applicationDirs: this.dependencies.desktopApplicationDirs }
        : {}),
    }
  }

  /**
   * macOS 已装官方桌面版时，运行时由它提供；Windows 仍走原有桌面版安装分支。
   */
  private desktopRuntime(): DesktopDeepSeekHarnessProduct | undefined {
    if (this.dependencies.platform !== 'darwin') return undefined
    return resolveDesktopDeepSeekHarness(this.desktopOptions())
  }

  /**
   * 运行页的升级目标：macOS 同时看桌面版和 npm 最新版，取较新者；
   * 桌面版版本实时读取，npm 最新版按几分钟缓存。
   */
  async latestVersion(toolId: InstallableToolId): Promise<string | undefined> {
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'darwin') {
      const desktop = this.desktopRuntime()
      const npmLatest = await this.npmLatestVersion(toolId)
      return newerVersion(desktop?.version, npmLatest)
    }
    return this.npmLatestVersion(toolId)
  }

  /** npm 源的 latest；失败也缓存一小段时间，避免 runtimeInfo 高频轮询反复打网络。 */
  private async npmLatestVersion(toolId: InstallableToolId): Promise<string | undefined> {
    const cached = this.latestVersions.get(toolId)
    if (cached) {
      const ttl = cached.version ? LATEST_VERSION_TTL_MS : LATEST_VERSION_FAILURE_TTL_MS
      if (Date.now() - cached.at < ttl) return cached.version
    }
    let version: string | undefined
    try {
      version = await this.resolveLatestVersion(toolId)
    } catch {
      version = undefined
    }
    this.latestVersions.set(toolId, { at: Date.now(), version })
    return version
  }

  install(toolId: InstallableToolId): ToolInstallState {
    if (!this.isSupported(toolId)) {
      throw new RpcError('ToolUnsupported', '此平台暂不支持安装该工具')
    }
    // 同一工具已排队或执行中：幂等返回当前状态，不重复入队。
    if (this.states.get(toolId)?.installing) return this.getState(toolId)
    this.states.set(toolId, { installing: true, phase: 'queued' })
    this.queue.push(toolId)
    this.pump()
    return this.getState(toolId)
  }

  /**
   * 单队列：同一时刻只执行一个安装，结束后自动取下一个。
   * 共享资源（Node 自安装 / npm 前缀 / shell rc）天然不并发；一个失败只结束当前项。
   */
  private pump(): void {
    if (this.running !== undefined) return
    const toolId = this.queue.shift()
    if (toolId === undefined) return
    this.running = toolId
    let phase: ToolInstallPhase = 'preparing'
    const tail = new InstallOutputTail()
    this.states.set(toolId, { installing: true, phase, startedAt: Date.now() })
    void this.performInstall(
      toolId,
      (next) => {
        phase = next
        const current = this.states.get(toolId)
        if (current?.installing) this.states.set(toolId, { ...current, phase: next })
      },
      (stream, text) => tail.append(stream, text),
    )
      .then(() => {
        this.states.set(toolId, { installing: false })
      })
      .catch((error) => {
        this.states.set(toolId, {
          installing: false,
          error: installErrorText(error, tail),
          errorDetail: formatInstallErrorDetail(error, tail, phase),
        })
      })
      .finally(() => {
        this.dependencies.onInstallSettled?.(toolId)
        this.latestVersions.delete(toolId)
        this.running = undefined
        this.pump()
      })
  }

  async status(toolId: InstallableToolId): Promise<{
    installable: boolean
    available: boolean
    version?: string
    installing: boolean
    error?: string
  }> {
    const state = this.getState(toolId)
    // Windows 的 DSH 只认桌面运行时；npm 安装不再作为可用来源。
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'win32') {
      const desktop = resolveDesktopDeepSeekHarness(this.desktopOptions())
      return {
        installable: this.isSupported(toolId) && this.canInstallSeparately(),
        available: desktop !== undefined,
        ...(desktop ? { version: desktop.version } : {}),
        installing: state.installing,
        ...(state.error ? { error: state.error } : {}),
      }
    }
    // macOS：桌面版和 npm 取较新；桌面版当前且无新目标时不提供 npm 安装入口。
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'darwin') {
      try {
        const product = await resolveDeepSeekHarnessProduct(this.desktopOptions())
        if (product) {
          const latest = await this.latestVersion(toolId)
          const target = this.runtimeTarget(toolId, product.version, latest)
          return {
            installable: target.installable,
            available: true,
            version: product.version,
            installing: state.installing,
            ...(state.error ? { error: state.error } : {}),
          }
        }
      } catch {
        // 版本不可用/Node 不兼容时保持 unavailable，交给运行页展示原因与安装入口。
      }
    }
    const env = await this.dependencies.getEnvironment()
    const version = await this.dependencies.resolveVersion(toolCommand(toolId), env)
    return {
      installable: this.isSupported(toolId) && this.canInstallSeparately(),
      available: version !== undefined,
      ...(version ? { version } : {}),
      installing: state.installing,
      ...(state.error ? { error: state.error } : {}),
    }
  }

  private async resolveLatestVersion(toolId: InstallableToolId): Promise<string | undefined> {
    // Windows 的 DSH 不查 npm 版本；桌面版不存在时没有可升级目标。
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'win32') {
      return resolveDesktopDeepSeekHarness(this.desktopOptions())?.version
    }
    const source = NPM_VERSION_SOURCES[toolId]
    if (source) {
      if (source.pinnedVersion) return source.pinnedVersion
      return this.fetchNpmVersion(source)
    }
    if (toolId === 'kimicode') {
      return extractSemver(await this.dependencies.fetchText(KIMI_LATEST_URL))
    }
    if (toolId === 'mimocode') {
      const installer = await this.dependencies.fetchText(MIMO_INSTALLER_URL)
      const base = installer.match(/MIMO_FDS_BASE:-([^}"'\s]+)/)?.[1]
      if (!base) return undefined
      return extractSemver(
        await this.dependencies.fetchText(`${base.replace(/\/$/, '')}/releases/latest`),
      )
    }
    return undefined
  }

  /**
   * 读 npm 的 dist-tag 版本：直接请求 registry，不再起 PowerShell + npm
   * （Windows 上一条 `npm view` 要 2 秒以上）。失败按"没有最新版"处理，
   * 不影响版本显示与安装入口。
   */
  private async fetchNpmVersion(source: NpmVersionSource): Promise<string | undefined> {
    const url = `${source.registry}/${source.pkg}/${source.tag ?? 'latest'}`
    try {
      const body = (await this.dependencies.fetchJson(url, 5_000)) as { version?: unknown }
      return typeof body.version === 'string' ? extractSemver(body.version) : undefined
    } catch {
      return undefined
    }
  }

  private async performInstall(
    toolId: InstallableToolId,
    onPhase: (phase: ToolInstallPhase) => void,
    onOutput: ToolInstallOutputHandler,
  ): Promise<void> {
    // Windows 的 DSH 只装官方桌面版：失败就报错，不回退 npm（负责人 2026-10-29）。
    if (toolId === 'deepseekharness' && this.dependencies.platform === 'win32') {
      try {
        const env = await this.dependencies.getEnvironment()
        await this.dependencies.run(
          desktopDownloadCommand(),
          env,
          'deepseekharness desktop download',
          onOutput,
        )
        onPhase('installing')
        await this.dependencies.run(
          desktopInstallCommand(),
          env,
          'deepseekharness desktop install',
          onOutput,
        )
        onPhase('verifying')
        if (!resolveDesktopDeepSeekHarness(this.desktopOptions())) {
          throw new Error('官方桌面版已安装，但没有找到 dsh 运行时')
        }
      } catch (error) {
        throw new DesktopRuntimeInstallError(error instanceof Error ? error.message : String(error))
      }
      return
    }
    let env = await this.dependencies.getEnvironment()
    const command = installCommand(this.dependencies.platform, toolId)
    if (isNpmInstallCommand(command)) {
      env = await this.ensureNode(env, onOutput)
    }
    if (toolId === 'deepseekharness') {
      const nodeVersion = await this.dependencies.resolveVersion('node', env)
      if (!nodeVersion || !isDeepSeekHarnessNodeVersionSupported(nodeVersion)) {
        throw new UnsupportedDeepSeekHarnessNodeError(nodeVersion)
      }
    }
    if (toolId === 'pi') {
      const nodeVersion = await this.dependencies.resolveVersion('node', env)
      if (!nodeVersion || !isPiNodeVersionSupported(nodeVersion)) {
        throw new UnsupportedPiNodeError(nodeVersion)
      }
    }
    onPhase('installing')
    await this.dependencies.run(command, env, `${toolId} install`, onOutput)
    this.dependencies.clearEnvironment()
    env = await this.dependencies.getEnvironment()
    onPhase('verifying')
    const version = await this.dependencies.resolveVersion(toolCommand(toolId), env)
    if (!version) throw new Error('installed tool was not found')
  }

  private async ensureNode(
    initialEnv: Readonly<Record<string, string>>,
    onOutput: ToolInstallOutputHandler,
  ): Promise<Readonly<Record<string, string>>> {
    const [node, npm] = await Promise.all([
      this.resolveUsableToolVersion('node', initialEnv),
      this.resolveUsableToolVersion('npm', initialEnv),
    ])
    // Reuse an existing Node only when it satisfies the engine compatibility
    // bound (the strictest consumer is DeepSeek Harness: ^22.19 || >=24);
    // otherwise install the pinned product Node below.
    if (node && npm && isDeepSeekHarnessNodeVersionSupported(node)) return initialEnv

    await this.dependencies.run(
      nodeInstallCommand(this.dependencies.platform, this.dependencies.arch),
      initialEnv,
      'Node.js install',
      onOutput,
    )
    this.dependencies.clearEnvironment()
    const env = await this.dependencies.getEnvironment()
    const [installedNode, installedNpm] = await Promise.all([
      this.dependencies.resolveVersion('node', env),
      this.dependencies.resolveVersion('npm', env),
    ])
    if (!installedNode || !installedNpm) throw new Error('Node.js was installed but is unavailable')
    if (!isDeepSeekHarnessNodeVersionSupported(installedNode)) {
      throw new Error(`Node.js was installed but is not compatible: ${installedNode}`)
    }
    return env
  }

  /**
   * 系统里已有的 node/npm 可能装的是别的 CPU 架构、或二进制已损坏，执行时直接抛错。
   * 这种情况它们和“没安装”没有区别：交给 ensureNode 继续安装产品固定的 Node，
   * 而不是让整个安装停在“正在准备运行环境”。
   */
  private async resolveUsableToolVersion(
    command: 'node' | 'npm',
    env: Readonly<Record<string, string>>,
  ): Promise<string | undefined> {
    try {
      return await this.dependencies.resolveVersion(command, env)
    } catch {
      return undefined
    }
  }
}

/** 两个版本取较新；缺一个时返回另一个。 */
function newerVersion(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return compareSemver(a, b) >= 0 ? a : b
}

function toolCommand(toolId: InstallableToolId): string {
  if (toolId === 'ccusage') return 'ccusage'
  return MANAGED_RUNTIME_MANIFEST[toolId].command
}

const INSTALL_TAIL_MAX_BYTES = 16 * 1024
const INSTALL_TAIL_MAX_LINES = 50

const PHASE_LABELS: Record<ToolInstallPhase, string> = {
  queued: '排队中',
  preparing: '正在准备运行环境',
  installing: '正在安装',
  verifying: '正在确认安装结果',
}

/** 有界安装输出尾缓冲：只保留最近输出，不落盘，不因输出量过大而失败。 */
class InstallOutputTail {
  private buffer = ''

  append(_stream: 'stdout' | 'stderr', text: string): void {
    const normalized = stripAnsi(text).replace(/\r/g, '\n')
    if (!normalized) return
    this.buffer += normalized
    if (this.buffer.length > INSTALL_TAIL_MAX_BYTES) {
      this.buffer = this.buffer.slice(-INSTALL_TAIL_MAX_BYTES)
    }
  }

  text(): string {
    return this.buffer
  }

  lines(): string[] {
    return this.buffer
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0)
      .slice(-INSTALL_TAIL_MAX_LINES)
  }
}

function stripAnsi(text: string): string {
  // 用字符码构造 ESC，避免正则里出现控制字符。
  const pattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g')
  return text.replace(pattern, '')
}

function errorKindText(error: unknown): string {
  if (error instanceof DesktopRuntimeInstallError) return error.detail
  if (error instanceof LoginShellCommandError) {
    if (error.kind === 'timeout') return '命令超时'
    if (error.kind === 'spawn') return '命令无法启动'
    if (error.kind === 'output_overflow') return '输出超出上限'
    if (error.kind === 'cleanup') return '进程清理失败'
    return `命令退出码 ${error.exitCode ?? '未知'}`
  }
  return error instanceof Error ? error.message : String(error)
}

function formatInstallErrorDetail(
  error: unknown,
  tail: InstallOutputTail,
  phase: ToolInstallPhase,
): string {
  const lines = [`失败阶段: ${PHASE_LABELS[phase]}`, `错误类型: ${errorKindText(error)}`]
  const output = tail.lines()
  // 无输出时给一句明确说明，避免抽屉里出现空的「最近输出:」区块。
  if (output.length > 0) lines.push('最近输出:', ...output)
  else lines.push('没有捕获到输出')
  return lines.join('\n')
}

function installErrorText(error: unknown, tail: InstallOutputTail): string {
  if (error instanceof DesktopRuntimeInstallError) return error.message
  if (error instanceof UnsupportedDeepSeekHarnessNodeError) return error.message
  if (error instanceof UnsupportedPiNodeError) return error.message
  if (error instanceof LoginShellCommandError) {
    if (error.kind === 'timeout') return '安装超时'
    if (error.kind === 'spawn') return '缺少系统依赖'
    const output = tail.text()
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|Could not resolve|network/i.test(output)) {
      return '网络不可达，请检查电脑网络后重试'
    }
    if (/EACCES|EPERM|permission denied/i.test(output)) return '没有安装权限'
    if (/ENOSPC|no space left/i.test(output)) return '磁盘空间不足'
    if (/404|ETARGET|No matching version/i.test(output)) return '安装包不存在或版本不可用'
    return '安装命令失败'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('not found') || message.includes('unavailable')) {
    return '安装完成，但未发现命令'
  }
  return '安装失败'
}

export class UnsupportedDeepSeekHarnessNodeError extends Error {
  constructor(version: string | undefined) {
    super(
      version
        ? `DeepSeek Harness 需要 Node.js ^22.19 或 >=24，当前版本为 ${version}，请先升级 Node.js`
        : 'DeepSeek Harness 需要 Node.js ^22.19 或 >=24，请先安装或升级 Node.js',
    )
    this.name = 'UnsupportedDeepSeekHarnessNodeError'
  }
}

export class UnsupportedPiNodeError extends Error {
  constructor(version: string | undefined) {
    super(
      version
        ? `Pi 需要 Node.js 22.19.0 或更高版本，当前版本为 ${version}，请先升级 Node.js`
        : 'Pi 需要 Node.js 22.19.0 或更高版本，请先安装或升级 Node.js',
    )
    this.name = 'UnsupportedPiNodeError'
  }
}

function createDefaultToolInstaller(): ToolInstaller {
  const cwd = getBeecodeaiDir()
  return new ToolInstaller({
    platform: process.platform,
    arch: process.arch,
    run: async (command, env, label, onOutput) => {
      const onStdout = onOutput
        ? (chunk: Buffer) => onOutput('stdout', chunk.toString('utf8'))
        : undefined
      const onStderr = onOutput
        ? (chunk: Buffer) => onOutput('stderr', chunk.toString('utf8'))
        : undefined
      if (process.platform === 'win32') {
        await runLoginShellProcess({
          cwd,
          executable: 'powershell.exe',
          args: ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
          timeoutMs: 10 * 60 * 1000,
          maxOutputBytes: 1024 * 1024,
          onStdout,
          onStderr,
          resolvedEnv: env,
          label,
        })
        return
      }
      await runLoginShellCommand({
        cwd,
        command,
        timeoutMs: 10 * 60 * 1000,
        maxOutputBytes: 1024 * 1024,
        onStdout,
        onStderr,
        resolvedEnv: env,
        label,
      })
    },
    runCapture: async (command, env, label) => {
      if (process.platform === 'win32') {
        const output = await runLoginShellProcess({
          cwd,
          executable: 'powershell.exe',
          args: ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
          timeoutMs: 5_000,
          maxOutputBytes: 256 * 1024,
          captureStdout: true,
          resolvedEnv: env,
          label,
        })
        return output.toString('utf8')
      }
      const output = await runLoginShellCommand({
        cwd,
        command,
        timeoutMs: 5_000,
        maxOutputBytes: 256 * 1024,
        captureStdout: true,
        resolvedEnv: env,
        label,
      })
      return output.toString('utf8')
    },
    fetchText: async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
      return await response.text()
    },
    fetchJson: async (url, timeoutMs) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
      return await response.json()
    },
    getEnvironment: () => getLoginEnvironment(cwd),
    clearEnvironment: clearLoginEnvironmentCache,
    resolveVersion: async (command, env) =>
      (await resolveExternalProduct(command, { cwd, resolvedEnv: env }))?.version,
    onInstallSettled: () => getRuntimeManager().invalidateVersions(),
  })
}

let instance: ToolInstaller | undefined

export function getToolInstaller(): ToolInstaller {
  instance ??= createDefaultToolInstaller()
  return instance
}

export function setToolInstaller(toolInstaller: ToolInstaller | undefined): void {
  instance = toolInstaller
}

export function isInstallableRuntimeType(
  runtimeType: string,
): runtimeType is InstallableRuntimeType {
  return (INSTALLABLE_RUNTIME_TYPES as readonly string[]).includes(runtimeType)
}
