import { cpus } from 'node:os'
import { isAbsolute } from 'node:path'
import {
  DEPLOY_ENV,
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getEnvSuffixFor,
  linuxServiceName,
} from '../env-config'

export const LINUX_SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`

export interface LinuxInstallTarget {
  user: string
  group: string
  uid: number
  gid: number
  home: string
}

export interface ServiceFileRuntime {
  cwd: string
  home: string
  executablePath: string
  user: string
  group: string
  /** 部署代号；默认编译期 DEPLOY_ENV（默认部署行为不变）。 */
  deployment?: string
  /** 显式监听端口；设置时写入 Environment=BEECODEAI_PORT。 */
  port?: number
}

export interface LinuxDaemonServiceDependencies {
  executablePath: string
  deployment?: string
  port?: number
  writeUnit(content: string): Promise<void>
  runSystemctl(args: string[]): Promise<void>
  runSudo(args: string[]): Promise<void>
  removeUnit(): Promise<void>
  readActive(): Promise<boolean>
  runJournalctl(lines: string, follow: boolean): Promise<void>
}

function parsePositiveInteger(value: string, field: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`invalid ${field}`)
  return parsed
}

export function resolveLinuxInstallTarget(
  env: NodeJS.ProcessEnv,
  readPasswd: (user: string) => string,
  readGroup: (gid: number) => string,
): LinuxInstallTarget {
  const user = env.SUDO_USER?.trim()
  if (!user || user === 'root') throw new Error('SUDO_USER must identify the non-root install user')
  const fields = readPasswd(user).trim().split(':')
  if (fields.length < 7 || fields[0] !== user) throw new Error('invalid passwd entry for SUDO_USER')
  const uid = parsePositiveInteger(fields[2] ?? '', 'uid')
  const gid = parsePositiveInteger(fields[3] ?? '', 'gid')
  const home = fields[5] ?? ''
  if (!isAbsolute(home)) throw new Error('invalid home for SUDO_USER')
  const groupFields = readGroup(gid).trim().split(':')
  const group = groupFields[0]?.trim()
  if (!group) throw new Error('invalid group for SUDO_USER')
  return { user, group, uid, gid, home }
}

export function assertValidSystemdValue(value: string): void {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new Error('systemd unit values cannot contain NUL or newlines')
  }
}

export function quoteSystemdWord(value: string): string {
  assertValidSystemdValue(value)
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function escapeSystemdPath(value: string): string {
  assertValidSystemdValue(value)
  return value.replaceAll('%', '%%').replaceAll('\\', '\\\\')
}

export function computeDaemonCpuQuotaPercent(cpuQuotaPercent: number, cpuCores: number): number {
  return cpuQuotaPercent * cpuCores
}

function withInstallGuidance(action: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `无法${action} Linux daemon 服务：${detail}；请先执行 beecodeai daemon install`,
    { cause: error },
  )
}

export function generateServiceFile(runtime: Partial<ServiceFileRuntime> = {}): string {
  const resolved = {
    cwd: runtime.cwd ?? process.cwd(),
    home: runtime.home ?? process.env.HOME ?? '/root',
    executablePath: runtime.executablePath ?? process.execPath,
    user: runtime.user ?? process.env.USER ?? 'root',
    group: runtime.group ?? runtime.user ?? process.env.USER ?? 'root',
    deployment: runtime.deployment ?? DEPLOY_ENV,
    port: runtime.port,
  }
  if (!isAbsolute(resolved.cwd) || !isAbsolute(resolved.executablePath)) {
    throw new Error('daemon service bootstrap requires absolute cwd and executable paths')
  }
  const cpuQuota = computeDaemonCpuQuotaPercent(getDaemonCpuQuotaPercent(), cpus().length)
  const ioWeight = process.env.BEECODEAI_DAEMON_IO_WEIGHT ?? '80'
  const portLine =
    resolved.port === undefined ? '' : `Environment=BEECODEAI_PORT=${resolved.port}\n`
  return `[Unit]
