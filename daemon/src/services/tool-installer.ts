import { RpcError } from '../rpc'
import { isDeepSeekHarnessNodeVersionSupported } from '../runtime/deepseekharness/compatibility'
import { resolveExternalProduct } from '../runtime/external-product'
import { MANAGED_RUNTIME_MANIFEST } from '../runtime/managed-runtime-manifest'
import { isPiNodeVersionSupported } from '../runtime/pi/compatibility'
import { extractSemver } from '../runtime/version-utils'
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
/** Pinned Node 24 patch shipped for runtime installs; bump with the daemon release. */
export const NODE_VERSION = '24.21.0'
const NODE_DIST_BASE = `https://registry.npmmirror.com/-/binary/node/v${NODE_VERSION}`
/** Windows npm global prefix root; the same directory holds node.exe and the shims. */
const WINDOWS_PREFIX = '$env:USERPROFILE\\.local'
const LATEST_VERSION_TTL_MS = 6 * 60 * 60 * 1000
/** Failed lookups retry sooner than successful ones, so a network blip hides an update briefly. */
const LATEST_VERSION_FAILURE_TTL_MS = 10 * 60 * 1000
const KIMI_LATEST_URL = 'https://code.kimi.com/kimi-code/latest'
const MIMO_INSTALLER_URL = 'https://mimo.xiaomi.com/install'

interface NpmLatestSource {
  pkg: string
  registry: string
}

/** Latest-version source for every runtime whose release is published to npm. */
const NPM_LATEST_SOURCES: Partial<Record<InstallableToolId, NpmLatestSource>> = {
  claude: { pkg: '@anthropic-ai/claude-code', registry: NPM_REGISTRY },
  codex: { pkg: '@openai/codex', registry: NPM_REGISTRY },
  opencode: { pkg: 'opencode-ai', registry: NPM_REGISTRY },
  codebuddy: { pkg: '@tencent-ai/codebuddy-code', registry: NPM_REGISTRY },
  goose: { pkg: '@aaif/goose-acp', registry: GOOSE_REGISTRY },
  pi: { pkg: '@earendil-works/pi-coding-agent', registry: NPM_REGISTRY },
  deepseekharness: { pkg: '@deepseek-ai/dsh', registry: NPM_REGISTRY },
  ccusage: { pkg: 'ccusage', registry: NPM_REGISTRY },
  qwencode: { pkg: '@qwen-code/qwen-code', registry: NPM_REGISTRY },
}

export interface ToolInstallState {
  installing: boolean
  error?: string
}

export interface ToolInstallerDependencies {
  platform: NodeJS.Platform
  arch: string
  run(command: string, env: Readonly<Record<string, string>>, label: string): Promise<void>
  runCapture(command: string, env: Readonly<Record<string, string>>, label: string): Promise<string>
  fetchText(url: string): Promise<string>
  getEnvironment(): Promise<Readonly<Record<string, string>>>
  clearEnvironment(): void
  resolveVersion(
    command: string,
    env: Readonly<Record<string, string>>,
  ): Promise<string | undefined>
}

