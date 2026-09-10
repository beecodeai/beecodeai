import { join } from 'node:path'
import { DEPLOY_ENV, getEnvSuffixFor } from '../env-config'
import { buildLaunchAgentEnvironment, generateLaunchAgentPlist } from './launch-agent'

export const MACOS_SERVICE_LABEL = `com.beecodeai.daemon.${DEPLOY_ENV}`
const LOG_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`

function withInstallGuidance(action: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `无法${action} macOS daemon 服务：${detail}；请先执行 beecodeai daemon install`,
    { cause: error },
  )
}

export interface MacOSInstallTarget {
  home: string
  executablePath: string
  uid: number
}

export interface MacOSDaemonServiceDependencies {
  ensureSignature(): Promise<void>
  writePlist(content: string): Promise<void>
  runLaunchctl(args: string[]): Promise<void>
  removePlist(): Promise<void>
  readActive(): Promise<boolean>
  tailLogs(lines: string, follow: boolean): Promise<void>
}

export class MacOSDaemonService {
  private readonly domain: string
  private readonly plistPath: string

  constructor(
    private readonly target: MacOSInstallTarget,
    private readonly dependencies: MacOSDaemonServiceDependencies,
  ) {
    this.domain = `gui/${target.uid}`
    this.plistPath = join(target.home, 'Library', 'LaunchAgents', `${MACOS_SERVICE_LABEL}.plist`)
  }

  async install(options: { start?: boolean } = {}): Promise<{ service: string; active: boolean }> {
    await this.dependencies.ensureSignature()
    await this.dependencies.writePlist(this.plist())
    if (options.start === false) {
      await this.bootoutIfLoaded()
      return { service: MACOS_SERVICE_LABEL, active: false }
    }
    try {
      await this.restartLoadedDefinition()
    } catch (error) {
      throw withInstallGuidance('启动', error)
    }
    if (!(await this.dependencies.readActive())) throw new Error('macOS daemon did not start')
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async start(): Promise<{ service: string; active: true }> {
    if (!(await this.dependencies.readActive())) {
      try {
        await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      } catch (error) {
        throw withInstallGuidance('启动', error)
      }
    }
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async stop(): Promise<{ service: string; active: false }> {
    try {
      await this.dependencies.runLaunchctl(['bootout', this.domain, this.plistPath])
    } catch (error) {
      throw withInstallGuidance('停止', error)
    }
    return { service: MACOS_SERVICE_LABEL, active: false }
  }

  async restart(): Promise<{ service: string; active: true }> {
    try {
      await this.restartLoadedDefinition()
    } catch (error) {
      throw withInstallGuidance('重启', error)
    }
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async uninstall(): Promise<{ service: string; active: false }> {
    await this.bootoutIfLoaded()
    await this.dependencies.removePlist()
    return { service: MACOS_SERVICE_LABEL, active: false }
  }

  async status(): Promise<{ service: string; active: boolean }> {
    return { service: MACOS_SERVICE_LABEL, active: await this.dependencies.readActive() }
  }

  async logs(lines: string, follow: boolean): Promise<void> {
    await this.dependencies.tailLogs(lines, follow)
  }

  private async restartLoadedDefinition(): Promise<void> {
    await this.bootoutIfLoaded()
    await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
  }

  private async bootoutIfLoaded(): Promise<void> {
    try {
      await this.dependencies.runLaunchctl(['bootout', this.domain, this.plistPath])
    } catch {
      // A missing label is the expected first-install/already-stopped state.
    }
  }

  private plist(): string {
    return generateLaunchAgentPlist({
      label: MACOS_SERVICE_LABEL,
      cwd: this.target.home,
      home: this.target.home,
      executablePath: this.target.executablePath,
      stdoutPath: join(this.target.home, 'Library', 'Logs', `${LOG_NAME}.out.log`),
      stderrPath: join(this.target.home, 'Library', 'Logs', `${LOG_NAME}.err.log`),
      environment: buildLaunchAgentEnvironment(process.env, this.target.home, DEPLOY_ENV),
    })
  }
}
