import { RpcError } from '../rpc'
import { isDeepSeekHarnessNodeVersionSupported } from '../runtime/deepseekharness/compatibility'
import { resolveExternalProduct } from '../runtime/external-product'
import { MANAGED_RUNTIME_MANIFEST } from '../runtime/managed-runtime-manifest'
import { isPiNodeVersionSupported } from '../runtime/pi/compatibility'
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

export interface ToolInstallState {
  installing: boolean
  error?: string
}

export interface ToolInstallerDependencies {
  platform: NodeJS.Platform
  arch: string
  run(command: string, env: Readonly<Record<string, string>>, label: string): Promise<void>
  getEnvironment(): Promise<Readonly<Record<string, string>>>
  clearEnvironment(): void
  resolveVersion(
    command: string,
    env: Readonly<Record<string, string>>,
  ): Promise<string | undefined>
}

const POSIX_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash -s -- stable',
  codex: 'CODEX_NON_INTERACTIVE=true curl -fsSL https://chatgpt.com/codex/install.sh | sh',
  opencode: 'curl -fsSL https://opencode.ai/install | bash',
  codebuddy: 'npm install --global --prefix "$HOME/.local" @tencent-ai/codebuddy-code@latest',
  goose:
    'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash',
  mimocode: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
  qwencode:
    'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash -s -- --method standalone --version latest',
  pi: 'npm install --global --prefix "$HOME/.local" --ignore-scripts --min-release-age=0 --no-fund --no-audit --progress=false @earendil-works/pi-coding-agent@latest',
  kimicode: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  deepseekharness: 'npm install --global --prefix "$HOME/.local" @deepseek-ai/dsh@latest',
  ccusage: 'npm install --global --prefix "$HOME/.local" ccusage@latest',
}

const WINDOWS_INSTALL_COMMANDS: Record<InstallableToolId, string> = {
  claude:
    "$script=Join-Path $env:TEMP 'claude-install.ps1'; Invoke-WebRequest https://claude.ai/install.ps1 -OutFile $script; & $script stable; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  codex:
    "$env:CODEX_NON_INTERACTIVE='true'; $script=Join-Path $env:TEMP 'codex-install.ps1'; Invoke-WebRequest https://chatgpt.com/codex/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  opencode:
    "$release=Invoke-RestMethod https://api.github.com/repos/anomalyco/opencode/releases/latest; $asset=$release.assets | Where-Object name -eq 'opencode-windows-x64.zip' | Select-Object -First 1; if (-not $asset) { throw 'OpenCode Windows x64 release asset not found' }; $zip=Join-Path $env:TEMP 'opencode-windows-x64.zip'; $dest=Join-Path $env:USERPROFILE '.opencode\\bin'; Invoke-WebRequest $asset.browser_download_url -OutFile $zip; New-Item -ItemType Directory -Force $dest | Out-Null; Expand-Archive -Force $zip $dest; $userPath=[Environment]::GetEnvironmentVariable('Path','User'); if (($userPath -split ';') -notcontains $dest) { [Environment]::SetEnvironmentVariable('Path', ((@($userPath,$dest) | Where-Object { $_ }) -join ';'), 'User') }",
  codebuddy: 'npm install -g @tencent-ai/codebuddy-code@latest',
  goose:
    "$env:CONFIGURE='false'; $script=Join-Path $env:TEMP 'goose-download-cli.ps1'; Invoke-WebRequest https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }; $bin=Join-Path $env:USERPROFILE '.local\\bin'; $userPath=[Environment]::GetEnvironmentVariable('Path','User'); if (($userPath -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', ((@($userPath,$bin) | Where-Object { $_ }) -join ';'), 'User') }",
  mimocode:
    "$script=Join-Path $env:TEMP 'mimo-install.ps1'; Invoke-WebRequest https://mimo.xiaomi.com/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  qwencode:
    "$script=Join-Path $env:TEMP 'qwen-install.ps1'; Invoke-WebRequest https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  pi: 'npm install -g @earendil-works/pi-coding-agent@latest',
  kimicode:
    "$script=Join-Path $env:TEMP 'kimi-code-install.ps1'; Invoke-WebRequest https://code.kimi.com/kimi-code/install.ps1 -OutFile $script; & $script; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  deepseekharness: 'npm install -g @deepseek-ai/dsh@latest',
  ccusage: 'npm install -g ccusage@latest',
}

const NODE_INSTALL_POSIX =
  'curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.7/install.sh | bash && export NVM_DIR="$HOME/.nvm" && test -s "$NVM_DIR/nvm.sh" && . "$NVM_DIR/nvm.sh" && nvm install 24 && nvm alias default 24'
const NODE_INSTALL_WINDOWS =
  'winget install --id Schniz.fnm -e --accept-source-agreements --accept-package-agreements; if ($LASTEXITCODE) { exit $LASTEXITCODE }'

export class ToolInstaller {
  private readonly states = new Map<InstallableToolId, ToolInstallState>()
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

  private async performInstall(toolId: InstallableToolId): Promise<void> {
    let env = await this.dependencies.getEnvironment()
    if (
      toolId === 'codebuddy' ||
      toolId === 'ccusage' ||
      toolId === 'deepseekharness' ||
      toolId === 'pi'
    ) {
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
    const command =
      this.dependencies.platform === 'win32'
        ? WINDOWS_INSTALL_COMMANDS[toolId]
        : POSIX_INSTALL_COMMANDS[toolId]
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
      this.dependencies.platform === 'win32' ? NODE_INSTALL_WINDOWS : NODE_INSTALL_POSIX,
      initialEnv,
      'Node.js install',
    )
    this.dependencies.clearEnvironment()
    let env = await this.dependencies.getEnvironment()
    if (this.dependencies.platform === 'win32') {
      await this.dependencies.run(
        "$init='fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression'; if (!(Test-Path $PROFILE)) { New-Item -ItemType File -Force $PROFILE | Out-Null }; if (-not (Select-String -Path $PROFILE -SimpleMatch $init -Quiet)) { Add-Content -Path $PROFILE -Value $init }; Invoke-Expression $init; fnm install 24; if ($LASTEXITCODE) { exit $LASTEXITCODE }; fnm default 24; fnm use 24",
        env,
        'Node.js 24 setup',
      )
      this.dependencies.clearEnvironment()
      env = await this.dependencies.getEnvironment()
    }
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
