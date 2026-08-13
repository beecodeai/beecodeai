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

import { execSync } from 'node:child_process'
import { cpus } from 'node:os'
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
import { output, resolveServicePort } from '../shared'
import { registerDaemonResourceCommand } from './daemon-resource'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`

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
 * ExecStart 统一走 CLI 入口（src/cli/index.ts daemon run），让前台/后台运行用同一份代码路径。
 * 端口通过 --port 命令行参数下传，不再用 Environment=PORT（冗余，且会让人误以为 systemd 控制端口）。
 *
 * daemon 自举只依赖绝对宿主 Node 与绝对 tsx/CLI 入口。unit 不保存安装调用者的
 * PATH；Agent 命令环境由每个 Worker 的 login shell 独立建立。
 */
export interface ServiceFileRuntime {
  cwd: string
  home: string
  nodeExecPath: string
  user: string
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

export function generateServiceFile(port: number, runtime?: Partial<ServiceFileRuntime>): string {
  const cwd = runtime?.cwd ?? process.cwd()
  const home = runtime?.home ?? process.env.HOME ?? '/root'
  const nodeExecPath = runtime?.nodeExecPath ?? process.execPath
  const user = runtime?.user ?? process.env.USER ?? 'root'
  if (!isAbsolute(cwd) || !isAbsolute(nodeExecPath)) {
    throw new Error('daemon service bootstrap requires absolute cwd and Node executable paths')
  }
  const execArgs = [
    nodeExecPath,
    join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(cwd, 'src', 'cli', 'index.ts'),
    'daemon',
    'run',
    '--port',
    String(port),
  ]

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
Group=${user}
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
  const daemon = program.command('daemon').description('管理 daemon 服务')

  // daemon run [--port PORT]
  daemon
    .command('run')
    .description('前台运行 daemon（开发用）')
    .option('-p, --port <port>', '监听端口', String(DEV_PORT))
    .action((opts: { port: string }) => {
      process.env.PORT = opts.port
      import('../../index')
    })

  // daemon install [--port PORT]
  daemon
    .command('install')
    .description('安装 systemd 服务')
    .option('-p, --port <port>', '监听端口', String(DEPLOY_PORT))
    .action((opts: { port: string }) => {
      const port = parseInt(opts.port, 10)
      const serviceContent = generateServiceFile(port)

      try {
        // 写入 service 文件
        execSync(`sudo tee ${SERVICE_FILE} > /dev/null`, {
          input: serviceContent,
          stdio: ['pipe', 'inherit', 'inherit'],
        })

        // 重新加载 + 启用 + 重启
        // 用 restart 而非 start：start 对已运行服务是 no-op，升级部署时新代码不会生效；
        // restart 在服务未运行时等价于 start（systemd 保证），两种场景都正确。
        execSync('sudo systemctl daemon-reload', { stdio: 'inherit' })
        execSync(`sudo systemctl enable ${SERVICE_NAME}`, { stdio: 'inherit' })
        execSync(`sudo systemctl restart ${SERVICE_NAME}`, {
          stdio: 'inherit',
        })

        console.log(`服务已安装并启动 (端口: ${port})`)
        console.log(`服务文件: ${SERVICE_FILE}`)
        console.log(`查看日志: beecodeai daemon logs -f`)
      } catch (err) {
        console.error('安装服务失败:', err instanceof Error ? err.message : err)
        console.error('请确保有 sudo 权限')
        process.exit(1)
      }
    })

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载 systemd 服务')
    .action(() => {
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
          const url = `http://localhost:${port}/api/status`
          try {
            const response = await fetch(url, {
              signal: AbortSignal.timeout(3000),
            })
            if (response.ok) {
              const data = (await response.json()) as Record<string, unknown>
              statusData.version = data.version
              statusData.sdk_version = data.sdk_version
              statusData.active_queries = data.active_queries
              if (data.resource_monitor) {
                statusData.resource_monitor = data.resource_monitor
              }
            } else {
              statusData.http_status = response.status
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
          console.log(`版本: ${d.version}`)
          console.log(`SDK 版本: ${d.sdk_version}`)
          console.log(`活跃查询: ${d.active_queries}`)
        }
        if (d.resource_monitor) {
          const rm = d.resource_monitor as Record<string, unknown>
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
        if (d.http_status) {
          console.log(`HTTP 状态: ${d.http_status}`)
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
