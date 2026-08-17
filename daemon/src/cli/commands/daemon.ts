/**
 * daemon 子命令组 — 管理 daemon 服务
 *
 * beecodeai daemon run [--port PORT]
 * beecodeai daemon install [--port PORT]
 * beecodeai daemon uninstall
 * beecodeai daemon start
 * beecodeai daemon stop
 * beecodeai daemon restart
 * beecodeai daemon status
 * beecodeai daemon logs [-n N] [-f]
 */

import { execFileSync, execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Command } from 'commander'
import {
  DEPLOY_ENV,
  DEPLOY_PORT,
  DEV_PORT,
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getEnvSuffixFor,
} from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import {
  bootstrapLaunchAgent,
  buildLaunchAgentEnvironment,
  ensureMacOSCodeSignature,
  generateLaunchAgentPlist,
  startLaunchAgent,
  stopLaunchAgent,
} from '../launch-agent'
import { addPublicCommand } from '../public-command-metadata'
import { output, resolveServicePort } from '../shared'
import { registerDaemonResourceCommand } from './daemon-resource'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`
const LAUNCH_AGENT_LABEL = `com.beecodeai.daemon.${DEPLOY_ENV}`

function launchAgentPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
}

function launchAgentDomain(): string {
  return `gui/${process.getuid?.() ?? 0}`
}

function launchAgentPlist(executablePath = process.execPath): string {
  const home = homedir()
  return generateLaunchAgentPlist({
    label: LAUNCH_AGENT_LABEL,
    cwd: process.cwd(),
    home,
    executablePath,
    stdoutPath: join(home, 'Library', 'Logs', `${SERVICE_NAME}.out.log`),
    stderrPath: join(home, 'Library', 'Logs', `${SERVICE_NAME}.err.log`),
    environment: buildLaunchAgentEnvironment(process.env, home, DEPLOY_ENV),
  })
}

function runLaunchctl(args: string[]): string {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

/**
 * 换算 daemon 级 CPUQuota 的 systemd 百分比值。
 *
 * systemd 的 `CPUQuota=N%` 是**相对单核**的：`CPUQuota=100%` = 1 核，
 * `CPUQuota=200%` = 2 核。因此「全系统 CPU 的 X%」必须写成 `X × 核数 %`，
 * 直接写 `X%` 会把整个服务限死在不足 1 核（X<100 时）。
 *
 * @param cpuQuotaPercent — 期望占「全系统总核数」的百分比（如 80）
 * @param cpuCores — 本机 CPU 核数
 * @returns systemd CPUQuota 的百分比数值（如 80×16 → 1280）
 */
export function computeDaemonCpuQuotaPercent(cpuQuotaPercent: number, cpuCores: number): number {
  return cpuQuotaPercent * cpuCores
}

/**
 * 生成 systemd service 文件内容
 *
 * ExecStart 直接执行正式单文件。unit 不保存安装调用者的 PATH；Agent 命令环境由
 * 每个 Worker 的 login shell 独立建立。
 */
export interface ServiceFileRuntime {
  cwd: string
  home: string
  executablePath: string
  user: string
  group: string
}

function assertValidSystemdValue(value: string): void {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new Error('systemd unit values cannot contain NUL or newlines')
  }
}

/** Quote one word for directives such as ExecStart= and Environment=. */
function quoteSystemdWord(value: string): string {
  assertValidSystemdValue(value)
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Escape a scalar filesystem path directive without adding literal quote characters. */
function escapeSystemdPath(value: string): string {
  assertValidSystemdValue(value)
  return value.replaceAll('%', '%%').replaceAll('\\', '\\\\')
}

export function generateServiceFile(runtime?: Partial<ServiceFileRuntime>): string {
  const cwd = runtime?.cwd ?? process.cwd()
  const home = runtime?.home ?? process.env.HOME ?? '/root'
  const executablePath = runtime?.executablePath ?? process.execPath
  const user = runtime?.user ?? process.env.USER ?? 'root'
  const group = runtime?.group ?? user
  if (!isAbsolute(cwd) || !isAbsolute(executablePath)) {
    throw new Error('daemon service bootstrap requires absolute cwd and executable paths')
  }
  const execArgs = [executablePath, 'daemon', 'run']

  // 服务级资源限额（百分比配置化，运行时自动适配机器）
  // CPU：配置值是「占全系统总核数的百分比」，但 systemd CPUQuota 相对单核，
  // 故必须 × 本机核数（见 computeDaemonCpuQuotaPercent）。内存百分比 systemd
  // 本就相对物理内存总量，无需换算。
  const cpuQuotaPercent = computeDaemonCpuQuotaPercent(getDaemonCpuQuotaPercent(), cpus().length)
  const memHighPercent = getDaemonMemoryHighPercent()
  const memMaxPercent = getDaemonMemoryMaxPercent()
  const ioWeight = process.env.BEECODEAI_DAEMON_IO_WEIGHT ?? '80'

  const resourceLines = [
    `CPUQuota=${cpuQuotaPercent}%`,
    `MemoryHigh=${memHighPercent}%`,
    `MemoryMax=${memMaxPercent}%`,
    `IOWeight=${ioWeight}`,
  ].join('\n\t')

  return `[Unit]
