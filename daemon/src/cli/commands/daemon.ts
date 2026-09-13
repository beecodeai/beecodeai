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
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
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
import {
  MACOS_CANONICAL_EXECUTABLE,
  MACOS_INSTALL_OWNER_PATH,
  MACOS_SERVICE_LABEL,
  MACOS_SYSTEM_CLI,
  MACOS_SYSTEM_PLIST,
  type MacOSAccountRecord,
  MacOSDaemonService,
  type MacOSInstallTarget,
  prepareMacOSUserDirectory,
  resolveMacOSDataRoot,
  resolveMacOSInstallTarget,
} from '../daemon-service-macos'
import { createWindowsDaemonService } from '../daemon-service-windows'
import { ensureMacOSCodeSignature } from '../launch-daemon'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'
import { resolveServicePort } from '../shared'
import { registerDaemonResourceCommand } from './daemon-resource'
import { registerDaemonVerifyRuntimeCommand } from './daemon-verify-runtime'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`

function legacyLaunchAgentPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${MACOS_SERVICE_LABEL}.plist`)
}

function legacyLaunchAgentDomain(uid: number): string {
  return `gui/${uid}`
}

function runLaunchctl(args: string[]): string {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

interface FileSnapshot {
  content: Buffer
  mode: number
  uid: number
  gid: number
}

function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
  )
}

function snapshotRegularFile(path: string): FileSnapshot | null {
  try {
    const metadata = lstatSync(path)
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`${path} must be a regular file`)
    }
    return {
      content: readFileSync(path),
      mode: metadata.mode & 0o777,
      uid: metadata.uid,
      gid: metadata.gid,
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return null
    throw error
  }
}

