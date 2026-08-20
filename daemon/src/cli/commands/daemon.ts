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
import { readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'
import { writeComputerConfigAtomic as writeCanonicalComputerConfig } from '../../../install-support/config-contract.mjs'
import { readComputerConfig } from '../../computer/config'
import {
  DEPLOY_ENV,
  DEPLOY_PORT,
  DEV_PORT,
  getBeecodeaiDir,
  getEnvSuffixFor,
} from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import {
  assertServiceInstallInvocation,
  installDaemon,
  mergeInstallRollbackError,
} from '../daemon-install'
import { LinuxDaemonService, resolveLinuxInstallTarget } from '../daemon-service-linux'
import { MACOS_SERVICE_LABEL, MacOSDaemonService } from '../daemon-service-macos'
import { createWindowsDaemonService } from '../daemon-service-windows'
import { ensureMacOSCodeSignature } from '../launch-agent'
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

function runLaunchctl(args: string[]): string {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function parseComputerId(value: string): number {
  const computerId = Number(value)
  if (!Number.isSafeInteger(computerId) || computerId <= 0) {
    throw new Error('Computer ID 必须是正安全整数')
  }
  return computerId
}

async function waitWindowsInstallReady(): Promise<void> {
  let lastState = 'Daemon health or Server registration is not ready'
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:9690/api/daemon/status', {
        signal: AbortSignal.timeout(1500),
      })
      if (response.ok) {
        const body = (await response.json()) as {
          status?: string
          computerControl?: { register?: { state?: string } }
        }
        if (body.status === 'ok' && body.computerControl?.register?.state === 'registered') return
        lastState = `Daemon status=${body.status ?? 'unknown'}, register=${body.computerControl?.register?.state ?? 'unknown'}`
      } else {
        lastState = `Daemon status HTTP ${response.status}`
      }
    } catch (error) {
      lastState = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(
    `Daemon health or Server registration did not become ready within 30 seconds: ${lastState}`,
  )
}

function installConfigPath(home: string): string {
  if (process.env.BEECODEAI_DIR) return join(getBeecodeaiDir(), 'daemon-config.json')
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
  const root = join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'BeeCodeAI')
  return createWindowsDaemonService(
    join(root, 'beecodeai.exe'),
    home,
    join(root, 'beecodeai-desktop.exe'),
  )
}