Description=BeeCodeAI Daemon — single-machine execution service
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=${user}
Group=${group}
WorkingDirectory=${escapeSystemdPath(cwd)}
Environment=${quoteSystemdWord(`HOME=${home}`)}
Environment=HOST=0.0.0.0
Environment=BEECODEAI_ENV=${DEPLOY_ENV}
Environment=BEECODEAI_IDLE_TIMEOUT_MS=3600000
Environment=BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS=5000
ExecStart=${execArgs.map(quoteSystemdWord).join(' ')}
KillMode=control-group
KillSignal=SIGTERM
	Delegate=cpu io memory pids
	DelegateSubgroup=daemon
	CPUAccounting=yes
	IOAccounting=yes
	${resourceLines}
TimeoutStopSec=30
Restart=always
RestartSec=5
LimitNOFILE=65536
TasksMax=100000
OOMPolicy=continue
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=multi-user.target
`
}

export function registerDaemonCommands(program: Command): void {
  const daemon = addPublicCommand(program, 'daemon')

  // daemon run [--port PORT]
  daemon
    .command('run')
    .description('前台运行 daemon（开发用）')
    .option('-p, --port <port>', '监听端口', String(DEV_PORT))
    .action(async (opts: { port: string }) => {
      process.env.PORT = opts.port
      await import('../../index')
    })

  daemon
    .command('_service-file')
    .description('生成 clone 安装脚本使用的 production systemd unit')
    .requiredOption('--cwd <path>')
    .requiredOption('--home <path>')
    .requiredOption('--executable <path>')
    .requiredOption('--user <name>')
    .requiredOption('--group <name>')
    .action(
      (opts: { cwd: string; home: string; executable: string; user: string; group: string }) => {
        process.stdout.write(
          generateServiceFile({
            cwd: opts.cwd,
            home: opts.home,
            executablePath: opts.executable,
            user: opts.user,
            group: opts.group,
          }),
        )
      },
    )

  daemon
    .command('_launch-agent-file')
    .description('生成 macOS LaunchAgent plist')
    .action(() => {
      if (process.platform !== 'darwin') throw new Error('LaunchAgent 仅支持 macOS')
      process.stdout.write(launchAgentPlist())
    })

  daemon
    .command('install')
    .description('安装当前用户的 daemon 服务')
    .action(() => {
      if (process.platform !== 'darwin') {
        console.error('当前平台请使用仓库提供的 systemd install.sh')
        process.exitCode = 1
        return
      }
      const path = launchAgentPath()
      const self = resolveSelfInvocation()
      if (self.argsPrefix.length > 0) {
        throw new Error('LaunchAgent install requires the compiled single-file executable')
      }
      ensureMacOSCodeSignature(self.executable, (args) =>
        execFileSync('codesign', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }),
      )
      mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
      mkdirSync(join(homedir(), 'Library', 'Logs'), { recursive: true, mode: 0o700 })
      writeFileSync(path, launchAgentPlist(self.executable), { mode: 0o600 })
      bootstrapLaunchAgent(runLaunchctl, launchAgentDomain(), path)
      console.log(`服务已安装: ${LAUNCH_AGENT_LABEL}`)
    })

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载 systemd 服务')
    .action(() => {
      if (process.platform === 'darwin') {
        const path = launchAgentPath()
        try {
          runLaunchctl(['bootout', launchAgentDomain(), path])
        } catch {
          // 已停止或未加载时仍继续移除本任务自己的 plist。
        }
        rmSync(path, { force: true })
        console.log('服务已卸载')
        return
      }
      try {
        execSync(`sudo systemctl stop ${SERVICE_NAME}`, { stdio: 'inherit' })
        execSync(`sudo systemctl disable ${SERVICE_NAME}`, {
          stdio: 'inherit',
        })
        execSync(`sudo rm -f ${SERVICE_FILE}`, { stdio: 'inherit' })
        execSync('sudo systemctl daemon-reload', { stdio: 'inherit' })

        console.log('服务已卸载')
      } catch (err) {
        console.error('卸载服务失败:', err instanceof Error ? err.message : err)
        process.exit(1)
      }
    })

  // daemon start
  daemon
    .command('start')
    .description('启动 daemon 服务')
    .action(() => {
      if (process.platform === 'darwin') {
        startLaunchAgent(runLaunchctl, launchAgentDomain(), LAUNCH_AGENT_LABEL, launchAgentPath())
        console.log('服务已启动')
        return
      }
      try {
        execSync(`sudo systemctl start ${SERVICE_NAME}`, { stdio: 'inherit' })
        console.log('服务已启动')
      } catch (err) {
        console.error('启动服务失败:', err instanceof Error ? err.message : err)
        process.exit(1)
      }
    })

  // daemon stop
  daemon
    .command('stop')
    .description('停止 daemon 服务')
    .action(() => {
      if (process.platform === 'darwin') {
        stopLaunchAgent(runLaunchctl, launchAgentDomain(), launchAgentPath())
        console.log('服务已停止')
        return
      }
      try {
        execSync(`sudo systemctl stop ${SERVICE_NAME}`, { stdio: 'inherit' })
        console.log('服务已停止')
      } catch (err) {
        console.error('停止服务失败:', err instanceof Error ? err.message : err)
        process.exit(1)
      }
    })

  // daemon restart
  daemon
    .command('restart')
    .description('重启 daemon 服务')
    .action(() => {
      if (process.platform === 'darwin') {
        runLaunchctl(['kickstart', '-k', `${launchAgentDomain()}/${LAUNCH_AGENT_LABEL}`])
        console.log('服务已重启')
        return
      }
      try {
        execSync(`sudo systemctl restart ${SERVICE_NAME}`, {
          stdio: 'inherit',
        })
        console.log('服务已重启')
      } catch (err) {
        console.error('重启服务失败:', err instanceof Error ? err.message : err)
        process.exit(1)
      }
    })

  // daemon status
  daemon
    .command('status')
    .description('查看 daemon 状态')
    .action(async () => {
      if (process.platform === 'darwin') {
        let isActive = false
        try {
          runLaunchctl(['print', `${launchAgentDomain()}/${LAUNCH_AGENT_LABEL}`])
          isActive = true
        } catch {
          isActive = false
        }
        const statusData: Record<string, unknown> = {
          service: LAUNCH_AGENT_LABEL,
          active: isActive,
          port: DEPLOY_PORT,
        }
        if (isActive) {
          try {
            const response = await fetch(`http://localhost:${DEPLOY_PORT}/api/daemon/status`, {
              signal: AbortSignal.timeout(3000),
            })
            if (response.ok) Object.assign(statusData, await response.json())
            else statusData.httpStatus = response.status
          } catch {
            statusData.http_error = `无法连接 daemon (端口 ${DEPLOY_PORT})`
          }
        }
        output(statusData, (data) => {
          const d = data as Record<string, unknown>
          console.log(`服务: ${d.service}`)
          console.log(`状态: ${d.active ? '运行中' : '未运行'}`)
          console.log(`端口: ${d.port}`)
        })
        return
      }
      let isActive = false
      try {
        const result = execSync(`systemctl is-active ${SERVICE_NAME}`, {
          encoding: 'utf-8',
        }).trim()
        isActive = result === 'active'
      } catch {
        isActive = false
      }

      const statusData: Record<string, unknown> = {
        service: SERVICE_NAME,
        active: isActive,
      }

      if (isActive) {
        // status inspects this deployment service, so it must ignore the calling CLI
        // BEECODEAI_PORT override and use the service ExecStart port directly.
        const port = resolveServicePort()
        if (port === null) {
          statusData.port_error = '无法从 systemd service 解析监听端口'
        } else {
          statusData.port = port
          const url = `http://localhost:${port}/api/daemon/status`
          try {
            const response = await fetch(url, {
              signal: AbortSignal.timeout(3000),
            })
            if (response.ok) {
              const data = (await response.json()) as Record<string, unknown>
              statusData.buildId = data.buildId
              statusData.sdkVersion = data.sdkVersion
              statusData.activeQueries = data.activeQueries
              if (data.resourceMonitor) {
                statusData.resourceMonitor = data.resourceMonitor
              }
            } else {
              statusData.httpStatus = response.status
            }
          } catch {
            statusData.http_error = `无法连接 daemon (端口 ${port})`
          }
        }
      }

      output(statusData, (data) => {
        const d = data as Record<string, unknown>
        console.log(`服务: ${d.service}`)
        console.log(`状态: ${d.active ? '运行中' : '未运行'}`)
        if (d.port) {
          console.log(`端口: ${d.port}`)
          console.log(`构建: ${d.buildId ?? '开发构建'}`)
          console.log(`SDK 版本: ${d.sdkVersion}`)
          console.log(`活跃查询: ${d.activeQueries}`)
        }
        if (d.resourceMonitor) {
          const rm = d.resourceMonitor as Record<string, unknown>
          const psi = rm.psi as Record<string, unknown> | undefined
          if (psi) {
            console.log(`PSI 健康: memory=${psi.memory ?? 'unknown'} io=${psi.io ?? 'unknown'}`)
          }
        }
        if (d.port_error) {
          console.log(`端口: ${d.port_error}`)
        }
        if (d.http_error) {
          console.log(`HTTP: ${d.http_error}`)
        }
        if (d.httpStatus) {
          console.log(`HTTP 状态: ${d.httpStatus}`)
        }
      })
    })

  // daemon logs [-n N] [-f]
  daemon
    .command('logs')
    .description('查看 daemon 日志')
    .option('-n, --lines <n>', '显示行数', '50')
    .option('-f, --follow', '实时跟踪日志')
    .action((opts: { lines: string; follow?: boolean }) => {
      if (process.platform === 'darwin') {
        const logPath = join(homedir(), 'Library', 'Logs', `${SERVICE_NAME}.out.log`)
        execFileSync('tail', ['-n', opts.lines, ...(opts.follow ? ['-f'] : []), logPath], {
          stdio: 'inherit',
        })
        return
      }
      const args = [`-u ${SERVICE_NAME}`, `-n ${opts.lines}`]
      if (opts.follow) args.push('-f')

      try {
        execSync(`journalctl ${args.join(' ')}`, { stdio: 'inherit' })
      } catch {
        // Ctrl+C 时 journalctl 会退出非零，忽略
      }
    })

  registerDaemonResourceCommand(daemon)
}