function restoreRegularFile(path: string, snapshot: FileSnapshot | null): void {
  if (!snapshot) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${randomUUID()}.rollback`)
  try {
    writeFileSync(temporary, snapshot.content, { flag: 'wx', mode: snapshot.mode })
    chownSync(temporary, snapshot.uid, snapshot.gid)
    chmodSync(temporary, snapshot.mode)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readMacOSAccount(user: string): MacOSAccountRecord {
  const readId = (flag: string) => execFileSync('id', [flag, user], { encoding: 'utf8' }).trim()
  const details = execFileSync(
    'dscl',
    ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory', 'UserShell'],
    { encoding: 'utf8' },
  )
  const value = (field: string) => {
    const match = new RegExp(`^${field}:\\s*(.+)$`, 'm').exec(details)
    if (!match?.[1]) throw new Error(`account database is missing ${field}`)
    return match[1].trim()
  }
  return {
    user,
    group: readId('-gn'),
    uid: Number(readId('-u')),
    gid: Number(readId('-g')),
    home: value('NFSHomeDirectory'),
    shell: value('UserShell'),
  }
}

function readMacOSInstallOwner(): string | undefined {
  if (existsSync(MACOS_INSTALL_OWNER_PATH)) {
    const metadata = lstatSync(MACOS_INSTALL_OWNER_PATH)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== 0) {
      throw new Error('invalid macOS daemon install owner metadata')
    }
    const user = readFileSync(MACOS_INSTALL_OWNER_PATH, 'utf8').trim()
    if (!user || hasControlCharacters(user)) {
      throw new Error('invalid macOS daemon install owner metadata')
    }
    return user
  }
  if (!existsSync(MACOS_SYSTEM_PLIST)) return undefined
  return execFileSync('plutil', ['-extract', 'UserName', 'raw', '-o', '-', MACOS_SYSTEM_PLIST], {
    encoding: 'utf8',
  }).trim()
}

function installedMacOSTarget(): MacOSInstallTarget {
  const user = readMacOSInstallOwner()
  if (!user) throw new Error('macOS daemon is not installed')
  const account = readMacOSAccount(user)
  return { ...account, executablePath: MACOS_CANONICAL_EXECUTABLE }
}

function validateManagedSymlink(path: string, expectedTarget: string): boolean {
  try {
    const metadata = lstatSync(path)
    if (!metadata.isSymbolicLink() || readlinkSync(path) !== expectedTarget) {
      throw new Error(`refusing to remove unknown install path: ${path}`)
    }
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return false
    throw error
  }
}

function validateManagedExecutable(path: string): void {
  const executable = lstatSync(path)
  if (!executable.isFile() || executable.isSymbolicLink() || executable.uid !== 0) {
    throw new Error(`refusing to remove unknown install path: ${path}`)
  }
}

function removeManagedSymlink(
  path: string,
  expectedTarget: string,
  remove: (path: string) => void = (target) => rmSync(target),
): void {
  if (validateManagedSymlink(path, expectedTarget)) remove(path)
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

function writeRootFileAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    chownSync(temporary, 0, 0)
    chmodSync(temporary, mode)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function macOSInstallService(
  target: MacOSInstallTarget,
  privileged: boolean,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  restoreConfiguration?: () => Promise<void>,
) {
  const legacyPlist = legacyLaunchAgentPath(target.home)
  const runPrivileged = (command: string, args: string[]) => {
    if (privileged) execFileSync(command, args, { stdio: 'inherit' })
    else execFileSync('sudo', [command, ...args], { stdio: 'inherit' })
  }
  return new MacOSDaemonService(target, {
    ensureSignature: async () =>
      ensureMacOSCodeSignature(target.executablePath, (args) =>
        execFileSync('codesign', args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit'],
        }),
      ),
    readPlist: async () =>
      existsSync(MACOS_SYSTEM_PLIST) ? readFileSync(MACOS_SYSTEM_PLIST, 'utf8') : null,
    writePlist: async (content) => {
      prepareMacOSUserDirectory(join(target.home, 'Library', 'Logs'), target.uid, target.gid)
      writeRootFileAtomic(MACOS_SYSTEM_PLIST, content, 0o600)
    },
    restorePlist: async (content) => {
      if (content === null) rmSync(MACOS_SYSTEM_PLIST, { force: true })
      else writeRootFileAtomic(MACOS_SYSTEM_PLIST, content, 0o600)
    },
    restoreConfiguration,
    runLaunchctl: async (args) => runPrivileged('launchctl', args),
    removePlist: async () => runPrivileged('rm', ['-f', MACOS_SYSTEM_PLIST]),
    definitionExists: async () => existsSync(MACOS_SYSTEM_PLIST),
    readActive: async () => {
      try {
        runLaunchctl(['print', `system/${MACOS_SERVICE_LABEL}`])
        return true
      } catch {
        return false
      }
    },
    readHealth: async () => {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${DEPLOY_PORT}/api/daemon/status`, {
          signal: AbortSignal.timeout(1500),
        })
        return response.ok
      } catch {
        return false
      }
    },
    readRegistered: async () => {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${DEPLOY_PORT}/api/daemon/status`, {
          signal: AbortSignal.timeout(1500),
        })
        if (!response.ok) return false
        const body = (await response.json()) as {
          computerControl?: { register?: { state?: string } }
        }
        return body.computerControl?.register?.state === 'registered'
      } catch {
        return false
      }
    },
    readLegacyActive: async () => {
      try {
        runLaunchctl(['print', `${legacyLaunchAgentDomain(target.uid)}/${MACOS_SERVICE_LABEL}`])
        return true
      } catch {
        return false
      }
    },
    removeLegacyPlist: async () => runPrivileged('rm', ['-f', legacyPlist]),
    validateUninstall: async () => {
      if (readMacOSInstallOwner() !== target.user) {
        throw new Error('macOS daemon install owner changed')
      }
      validateManagedSymlink(MACOS_SYSTEM_CLI, MACOS_CANONICAL_EXECUTABLE)
      validateManagedSymlink(join(target.home, '.local', 'bin', 'beecodeai'), MACOS_SYSTEM_CLI)
      validateManagedExecutable(MACOS_CANONICAL_EXECUTABLE)
    },
    removeInstallation: async () => {
      if (readMacOSInstallOwner() !== target.user) {
        throw new Error('macOS daemon install owner changed')
      }
      const privilegedRemove = (path: string) => runPrivileged('rm', ['-f', path])
      removeManagedSymlink(MACOS_SYSTEM_CLI, MACOS_CANONICAL_EXECUTABLE, privilegedRemove)
      removeManagedSymlink(
        join(target.home, '.local', 'bin', 'beecodeai'),
        MACOS_SYSTEM_CLI,
        privilegedRemove,
      )
      validateManagedExecutable(MACOS_CANONICAL_EXECUTABLE)
      privilegedRemove(MACOS_CANONICAL_EXECUTABLE)
      privilegedRemove(MACOS_INSTALL_OWNER_PATH)
    },
    tailLogs: async (lines, follow) => {
      execFileSync(
        'tail',
        [
          '-n',
          lines,
          ...(follow ? ['-f'] : []),
          join(target.home, 'Library', 'Logs', `${SERVICE_NAME}.out.log`),
        ],
        { stdio: 'inherit' },
      )
    },
  })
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
      let rollbackConfig: (() => Promise<void>) | undefined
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
        if (runtime.uid !== 0) {
          throw new Error('macOS daemon install must run through the release install.sh with sudo')
        }
        const target = resolveMacOSInstallTarget(
          runtime.env,
          readMacOSAccount,
          readMacOSInstallOwner(),
        )
        const dataRoot = await resolveMacOSDataRoot(runtime.env, target, async (path) => {
          try {
            const metadata = lstatSync(path)
            if (!metadata.isDirectory() && !metadata.isSymbolicLink()) {
              throw new Error('BEECODEAI_DIR must be a directory')
            }
            return metadata.isSymbolicLink()
          } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
              return false
            }
            throw error
          }
        })
        prepareMacOSUserDirectory(dataRoot, target.uid, target.gid)
        execFileSync('sudo', ['-u', target.user, 'test', '-r', dataRoot])
        execFileSync('sudo', ['-u', target.user, 'test', '-w', dataRoot])
        writeRootFileAtomic(MACOS_INSTALL_OWNER_PATH, `${target.user}\n`, 0o644)
        configPath = join(dataRoot, 'daemon-config.json')
        const configSnapshot = snapshotRegularFile(configPath)
        let configurationRestored = false
        writeConfig = (config) =>
          writeCanonicalComputerConfig(configPath, config, {
            uid: target.uid,
            gid: target.gid,
            dataRoot,
          })
        rollbackConfig = async () => {
          if (configurationRestored) return
          restoreRegularFile(configPath, configSnapshot)
          configurationRestored = true
        }
        service = macOSInstallService(target, true, fetchImpl, rollbackConfig)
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
          rollbackConfig,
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
        await macOSInstallService(installedMacOSTarget(), runtime.uid === 0, fetchImpl).uninstall()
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
        await macOSInstallService(installedMacOSTarget(), runtime.uid === 0, fetchImpl).start()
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
        await macOSInstallService(installedMacOSTarget(), runtime.uid === 0, fetchImpl).stop()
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
        await macOSInstallService(installedMacOSTarget(), runtime.uid === 0, fetchImpl).restart()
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
        const target = installedMacOSTarget()
        const serviceStatus = await macOSInstallService(
          target,
          runtime.uid === 0,
          fetchImpl,
        ).status()
        const statusData: Record<string, unknown> = {
          ...serviceStatus,
          port: DEPLOY_PORT,
        }
        if (serviceStatus.active) {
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
          write(`模式: ${d.mode}`)
          write(`域: ${d.domain}`)
          write(`定义: ${d.defined ? '已安装' : '未安装'}`)
          write(`状态: ${d.active ? '运行中' : '未运行'}`)
          write(`健康: ${d.health ? '正常' : '不可用'}`)
          write(`注册: ${d.registered ? '已注册' : '未注册'}`)
          write(`端口: ${d.port}`)
          if (d.buildId) write(`构建: ${d.buildId}`)
          if (d.http_error) write(`HTTP: ${d.http_error}`)
          if (d.httpStatus) write(`HTTP 状态: ${d.httpStatus}`)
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
        await macOSInstallService(installedMacOSTarget(), runtime.uid === 0, fetchImpl).logs(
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