function macOSInstallService(home: string, executablePath: string) {
  const service = new MacOSDaemonService(
    { home, executablePath, uid: process.getuid?.() ?? 0 },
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
          runLaunchctl(['print', `${launchAgentDomain()}/${MACOS_SERVICE_LABEL}`])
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
    .command('install')
    .description('安装并重启 daemon')
    .requiredOption('--computer-id <id>', 'Computer ID', parseComputerId)
    .requiredOption('--server-url <url>', 'Server URL')
    .action(async (options: { computerId: number; serverUrl: string }) => {
      const self = resolveSelfInvocation()
      let service: { install(): Promise<unknown> }
      let writeConfig: (config: { computerId: number; serverUrl: string }) => Promise<void>
      let result: unknown
      if (process.platform === 'linux') {
        assertServiceInstallInvocation(process.platform, self.argsPrefix)
        const target = resolveLinuxInstallTarget(
          process.env,
          (user) => execFileSync('getent', ['passwd', user], { encoding: 'utf8' }),
          (gid) => execFileSync('getent', ['group', String(gid)], { encoding: 'utf8' }),
        )
        service = linuxDaemonService(self.executable, target)
        writeConfig = (config) =>
          writeCanonicalComputerConfig(installConfigPath(target.home), config, {
            uid: target.uid,
            gid: target.gid,
            dataRoot: join(target.home, `.beecodeai${getEnvSuffixFor(DEPLOY_ENV)}`),
          })
      } else if (process.platform === 'darwin') {
        assertServiceInstallInvocation(process.platform, self.argsPrefix)
        if ((process.getuid?.() ?? 0) === 0) {
          throw new Error('macOS daemon install must run as the desktop user, without sudo')
        }
        const home = homedir()
        service = macOSInstallService(home, self.executable)
        writeConfig = (config) => writeCanonicalComputerConfig(installConfigPath(home), config)
      } else {
        const home = homedir()
        const windowsService = windowsDaemonService()
        const configPath = installConfigPath(home)
        const previousStatus = await windowsService.status()
        let previousConfig: Buffer | undefined
        try {
          previousConfig = await readFile(configPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        try {
          await installDaemon(options, {
            writeConfig: (config) => writeCanonicalComputerConfig(configPath, config),
            installService: async () => {
              result = await windowsService.install()
            },
          })
          await waitWindowsInstallReady()
        } catch (error) {
          const rollbackErrors: unknown[] = []
          try {
            if (previousConfig) await writeFile(configPath, previousConfig)
            else await rm(configPath, { force: true })
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError)
          }
          if (previousStatus.taskState === 'Absent') {
            try {
              await windowsService.uninstall()
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          } else if (previousStatus.taskState === 'Unknown') {
            rollbackErrors.push(new Error('Cannot restore Windows daemon: task state query failed'))
          } else {
            try {
              if (previousStatus.taskState === 'Running') await windowsService.restart()
              else if (previousStatus.enabled) {
                await windowsService.start()
                await windowsService.stop()
              } else {
                await windowsService.stop()
                await windowsService.disable()
              }
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          }
          throw mergeInstallRollbackError(error, rollbackErrors)
        }
        output(result ?? { ok: true }, (value) => console.log(JSON.stringify(value)))
        return
      }
      await installDaemon(options, {
        writeConfig,
        installService: async () => {
          result = await service.install()
        },
      })
      output(result ?? { ok: true }, (value) => console.log(JSON.stringify(value)))
    })

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载 daemon 系统服务')
    .action(async () => {
      if (process.platform === 'win32') {
        const result = await windowsDaemonService().uninstall()
        console.log(`任务: ${result.service}，状态: ${result.active ? '运行中' : '已停止'}`)
        return
      }
      if (process.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable).uninstall()
        console.log('服务已卸载')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).uninstall()
      console.log('服务已卸载')
    })

  // daemon start
  daemon
    .command('start')
    .description('启动 daemon 服务')
    .action(async () => {
      if (process.platform === 'win32') {
        const result = await windowsDaemonService().start()
        console.log(`任务: ${result.service}，状态: ${result.active ? '运行中' : '已停止'}`)
        return
      }
      if (process.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable).start()
        console.log('服务已启动')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).start()
      console.log('服务已启动')
    })

  // daemon stop
  daemon
    .command('stop')
    .description('停止 daemon 服务')
    .action(async () => {
      if (process.platform === 'win32') {
        const result = await windowsDaemonService().stop()
        console.log(`任务: ${result.service}，状态: ${result.active ? '运行中' : '已停止'}`)
        return
      }
      if (process.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable).stop()
        console.log('服务已停止')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).stop()
      console.log('服务已停止')
    })

  // daemon restart
  daemon
    .command('restart')
    .description('重启 daemon 服务')
    .action(async () => {
      if (process.platform === 'win32') {
        const result = await windowsDaemonService().restart()
        console.log(`任务: ${result.service}，状态: ${result.active ? '运行中' : '已停止'}`)
        return
      }
      if (process.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable).restart()
        console.log('服务已重启')
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable).restart()
      console.log('服务已重启')
    })

  // daemon status
  daemon
    .command('status')
    .description('查看 daemon 状态')
    .action(async () => {
      if (process.platform === 'win32') {
        const statusData = await windowsDaemonService().status()
        const config = await readComputerConfig(installConfigPath(homedir()))
        const enrichedStatus: Record<string, unknown> = {
          ...statusData,
          configured: config.valid,
          serverUrl: config.valid ? config.config.serverUrl : null,
          computerId: config.valid ? config.config.computerId : null,
        }
        try {
          const response = await fetch('http://127.0.0.1:9690/api/daemon/status', {
            signal: AbortSignal.timeout(1500),
          })
          if (response.ok) Object.assign(enrichedStatus, await response.json())
          else enrichedStatus.httpStatus = response.status
        } catch (error) {
          enrichedStatus.http_error = error instanceof Error ? error.message : String(error)
        }
        output(enrichedStatus, (data) => {
          const d = data as Record<string, unknown>
          console.log(`任务: ${d.service}`)
          console.log(`状态: ${d.active ? '运行中' : '未运行'}`)
          console.log(`任务状态: ${d.taskState}`)
          console.log(`Daemon health: ${d.health ? '正常' : '不可用'}`)
        })
        return
      }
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
    .action(async (opts: { lines: string; follow?: boolean }) => {
      if (process.platform === 'win32') {
        console.log(await windowsDaemonService().logs(opts.lines, opts.follow ?? false))
        return
      }
      if (process.platform === 'darwin') {
        await macOSInstallService(homedir(), resolveSelfInvocation().executable).logs(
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

  registerDaemonResourceCommand(daemon)
}