Description=BeeCodeAI Daemon — single-machine execution service
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=${resolved.user}
Group=${resolved.group}
WorkingDirectory=${escapeSystemdPath(resolved.cwd)}
Environment=${quoteSystemdWord(`HOME=${resolved.home}`)}
Environment=HOST=0.0.0.0
Environment=BEECODEAI_ENV=${resolved.deployment}
${portLine}Environment=BEECODEAI_IDLE_TIMEOUT_MS=3600000
Environment=BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS=5000
ExecStart=${[resolved.executablePath, 'daemon', 'run'].map(quoteSystemdWord).join(' ')}
KillMode=mixed
KillSignal=SIGTERM
Delegate=cpu io memory pids
DelegateSubgroup=daemon
CPUAccounting=yes
IOAccounting=yes
CPUQuota=${cpuQuota}%
MemoryHigh=${getDaemonMemoryHighPercent()}%
MemoryMax=${getDaemonMemoryMaxPercent()}%
IOWeight=${ioWeight}
TimeoutStopSec=30
Restart=always
RestartSec=5
LimitNOFILE=65536
TasksMax=100000
OOMPolicy=continue
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${linuxServiceName(resolved.deployment)}

[Install]
WantedBy=multi-user.target
`
}

export class LinuxDaemonService {
  private readonly serviceName: string

  constructor(
    private readonly target: LinuxInstallTarget | undefined,
    private readonly dependencies: LinuxDaemonServiceDependencies,
    serviceName: string = LINUX_SERVICE_NAME,
  ) {
    this.serviceName = serviceName
  }

  async install(options: { start?: boolean } = {}): Promise<{ service: string; active: boolean }> {
    if (!this.target) throw new Error('Linux daemon install target is required')
    await this.dependencies.writeUnit(
      generateServiceFile({
        cwd: this.target.home,
        home: this.target.home,
        executablePath: this.dependencies.executablePath,
        user: this.target.user,
        group: this.target.group,
        deployment: this.dependencies.deployment,
        port: this.dependencies.port,
      }),
    )
    await this.dependencies.runSystemctl(['daemon-reload'])
    if (options.start === false) {
      await this.dependencies.runSystemctl(['disable', '--now', this.serviceName])
      return { service: this.serviceName, active: false }
    }
    await this.dependencies.runSystemctl(['enable', this.serviceName])
    await this.dependencies.runSystemctl(['restart', this.serviceName])
    if (!(await this.dependencies.readActive()))
      throw new Error(`${this.serviceName} did not start`)
    return { service: this.serviceName, active: true }
  }

  async start(): Promise<{ service: string; active: true }> {
    try {
      await this.dependencies.runSudo(['systemctl', 'start', this.serviceName])
    } catch (error) {
      throw withInstallGuidance('启动', error)
    }
    return { service: this.serviceName, active: true }
  }

  async stop(): Promise<{ service: string; active: false }> {
    try {
      await this.dependencies.runSudo(['systemctl', 'stop', this.serviceName])
    } catch (error) {
      throw withInstallGuidance('停止', error)
    }
    return { service: this.serviceName, active: false }
  }

  async restart(): Promise<{ service: string; active: true }> {
    try {
      await this.dependencies.runSudo(['systemctl', 'restart', this.serviceName])
    } catch (error) {
      throw withInstallGuidance('重启', error)
    }
    return { service: this.serviceName, active: true }
  }

  async uninstall(): Promise<{ service: string; active: false }> {
    try {
      await this.dependencies.runSudo(['systemctl', 'disable', '--now', this.serviceName])
    } catch (error) {
      throw withInstallGuidance('卸载', error)
    }
    await this.dependencies.removeUnit()
    await this.dependencies.runSudo(['systemctl', 'daemon-reload'])
    return { service: this.serviceName, active: false }
  }

  async status(): Promise<{ service: string; active: boolean }> {
    return { service: this.serviceName, active: await this.dependencies.readActive() }
  }

  async logs(lines: string, follow: boolean): Promise<void> {
    await this.dependencies.runJournalctl(lines, follow)
  }
}
