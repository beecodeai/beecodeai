/**
 * daemon 子命令组 — 管理 daemon 服务
 *
 * beecodeai daemon run [--port PORT]
 * beecodeai daemon install [--config <config>]
 * beecodeai daemon uninstall
 * beecodeai daemon start
 * beecodeai daemon stop
 * beecodeai daemon restart
 * beecodeai daemon status
 * beecodeai daemon logs [-n N] [-f]
 */

import { execFileSync, execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'
import {
  parseDaemonInstallConfig,
  writeComputerConfigAtomic as writeCanonicalComputerConfig,
} from '../../../install-support/config-contract.mjs'
import {
  type ComputerConfigRead,
  readComputerConfig,
  readOptionalComputerConfig,
} from '../../computer/config'
import { DEPLOY_ENV, DEPLOY_PORT, DEV_PORT, getEnvSuffixFor } from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import { assertServiceInstallInvocation, installDaemon } from '../daemon-install'
import { LinuxDaemonService, resolveLinuxInstallTarget } from '../daemon-service-linux'
import { MACOS_SERVICE_LABEL, MacOSDaemonService } from '../daemon-service-macos'
import { createWindowsDaemonService } from '../daemon-service-windows'
import { ensureMacOSCodeSignature } from '../launch-agent'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'
import { resolveServicePort } from '../shared'
import { registerDaemonResourceCommand } from './daemon-resource'
import { registerDaemonVerifyRuntimeCommand } from './daemon-verify-runtime'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`
const LAUNCH_AGENT_LABEL = `com.beecodeai.daemon.${DEPLOY_ENV}`

function launchAgentPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
}

function launchAgentDomain(uid: number): string {
  return `gui/${uid}`
}

function runLaunchctl(args: string[]): string {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function installConfigPath(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (env.BEECODEAI_DIR) return join(env.BEECODEAI_DIR, 'daemon-config.json')
  return join(home, `.beecodeai${getEnvSuffixFor(DEPLOY_ENV)}`, 'daemon-config.json')
}

function linuxDaemonService(
  executablePath: string,
  target?: ReturnType<typeof resolveLinuxInstallTarget>,
) {
  const service = new LinuxDaemonService(target, {
    executablePath,
    writeUnit: async (content) => {
      mkdirSync('/etc/systemd/system', { recursive: true })
      writeFileSync(SERVICE_FILE, content, { mode: 0o644 })
    },
    runSystemctl: async (args) => {
      execFileSync('systemctl', args, { stdio: 'inherit' })
    },
    runSudo: async (args) => {
      execFileSync('sudo', args, { stdio: 'inherit' })
    },
    removeUnit: async () => {
      execFileSync('sudo', ['rm', '-f', SERVICE_FILE], { stdio: 'inherit' })
    },
    readActive: async () => {
      try {
        return (
          execFileSync('systemctl', ['is-active', SERVICE_NAME], { encoding: 'utf8' }).trim() ===
          'active'
        )
      } catch {
        return false
      }
    },
    runJournalctl: async (lines, follow) => {
      execFileSync('journalctl', ['-u', SERVICE_NAME, '-n', lines, ...(follow ? ['-f'] : [])], {
        stdio: 'inherit',
      })
    },
  })
  return service
}

function windowsDaemonService() {
  const home = homedir()
  return createWindowsDaemonService(
    join(home, 'AppData', 'Local', 'BeeCodeAI', 'bin', 'beecodeai.exe'),
    home,
  )
}

export function enrichWindowsDaemonStatus(
  statusData: object,
  config: ComputerConfigRead,
  daemonStatus: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...statusData,
    configured: config.valid,
    serverUrl: config.valid ? config.config.serverUrl : null,
    computerId: config.valid ? config.config.computerId : null,
    ...daemonStatus,
  }
}

function macOSInstallService(home: string, executablePath: string, uid: number) {
  const service = new MacOSDaemonService(
    { home, executablePath, uid },
    {
      ensureSignature: async () =>
        ensureMacOSCodeSignature(executablePath, (args) =>
          execFileSync('codesign', args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'inherit'],
          }),
        ),
      writePlist: async (content) => {
        mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 })
        mkdirSync(join(home, 'Library', 'Logs'), { recursive: true, mode: 0o700 })
        writeFileSync(launchAgentPath(home), content, { mode: 0o600 })
      },
      runLaunchctl: async (args) => {
        runLaunchctl(args)
      },
      removePlist: async () => {
        rmSync(launchAgentPath(home), { force: true })
      },
      readActive: async () => {
        try {
          runLaunchctl(['print', `${launchAgentDomain(uid)}/${MACOS_SERVICE_LABEL}`])
          return true
        } catch {
          return false
        }
      },
      tailLogs: async (lines, follow) => {
        execFileSync(
          'tail',
          [
            '-n',
            lines,
            ...(follow ? ['-f'] : []),
            join(home, 'Library', 'Logs', `${SERVICE_NAME}.out.log`),
          ],
          {
            stdio: 'inherit',
          },
        )
      },
    },
  )
  return service
}

export function registerDaemonCommands(program: Command, services: CliCommandServices): void {
  const { output, runtime, write } = services
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input, init)
  const daemon = addPublicCommand(program, 'daemon')

  // daemon run [--port PORT]
  daemon
    .command('run')
    .description('前台运行 daemon（开发用）')
    .option('-p, --port <port>', '监听端口', String(DEV_PORT))
    .action(async (opts: { port: string }) => {
      await runtime.runDaemon(opts.port)
    })

  daemon
    .command('install')
    .description('安装 daemon；提供配置时写入配置并启动')
    .option('--config <config>', 'Daemon 安装配置')
    .action(async (options: { config?: string }) => {
      const self = resolveSelfInvocation()
      let service: { install(options?: { start?: boolean }): Promise<unknown> }
      let configPath: string
      let writeConfig: (config: {
        computerId: number
        serverUrl: string
        computerToken: string
      }) => Promise<void>
      if (runtime.platform === 'linux') {
        assertServiceInstallInvocation(runtime.platform, self.argsPrefix)
        const target = resolveLinuxInstallTarget(
          runtime.env,
          (user) => execFileSync('getent', ['passwd', user], { encoding: 'utf8' }),
          (gid) => execFileSync('getent', ['group', String(gid)], { encoding: 'utf8' }),
        )
        service = linuxDaemonService(self.executable, target)
        configPath = installConfigPath(target.home, runtime.env)
        writeConfig = (config) =>
          writeCanonicalComputerConfig(configPath, config, {
            uid: target.uid,
            gid: target.gid,
            dataRoot: join(target.home, `.beecodeai${getEnvSuffixFor(DEPLOY_ENV)}`),
          })
      } else if (runtime.platform === 'darwin') {
        assertServiceInstallInvocation(runtime.platform, self.argsPrefix)
        if (runtime.uid === 0) {
          throw new Error('macOS daemon install must run as the desktop user, without sudo')
        }
        const home = homedir()
        service = macOSInstallService(home, self.executable, runtime.uid)
        configPath = installConfigPath(home, runtime.env)
        writeConfig = (config) => writeCanonicalComputerConfig(configPath, config)
      } else {
        const home = homedir()
        service = windowsDaemonService()
        configPath = installConfigPath(home, runtime.env)
        writeConfig = (config) => writeCanonicalComputerConfig(configPath, config)
      }
      let result: unknown
      if (options.config !== undefined) {
        const config = parseDaemonInstallConfig(options.config)
        await installDaemon(config, {
          fetch: fetchImpl,
          writeConfig,
          installService: async () => {
            result = await service.install()
          },
        })
      } else {
        const existing = await readOptionalComputerConfig(configPath)
        if (existing.exists && !existing.valid) {
          throw new Error(`现有 Daemon 配置无效：${existing.issues.join('; ')}`)
        }
        result = await service.install({ start: existing.exists })
      }
      output(result ?? { ok: true }, (value) => write(JSON.stringify(value)))
    })

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载 daemon 系统服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        const result = await windowsDaemonService().uninstall()
        write(JSON.stringify(result))
        return
      }
      if (runtime.platform === 'darwin') {
        await macOSInstallService(
          homedir(),
          resolveSelfInvocation().executable,
          runtime.uid,
        ).uninstall()
        write('服务已卸载')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).uninstall()
      write('服务已卸载')
    })

  // daemon start
  daemon
    .command('start')
    .description('启动 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        const result = await windowsDaemonService().start()
        write(JSON.stringify(result))
        return
      }
      if (runtime.platform === 'darwin') {
        await macOSInstallService(
          homedir(),
          resolveSelfInvocation().executable,
          runtime.uid,
        ).start()
        write('服务已启动')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).start()
      write('服务已启动')
    })

  // daemon stop
  daemon
    .command('stop')
    .description('停止 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        const result = await windowsDaemonService().stop()
        write(JSON.stringify(result))
        return
      }
      if (runtime.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable, runtime.uid).stop()
        write('服务已停止')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).stop()
      write('服务已停止')
    })

  // daemon restart
  daemon
    .command('restart')
    .description('重启 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        const result = await windowsDaemonService().restart()
        write(JSON.stringify(result))
        return
      }
      if (runtime.platform === 'darwin') {
        await macOSInstallService(
          homedir(),
          resolveSelfInvocation().executable,
          runtime.uid,
        ).restart()
        write('服务已重启')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).restart()
      write('服务已重启')
    })

  // daemon status
  daemon
    .command('status')
    .description('查看 daemon 状态')
    .action(async () => {
      if (runtime.platform === 'win32') {
        const statusData = await windowsDaemonService().status()
        const config = await readComputerConfig(installConfigPath(homedir(), runtime.env))
        const enrichedStatus = enrichWindowsDaemonStatus(statusData, config)
        try {
          const response = await fetchImpl('http://127.0.0.1:9690/api/daemon/status', {
            signal: AbortSignal.timeout(1500),
          })
          if (response.ok) {
            Object.assign(enrichedStatus, await response.json())
          } else {
            enrichedStatus.httpStatus = response.status
          }
        } catch (error) {
          enrichedStatus.http_error = error instanceof Error ? error.message : String(error)
        }
        output(enrichedStatus, (data) => write(JSON.stringify(data)))
        return
      }
      if (runtime.platform === 'darwin') {
        let isActive = false
        try {
          runLaunchctl(['print', `${launchAgentDomain(runtime.uid)}/${LAUNCH_AGENT_LABEL}`])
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
            const response = await fetchImpl(`http://localhost:${DEPLOY_PORT}/api/daemon/status`, {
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
          write(`服务: ${d.service}`)
          write(`状态: ${d.active ? '运行中' : '未运行'}`)
          write(`端口: ${d.port}`)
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
            const response = await fetchImpl(url, {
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
        write(`服务: ${d.service}`)
        write(`状态: ${d.active ? '运行中' : '未运行'}`)
        if (d.port) {
          write(`端口: ${d.port}`)
          write(`构建: ${d.buildId ?? '开发构建'}`)
          write(`SDK 版本: ${d.sdkVersion}`)
          write(`活跃查询: ${d.activeQueries}`)
        }
        if (d.resourceMonitor) {
          const rm = d.resourceMonitor as Record<string, unknown>
          const psi = rm.psi as Record<string, unknown> | undefined
          if (psi) {
            write(`PSI 健康: memory=${psi.memory ?? 'unknown'} io=${psi.io ?? 'unknown'}`)
          }
        }
        if (d.port_error) {
          write(`端口: ${d.port_error}`)
        }
        if (d.http_error) {
          write(`HTTP: ${d.http_error}`)
        }
        if (d.httpStatus) {
          write(`HTTP 状态: ${d.httpStatus}`)
        }
      })
    })

  // daemon logs [-n N] [-f]
  daemon
    .command('logs')
    .description('查看 daemon 日志')
    .option('-n, --lines <n>', '显示行数', '50')
    .option('-f, --follow', '实时跟踪日志')
    .action(async (opts: { lines: string; follow?: boolean }) => {
      if (runtime.platform === 'win32') {
        const result = await windowsDaemonService().logs(opts.lines, opts.follow ?? false)
        if (result) write(result)
        return
      }
      if (runtime.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable, runtime.uid).logs(
          opts.lines,
          opts.follow ?? false,
        )
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).logs(
        opts.lines,
        opts.follow ?? false,
      )
    })

  registerDaemonResourceCommand(daemon, services)
  registerDaemonVerifyRuntimeCommand(daemon, services)
}