const POSIX_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force @anthropic-ai/claude-code@latest`,
  codex: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force @openai/codex@latest`,
  opencode: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force opencode-ai@latest`,
  codebuddy: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force @tencent-ai/codebuddy-code@latest`,
  goose: `npm install --global --prefix "$HOME/.local" --registry=${GOOSE_REGISTRY} --force @aaif/goose-acp@latest`,
  mimocode: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
  qwencode:
    'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest',
  pi: `npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false --registry=${NPM_REGISTRY} --force @earendil-works/pi-coding-agent@latest`,
  kimicode: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  deepseekharness: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force @deepseek-ai/dsh@latest`,
  ccusage: `npm install --global --prefix "$HOME/.local" --registry=${NPM_REGISTRY} --force ccusage@latest`,
}

const WINDOWS_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @anthropic-ai/claude-code@latest`,
  codex: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @openai/codex@latest`,
  opencode: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force opencode-ai@latest`,
  codebuddy: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @tencent-ai/codebuddy-code@latest`,
  goose: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${GOOSE_REGISTRY} --force @aaif/goose-acp@latest`,
  mimocode:
    "$script=Join-Path $env:TEMP 'mimo-install.ps1'; Invoke-WebRequest https://mimo.xiaomi.com/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  qwencode:
    "$script=Join-Path $env:TEMP 'qwen-install.ps1'; Invoke-WebRequest https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  pi: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @earendil-works/pi-coding-agent@latest`,
  kimicode:
    "$script=Join-Path $env:TEMP 'kimi-code-install.ps1'; Invoke-WebRequest https://code.kimi.com/kimi-code/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  deepseekharness: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force @deepseek-ai/dsh@latest`,
  ccusage: `npm install -g --prefix "${WINDOWS_PREFIX}" --registry=${NPM_REGISTRY} --force ccusage@latest`,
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
  private readonly states = new Map<InstallableToolId, ToolInstallState>()
  private readonly latestVersions = new Map<InstallableToolId, { at: number; version?: string }>()
  private activeToolId: InstallableToolId | undefined

  constructor(private readonly dependencies: ToolInstallerDependencies) {}

  getState(toolId: InstallableToolId): ToolInstallState {
    return { installing: false, ...this.states.get(toolId) }
  }

  isSupported(toolId: InstallableToolId): boolean {
    return !(
      this.dependencies.platform === 'win32' &&
      this.dependencies.arch === 'arm64' &&
      ['opencode', 'goose', 'qwencode'].includes(toolId)
    )
  }

  /** Best-effort latest published version, cached for a few hours. */
  async latestVersion(toolId: InstallableToolId): Promise<string | undefined> {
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
    if (this.activeToolId === toolId) return this.getState(toolId)
    if (this.activeToolId) {
      throw new RpcError('ToolBusy', '另一项工具正在安装，请稍后重试')
    }

    this.activeToolId = toolId
    this.states.set(toolId, { installing: true })
    void this.performInstall(toolId)
      .then(() => this.states.set(toolId, { installing: false }))
      .catch((error) =>
        this.states.set(toolId, { installing: false, error: installErrorText(error) }),
      )
      .finally(() => {
        if (this.activeToolId === toolId) this.activeToolId = undefined
      })
    return this.getState(toolId)
  }

  async status(toolId: InstallableToolId): Promise<{
    installable: boolean
    available: boolean
    version?: string
    installing: boolean
    error?: string
  }> {
    const state = this.getState(toolId)
    const env = await this.dependencies.getEnvironment()
    const version = await this.dependencies.resolveVersion(toolCommand(toolId), env)
    return {
      installable: this.isSupported(toolId),
      available: version !== undefined,
      ...(version ? { version } : {}),
      ...state,
    }
  }

  private async resolveLatestVersion(toolId: InstallableToolId): Promise<string | undefined> {
    const source = NPM_LATEST_SOURCES[toolId]
    if (source) {
      const env = await this.dependencies.getEnvironment()
      const output = await this.dependencies.runCapture(
        `npm view ${source.pkg} version --registry=${source.registry}`,
        env,
        `${toolId} latest version`,
      )
      return extractSemver(output)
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

  private async performInstall(toolId: InstallableToolId): Promise<void> {
    let env = await this.dependencies.getEnvironment()
    const command = installCommand(this.dependencies.platform, toolId)
    if (isNpmInstallCommand(command)) {
      env = await this.ensureNode(env)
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
    await this.dependencies.run(command, env, `${toolId} install`)
    this.dependencies.clearEnvironment()
    env = await this.dependencies.getEnvironment()
    const version = await this.dependencies.resolveVersion(toolCommand(toolId), env)
    if (!version) throw new Error('installed tool was not found')
  }

  private async ensureNode(
    initialEnv: Readonly<Record<string, string>>,
  ): Promise<Readonly<Record<string, string>>> {
    const [node, npm] = await Promise.all([
      this.dependencies.resolveVersion('node', initialEnv),
      this.dependencies.resolveVersion('npm', initialEnv),
    ])
    if (node && npm) return initialEnv

    await this.dependencies.run(
      nodeInstallCommand(this.dependencies.platform, this.dependencies.arch),
      initialEnv,
      'Node.js install',
    )
    this.dependencies.clearEnvironment()
    const env = await this.dependencies.getEnvironment()
    const [installedNode, installedNpm] = await Promise.all([
      this.dependencies.resolveVersion('node', env),
      this.dependencies.resolveVersion('npm', env),
    ])
    if (!installedNode || !installedNpm) throw new Error('Node.js was installed but is unavailable')
    return env
  }
}

function toolCommand(toolId: InstallableToolId): string {
  if (toolId === 'ccusage') return 'ccusage'
  return MANAGED_RUNTIME_MANIFEST[toolId].command
}

function installErrorText(error: unknown): string {
  if (error instanceof UnsupportedDeepSeekHarnessNodeError) return error.message
  if (error instanceof UnsupportedPiNodeError) return error.message
  if (error instanceof LoginShellCommandError) {
    if (error.kind === 'timeout') return '安装超时'
    if (error.kind === 'spawn') return '缺少系统依赖'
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
  const cwd = process.cwd()
  return new ToolInstaller({
    platform: process.platform,
    arch: process.arch,
    run: async (command, env, label) => {
      if (process.platform === 'win32') {
        await runLoginShellProcess({
          cwd,
          executable: 'powershell.exe',
          args: ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
          timeoutMs: 10 * 60 * 1000,
          maxOutputBytes: 1024 * 1024,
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
    getEnvironment: () => getLoginEnvironment(cwd),
    clearEnvironment: clearLoginEnvironmentCache,
    resolveVersion: async (command, env) =>
      (await resolveExternalProduct(command, { cwd, resolvedEnv: env }))?.version,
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
