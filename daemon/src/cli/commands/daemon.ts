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

import { execFileSync, execSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { Command } from 'commander'
import {
  parseDaemonInstallConfig,
  writeComputerConfigAtomic as writeCanonicalComputerConfig,
} from '../../../install-support/config-contract.mjs'
import { buildId } from '../../build-id'
import {
  type ComputerConfigRead,
  readComputerConfig,
  readOptionalComputerConfig,
} from '../../computer/config'
import {
  getDeployment,
  getDeploymentDir,
  getDeploymentExecutable,
  linuxServiceName,
  macosServiceLabel,
  validateDeploymentCode,
} from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import {
  assertServiceInstallInvocation,
  installDaemon,
  resolveHostExecutableEscalationArgv,
  resolveInstallEscalation,
} from '../daemon-install'
import { LinuxDaemonService, resolveLinuxInstallTarget } from '../daemon-service-linux'
import {
  assertNoLegacyMacOSInstallation,
  MacOSDaemonService,
  type MacOSInstallTarget,
  macosExecutablePath,
  macosInstallOwnerPath,
  macosLogName,
  macosLogsDir,
  macosPlistPath,
  readMacOSAccount,
  removeMacOSQuarantine,
  resolveMacOSInstallTarget,
} from '../daemon-service-macos'
import {
  createWindowsDaemonService,
  readWindowsTaskDefinition,
  windowsTaskName,
} from '../daemon-service-windows'
import {
  buildServiceInspection,
  hostBinaryPath,
  hostLaunchDaemonLabel,
  hostLogName,
  hostServiceFile,
  hostTimerFile,
  hostUnitBase,
  type InspectAccount,
  LinuxHostService,
  MacOSHostService,
  readHostStatus,
  readMacOSHostStatus,
  resolveHostPaths,
  resolveLinuxAccountByUid,
} from '../host'
import { ensureMacOSCodeSignature } from '../launch-daemon'
import { addPublicCommand } from '../public-command-metadata'
import { runRootTick } from '../root-tick'
import { type CliCommandServices, invalidParams, operationFailed } from '../runtime-services'
import { probeDaemonStatus, readDeploymentRuntimeState } from '../shared'
import {
  readWindowsHostSettings,
  resolveWindowsRunAsAdmin,
  windowsHostSettingsPath,
} from '../windows-host-settings'
import { registerDaemonResourceCommand } from './daemon-resource'
import { registerDaemonVerifyRuntimeCommand } from './daemon-verify-runtime'

function linuxServiceFile(deployment: string): string {
  return `/etc/systemd/system/${linuxServiceName(deployment)}.service`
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
      throw operationFailed(`${path} must be a regular file`)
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

function readMacOSInstallOwnerAt(deployment: string, home: string): string | undefined {
  const ownerPath = macosInstallOwnerPath(deployment, home)
  if (existsSync(ownerPath)) {
    const metadata = lstatSync(ownerPath)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== 0) {
      throw operationFailed('invalid macOS daemon install owner metadata')
    }
    const user = readFileSync(ownerPath, 'utf8').trim()
    if (!user || hasControlCharacters(user)) {
      throw operationFailed('invalid macOS daemon install owner metadata')
    }
    return user
  }
  const plistPath = macosPlistPath(deployment)
  if (!existsSync(plistPath)) return undefined
  return execFileSync('plutil', ['-extract', 'UserName', 'raw', '-o', '-', plistPath], {
    encoding: 'utf8',
  }).trim()
}

function readMacOSInstallOwner(deployment: string): string | undefined {
  return readMacOSInstallOwnerAt(deployment, homedir())
}

function installedMacOSTarget(deployment: string): MacOSInstallTarget {
  const user = readMacOSInstallOwner(deployment)
  if (!user) throw operationFailed('macOS daemon is not installed')
  const account = readMacOSAccount(user)
  return { ...account, executablePath: macosExecutablePath(deployment, account.home) }
}

function validateManagedExecutable(path: string): void {
  const executable = lstatSync(path)
  if (!executable.isFile() || executable.isSymbolicLink()) {
    throw operationFailed(`refusing to remove unknown install path: ${path}`)
  }
}

function installConfigPath(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  deployment: string,
): string {
  if (env.BEECODEAI_DIR) return join(env.BEECODEAI_DIR, 'daemon-config.json')
  return join(getDeploymentDir(deployment, home), 'daemon-config.json')
}

function linuxDaemonService(
  executablePath: string,
  target: ReturnType<typeof resolveLinuxInstallTarget> | undefined,
  deployment: string,
  port?: number,
) {
  const serviceName = linuxServiceName(deployment)
  const serviceFile = linuxServiceFile(deployment)
  const service = new LinuxDaemonService(target, {
    executablePath,
    deployment,
    port,
    writeUnit: async (content) => {
      mkdirSync('/etc/systemd/system', { recursive: true })
      writeFileSync(serviceFile, content, { mode: 0o644 })
    },
    runSystemctl: async (args) => {
      execFileSync('systemctl', args, { stdio: 'inherit' })
    },
    runSudo: async (args) => {
      execFileSync('sudo', args, { stdio: 'inherit' })
    },
    removeUnit: async () => {
      execFileSync('sudo', ['rm', '-f', serviceFile], { stdio: 'inherit' })
    },
    unitExists: async () => existsSync(serviceFile),
    readActive: async () => {
      try {
        return (
          execFileSync('systemctl', ['is-active', serviceName], { encoding: 'utf8' }).trim() ===
          'active'
        )
      } catch {
        return false
      }
    },
    runJournalctl: async (lines, follow) => {
      // daemon logs 同时 tail host 日志（E2）：host 是独立 unit，失败原因通常只在这里。
      execFileSync(
        'journalctl',
        [
          '-u',
          serviceName,
          '-u',
          `${hostUnitBase(deployment)}.service`,
          '-n',
          lines,
          ...(follow ? ['-f'] : []),
        ],
        { stdio: 'inherit' },
      )
    },
  })
  return service
}

/** Windows 安装目录名前缀：%LOCALAPPDATA%/BeeCodeAI-<代号>。 */
const WINDOWS_INSTALL_DIR_PREFIX = 'BeeCodeAI-'

/** 从安装目录名 BeeCodeAI-<代号> 推导部署代号；不是该形态或代号非法时返回 null。 */
export function deploymentFromInstallRoot(installRoot: string): string | null {
  const name = basename(resolve(installRoot))
  if (!name.startsWith(WINDOWS_INSTALL_DIR_PREFIX)) return null
  const code = name.slice(WINDOWS_INSTALL_DIR_PREFIX.length).trim().toLowerCase()
  try {
    return validateDeploymentCode(code)
  } catch {
    return null
  }
}

/**
 * Windows 部署代号解析：env 显式覆盖 → 安装目录 deployment 标记 → 安装目录名。
 *
 * env 是显式覆盖，最高优先、不与目录名交叉校验；marker 与目录名都能解析且不一致时
 * 明确报错（同机多部署/被改名时不猜）。裸下载到安装目录之外的 exe 仍需显式指定。
 */
export function windowsDeployment(
  env: Readonly<Record<string, string | undefined>>,
  installRoot = dirname(process.execPath),
): string {
  const fromEnv = env.BEECODEAI_ENV?.trim().toLowerCase()
  if (fromEnv) return validateDeploymentCode(fromEnv)
  const markerPath = join(installRoot, 'deployment')
  const rawMarker = existsSync(markerPath)
    ? readFileSync(markerPath, 'utf8').trim().toLowerCase()
    : ''
  const fromMarker = rawMarker ? validateDeploymentCode(rawMarker) : ''
  const fromInstallRoot = deploymentFromInstallRoot(installRoot)
  if (fromMarker && fromInstallRoot && fromMarker !== fromInstallRoot) {
    throw operationFailed(
      `安装目录 ${installRoot} 的 deployment 标记(${fromMarker})与目录名(${WINDOWS_INSTALL_DIR_PREFIX}${fromInstallRoot})不一致，可能是手工改名或陈旧残留；请修正后重试或显式设置 BEECODEAI_ENV`,
    )
  }
  const resolved = fromMarker || fromInstallRoot
  if (resolved) return resolved
  throw operationFailed(
    `Windows daemon 命令需要部署代号：已尝试 BEECODEAI_ENV、${markerPath}、安装目录名 BeeCodeAI-<代号>；请设置 BEECODEAI_ENV 或用 --deployment 指定`,
  )
}

function windowsDaemonService(
  deployment: string,
  installRoot = dirname(process.execPath),
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  hostExecutable?: string,
) {
  return createWindowsDaemonService(installRoot, homedir(), deployment, fetchImpl, {
    hostExecutable,
  })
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

/**
 * Windows `daemon status` 人类可读输出。
 *
 * Windows 没有独立的 root host 单元：host = 当前用户 Scheduled Task 启动的 native desktop host
 * （`beecodeai-desktop.exe --daemon-host`），daemon 是它的子进程。状态映射：
 * - Host 在线 = Scheduled Task 正在运行（`taskState === 'Running'`），与 daemon 健康解耦；
 * - 已装版本 = 本机健康上报的 `buildId`（Windows 只替换 `beecodeai.exe`，host 固定不单独计版本）；
 * - 错误来源 = host 与 daemon 共用的 `logs/daemon.log`，用 `daemon logs` 查看，不在此臆造 host 错误。
 */
export function humanizeWindowsDaemonStatus(data: Record<string, unknown>): string[] {
  const lines = [
    `服务: ${data.service}`,
    `状态: ${data.active ? '运行中' : '未运行'}`,
    `Host: ${data.taskState === 'Running' ? '在线' : '离线'}（Windows native host）`,
  ]
  if (typeof data.taskState === 'string') lines.push(`Task: ${data.taskState}`)
  lines.push(`构建: ${typeof data.buildId === 'string' && data.buildId ? data.buildId : '未知'}`)
  if (data.registered !== undefined) lines.push(`注册: ${data.registered ? '已注册' : '未注册'}`)
  if (data.health !== undefined) lines.push(`健康: ${data.health ? '正常' : '不可用'}`)
  if (typeof data.elevated === 'boolean') {
    lines.push(
      data.elevated
        ? '权限: 管理员'
        : data.runAsAdmin === true
          ? '权限: 受限（需要管理员权限）'
          : '权限: 标准（Medium）',
    )
  }
  if (typeof data.runAsAdmin === 'boolean') {
    lines.push(`管理员模式: ${data.runAsAdmin ? '开' : '关'}`)
  }
  if (data.configured === false) lines.push('配置: 未配置')
  else if (typeof data.serverUrl === 'string') lines.push(`Server: ${data.serverUrl}`)
  if (data.port !== undefined) lines.push(`端口: ${data.port}`)
  if (typeof data.port_error === 'string') lines.push(`端口: ${data.port_error}`)
  if (typeof data.http_error === 'string') lines.push(`HTTP: ${data.http_error}`)
  if (data.httpStatus !== undefined) lines.push(`HTTP 状态: ${data.httpStatus}`)
  lines.push('错误来源: logs/daemon.log（Windows host 与 daemon 共用日志）')
  return lines
}

/**
 * Linux `daemon status` 人类可读输出。
 *
 * host 是该部署独立的 systemd oneshot + timer：Host 在线 = timer active；Host 已装版本 =
 * dataRoot 二进制的 `--version`；Host 最近错误 = 最近一次 host run 的 systemd Result/日志摘要；
 * 升级进行中 = 存在未提交的 `.bak`。
 */
export function humanizeLinuxDaemonStatus(data: Record<string, unknown>): string[] {
  const lines = [`服务: ${data.service}`, `状态: ${data.active ? '运行中' : '未运行'}`]
  const host = data.host as
    | {
        timerActive: boolean | null
        binaryBuildId?: string | null
        lastError: string | null
      }
    | undefined
  if (host) {
    lines.push(`Host: ${host.timerActive ? '在线' : '离线'}`)
    if (host.binaryBuildId) lines.push(`Host 已装版本: ${host.binaryBuildId}`)
    if (host.lastError) lines.push(`Host 最近错误: ${host.lastError}`)
  }
  const daemonBinary = data.daemonBinary as { upgradePending?: boolean } | undefined
  if (daemonBinary?.upgradePending) lines.push('Daemon: 升级进行中')
  if (data.port) {
    lines.push(`端口: ${data.port}`)
    lines.push(`构建: ${data.buildId ?? '开发构建'}`)
    lines.push(`SDK 版本: ${data.sdkVersion}`)
    lines.push(`活跃查询: ${data.activeQueries}`)
  }
  const resourceMonitor = data.resourceMonitor as Record<string, unknown> | undefined
  const psi = resourceMonitor?.psi as Record<string, unknown> | undefined
  if (psi) lines.push(`PSI 健康: memory=${psi.memory ?? 'unknown'} io=${psi.io ?? 'unknown'}`)
  if (data.port_error) lines.push(`端口: ${data.port_error}`)
  if (data.http_error) lines.push(`HTTP: ${data.http_error}`)
  if (data.httpStatus) lines.push(`HTTP 状态: ${data.httpStatus}`)
  return lines
}

/**
 * macOS `daemon logs` 要 tail 的文件：daemon stdout + host stdout + host stderr。
 *
 * host 失败原因由 host 进程写入 host 的 StandardErrorPath（`.err.log`），
 * 只 tail `.out.log` 会看不到失败原因，因此 `.err.log` 必须一并纳入；文件不存在则跳过。
 */
export function macosDaemonLogFiles(options: { logsDir: string; deployment: string }): string[] {
  const daemonLog = join(options.logsDir, `${macosLogName(options.deployment)}.out.log`)
  const hostLogBase = hostLogName(options.deployment)
  const files = [
    daemonLog,
    join(options.logsDir, `${hostLogBase}.out.log`),
    join(options.logsDir, `${hostLogBase}.err.log`),
  ].filter((file) => existsSync(file))
  if (files.length === 0) files.push(daemonLog)
  return files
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
  deployment: string,
  privileged: boolean,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  port?: number,
) {
  const label = macosServiceLabel(deployment)
  const plistPath = macosPlistPath(deployment)
  const ownerPath = macosInstallOwnerPath(deployment, target.home)
  const logsDir = macosLogsDir(deployment, target.home)
  const legacyPlist = join(target.home, 'Library', 'LaunchAgents', `${label}.plist`)
  const runPrivileged = (command: string, args: string[]) => {
    if (privileged) execFileSync(command, args, { stdio: 'inherit' })
    else execFileSync('sudo', [command, ...args], { stdio: 'inherit' })
  }
  // health/registered 探测端口：显式 --port 优先；否则动态读本部署运行期发布文件。
  // 未显式给端口时还要核对响应 instanceId 与发布文件一致，避免连到过期/别的部署。
  const probePublishedStatus = async (): Promise<Record<string, unknown> | null> =>
    (
      await probeDaemonStatus({
        explicitPort: port,
        deployment,
        home: target.home,
        fetchImpl,
      })
    )?.body ?? null
  return new MacOSDaemonService(
    target,
    {
      ensureSignature: async () =>
        ensureMacOSCodeSignature(target.executablePath, (args) =>
          execFileSync('codesign', args, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'inherit'],
          }),
        ),
      readPlist: async () => (existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : null),
      writePlist: async (content) => {
        // 0644：plist 不含 secret（只有 label/程序路径/环境变量），非 root 的 CLI 需要
        // 读它来解析本部署端口（B1）；运行凭据只在 daemon-config.json。
        writeRootFileAtomic(plistPath, content, 0o644)
      },
      restorePlist: async (content) => {
        if (content === null) rmSync(plistPath, { force: true })
        else writeRootFileAtomic(plistPath, content, 0o644)
      },
      runLaunchctl: async (args) => runPrivileged('launchctl', args),
      removePlist: async () => runPrivileged('rm', ['-f', plistPath]),
      definitionExists: async () => existsSync(plistPath),
      removeLegacyPlist: async () => runPrivileged('rm', ['-f', legacyPlist]),
      readActive: async () => {
        try {
          runLaunchctl(['print', `system/${label}`])
          return true
        } catch {
          return false
        }
      },
      readHealth: async () => (await probePublishedStatus()) !== null,
      readRegistered: async () => {
        const body = await probePublishedStatus()
        const register = (body?.computerControl as { register?: { state?: string } } | undefined)
          ?.register
        return register?.state === 'registered'
      },
      validateUninstall: async () => {
        if (readMacOSInstallOwnerAt(deployment, target.home) !== target.user) {
          throw operationFailed('macOS daemon install owner changed')
        }
        validateManagedExecutable(target.executablePath)
      },
      removeInstallation: async () => {
        // owner 校验只在 validateUninstall 做一次：uninstall 会先删除 plist，
        // 再读 owner 会因 plist UserName 兜底来源消失而误判 'owner changed'（旧 owner 标记缺失场景）。
        validateManagedExecutable(target.executablePath)
        runPrivileged('rm', ['-f', target.executablePath])
        runPrivileged('rm', ['-f', ownerPath])
      },
      tailLogs: async (lines, follow) => {
        // daemon logs 同时 tail host 日志（E2）：host 失败原因在 .err.log，必须一并纳入。
        const files = macosDaemonLogFiles({ logsDir, deployment })
        execFileSync('tail', ['-n', lines, ...(follow ? ['-f'] : []), ...files], {
          stdio: 'inherit',
        })
      },
    },
    deployment,
    port,
  )
}

function parseDeploymentPort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw invalidParams(`invalid --port "${raw}"`)
  }
  return parsed
}

/**
 * 显式 `--port` 优先：给出时绝不读发布文件，避免过期 `daemon.runtime.json`
 * （旧 instanceId）打败显式逃生门。只有未显式给端口时才读本部署发布文件。
 */
function publishedRuntimeStateFor(
  explicitPort: number | undefined,
  deployment: string,
  home?: string,
): ReturnType<typeof readDeploymentRuntimeState> {
  return explicitPort === undefined ? readDeploymentRuntimeState(deployment, home) : null
}

/** 把当前二进制原子放入部署目录，owner 为安装用户。 */
function placeDeploymentBinary(
  source: string,
  destination: string,
  uid: number,
  gid: number,
): void {
  const binDir = dirname(destination)
  mkdirSync(binDir, { recursive: true, mode: 0o755 })
  chownSync(dirname(binDir), uid, gid)
  chownSync(binDir, uid, gid)
  const temporary = join(binDir, `.beecodeai.${randomUUID()}.tmp`)
  try {
    copyFileSync(source, temporary)
    chmodSync(temporary, 0o755)
    chownSync(temporary, uid, gid)
    renameSync(temporary, destination)
    if (process.platform === 'darwin') removeMacOSQuarantine(destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** 复制 release 二进制为 root-owned host 副本（原子 rename）。 */
function copyRootExecutable(source: string, destination: string): void {
  const directory = dirname(destination)
  mkdirSync(directory, { recursive: true, mode: 0o755 })
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try {
    copyFileSync(source, temporary)
    chmodSync(temporary, 0o755)
    chownSync(temporary, 0, 0)
    renameSync(temporary, destination)
    if (process.platform === 'darwin') removeMacOSQuarantine(destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Linux host 安装/卸载的进程内依赖（安装期 root，卸载期 sudo）。 */
function linuxHostService(deployment: string): LinuxHostService {
  return new LinuxHostService(deployment, {
    copyExecutable: async (source, destination) => copyRootExecutable(source, destination),
    writeRootFile: async (path, content, mode) => writeRootFileAtomic(path, content, mode),
    runSystemctl: async (args) => {
      execFileSync('systemctl', args, { stdio: 'inherit' })
    },
    runSudo: async (args) => {
      execFileSync('sudo', args, { stdio: 'inherit' })
    },
    removeFiles: async (paths) => {
      execFileSync('sudo', ['rm', '-f', ...paths], { stdio: 'inherit' })
    },
    removeDirectory: async (directory) => {
      execFileSync('sudo', ['rm', '-rf', directory], { stdio: 'inherit' })
    },
    exists: async (path) => existsSync(path),
  })
}

/** macOS host 安装/卸载的进程内依赖（安装期 root，卸载期按 uid 走 sudo）。 */
function macOSHostService(deployment: string, privileged: boolean): MacOSHostService {
  const runPrivileged = (command: string, args: string[]) => {
    if (privileged) execFileSync(command, args, { stdio: 'inherit' })
    else execFileSync('sudo', [command, ...args], { stdio: 'inherit' })
  }
  return new MacOSHostService(deployment, {
    copyExecutable: async (source, destination) => copyRootExecutable(source, destination),
    ensureSignature: async (executable) =>
      ensureMacOSCodeSignature(executable, (args) =>
        execFileSync('codesign', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }),
      ),
    writeRootFile: async (path, content, mode) => writeRootFileAtomic(path, content, mode),
    readRootFile: async (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    runLaunchctl: async (args) => runPrivileged('launchctl', args),
    isLoaded: async (label) => {
      try {
        execFileSync('launchctl', ['print', `system/${label}`], { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    },
    removeFiles: async (paths) => runPrivileged('rm', ['-f', ...paths]),
    removeDirectory: async (directory) => runPrivileged('rm', ['-rf', directory]),
    exists: async (path) => existsSync(path),
  })
}

/**
 * 安装 host 前读取已落盘的 Daemon 配置。
 *
 * 全新无配置安装（尚未 enrollment）没有连接事实，跳过 host 安装；
 * 配置存在但无效则明确失败，不静默跳过 host。
 */
async function readInstallConfigIfPresent(configPath: string): Promise<{
  computerId: number
  serverUrl: string
  computerToken: string
} | null> {
  const current = await readOptionalComputerConfig(configPath)
  if (!current.exists) return null
  if (!current.valid) {
    throw operationFailed(`无法安装 host：现有 Daemon 配置无效（${current.issues.join('; ')}）`)
  }
  return current.config
}

/** 把 host 安装结果并入 daemon install 输出；无配置或非 Linux/macOS 平台没有 host 安装步骤。 */
async function attachHostInstallResult(
  result: unknown,
  installHost: (() => Promise<unknown | undefined>) | undefined,
): Promise<unknown> {
  if (!installHost) return result
  const host = await installHost()
  if (host === undefined) return result
  return { ...(result as Record<string, unknown>), host }
}

/**
 * 读取 host 二进制的真实 buildId：只认 `--build-id`（Rust host 与 `--version` 同源
 * 输出 BUILD_ID）。旧 daemon 副本不认识该选项会失败返回 null，从而被拒绝复用（§7.1）。
 */
export function probeHostBuildId(executable: string): string | null {
  try {
    if (!existsSync(executable)) return null
    const value = execFileSync(executable, ['--build-id'], { encoding: 'utf8' }).trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}

export interface HostExecutableResolution {
  executable: string
  source: 'host-executable' | 'env' | 'adjacent' | 'installed'
}

/**
 * Linux host 二进制来源解析（§7.1）：① --host-executable ② BEECODEAI_HOST_BINARY
 * ③ 与 daemon 同目录的 beecodeai-desktop ④ 已装 libexec（仅当 `--build-id` 可用且
 * 值 == 当前 daemon buildId）。都取不到明确失败，绝不静默复用旧 daemon 副本。
 */
export function resolveHostExecutable(input: {
  explicit?: string
  envValue?: string
  selfExecutable: string
  deployment: string
  buildId: string | null
  exists?: (path: string) => boolean
  readBuildId?: (executable: string) => string | null
}): HostExecutableResolution {
  const explicit = input.explicit?.trim()
  if (explicit) return { executable: resolve(explicit), source: 'host-executable' }
  const fromEnv = input.envValue?.trim()
  if (fromEnv) return { executable: resolve(fromEnv), source: 'env' }
  const exists = input.exists ?? existsSync
  const readBuildId = input.readBuildId ?? probeHostBuildId
  const adjacent = join(dirname(input.selfExecutable), 'beecodeai-desktop')
  if (exists(adjacent)) return { executable: adjacent, source: 'adjacent' }
  const installed = hostBinaryPath(input.deployment)
  if (exists(installed) && input.buildId !== null && readBuildId(installed) === input.buildId) {
    return { executable: installed, source: 'installed' }
  }
  throw operationFailed(
    `无法解析 host 二进制：已尝试 --host-executable、BEECODEAI_HOST_BINARY、${adjacent} 与已装 ${installed}（要求 --build-id == 当前 daemon buildId ${input.buildId ?? '未知'}）；请显式传入 --host-executable`,
  )
}

export interface HostTimerActivationOptions {
  exists?: (path: string) => boolean
  runSystemctl?: (args: string[]) => void
  warn?: (message: string) => void
}

/**
 * 确保 host timer 处于 enabled+active（幂等）。host unit/timer 缺失（全新无配置安装
 * 跳过了 host）时只告警不失败，避免把 daemon start/restart 拖挂（§7.3 B5）。
 */
export function ensureHostTimerActive(
  deployment: string,
  options: HostTimerActivationOptions = {},
): boolean {
  const exists = options.exists ?? existsSync
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`))
  const timer = `${hostUnitBase(deployment)}.timer`
  if (!exists(hostServiceFile(deployment)) || !exists(hostTimerFile(deployment))) {
    warn(`warning: host 未安装，跳过（${timer}）`)
    return false
  }
  // daemon start/restart 的 service 操作走 runSudo；host timer 的 enable 同样需要 root，
  // 用 sudo 保持与 LinuxDaemonService 一致（注入的 runSystemctl 仍是 systemctl 参数）。
  const runSystemctl =
    options.runSystemctl ??
    ((args: string[]) => execFileSync('sudo', ['systemctl', ...args], { stdio: 'inherit' }))
  runSystemctl(['enable', '--now', timer])
  return true
}

/**
 * 确保 macOS host LaunchDaemon 已加载（幂等）：已加载 no-op；plist 不存在只告警不失败。
 * 由安装用户执行 start/restart 时，MacOSHostService 注入的 runLaunchctl 会走 sudo。
 */
export async function ensureHostLaunchDaemonActive(
  deployment: string,
  privileged: boolean,
  warn: (message: string) => void,
): Promise<boolean> {
  // host 激活是尽力而为：daemon 已启动健康，host 是独立定时进程，失败只告警不拖挂命令。
  let ensured: boolean
  try {
    ensured = await macOSHostService(deployment, privileged).ensureActive()
  } catch (error) {
    warn(
      `warning: host LaunchDaemon 启动失败，daemon 已启动（${error instanceof Error ? error.message : String(error)}）；可重跑 beecodeai daemon start 或 beecodeai daemon install`,
    )
    return false
  }
  if (!ensured) warn(`warning: host 未安装，跳过（${hostLaunchDaemonLabel(deployment)}）`)
  return ensured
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
    .option('-p, --port <port>', '显式监听端口（缺省由 OS 随机分配）')
    .action(async (opts: { port?: string }) => {
      await runtime.runDaemon(opts.port)
    })

  // daemon root-tick --data-root <path>
  daemon
    .command('root-tick')
    .description('以 root 回收待清理任务目录（由 host 每次 run 调用）')
    .requiredOption('--data-root <path>', '本部署数据根（.beecodeai-<代号>）')
    .action(async (opts: { dataRoot: string }) => {
      const report = await runRootTick(opts.dataRoot)
      output(report, (value) => {
        const data = value as Awaited<ReturnType<typeof runRootTick>>
        write(`root-tick: scanned=${data.scanned} cleaned=${data.cleaned} failed=${data.failed}`)
      })
    })

  // daemon inspect --data-root <path> --json
  daemon
    .command('inspect')
    .description('输出本部署服务定义（供 host 升级比对/reload）')
    .requiredOption('--data-root <path>', '本部署数据根（.beecodeai-<代号>）')
    .option('--install-root <path>', '安装根目录（缺省为当前可执行文件所在目录）')
    .option('--host-executable <path>', 'host 二进制来源（Windows 任务定义比较用）')
    .action(async (opts: { dataRoot: string; installRoot?: string; hostExecutable?: string }) => {
      const paths = resolveHostPaths(opts.dataRoot)
      let account: InspectAccount | undefined
      if (runtime.platform === 'linux') {
        const metadata = lstatSync(paths.dataRoot)
        if (!metadata.isDirectory()) {
          throw operationFailed(`daemon data root is not a directory: ${paths.dataRoot}`)
        }
        account = resolveLinuxAccountByUid(metadata.uid)
      } else if (runtime.platform === 'darwin') {
        const owner = readMacOSInstallOwnerAt(paths.deployment, dirname(paths.dataRoot))
        if (!owner) throw operationFailed('macOS daemon is not installed')
        const record = readMacOSAccount(owner)
        account = {
          user: record.user,
          group: record.group,
          home: record.home,
          shell: record.shell,
        }
      }
      let runLevel: 'Limited' | 'Highest' | undefined
      if (runtime.platform === 'win32') {
        const settings = await readWindowsHostSettings(windowsHostSettingsPath(paths.dataRoot))
        const task = await readWindowsTaskDefinition(windowsTaskName(paths.deployment))
        runLevel = resolveWindowsRunAsAdmin(settings, task) ? 'Highest' : 'Limited'
      }
      const service = buildServiceInspection({
        platform: runtime.platform,
        deployment: paths.deployment,
        dataRoot: paths.dataRoot,
        installRoot: opts.installRoot ?? dirname(process.execPath),
        hostExecutable: opts.hostExecutable,
        account,
        runLevel,
      })
      const result = { buildId: buildId ?? '', service }
      output(result, (value) => {
        const data = value as {
          buildId: string
          service: ReturnType<typeof buildServiceInspection>
        }
        write(`构建: ${data.buildId || '开发构建'}`)
        write(`服务: ${data.service.kind} ${data.service.name}`)
        write(`路径: ${data.service.path}`)
        write(data.service.content)
      })
    })

  daemon
    .command('install')
    .description('安装 daemon；安装与运行分离，--no-start 只安装不启动')
    .option('--config <config>', 'Daemon 安装配置')
    .option(
      '--deployment <code>',
      '本机部署代号（安装时必填；Windows Desktop 由 BEECODEAI_ENV 提供）',
    )
    .option('--port <port>', '显式监听端口（缺省由 OS 随机分配）')
    .option(
      '--host-executable <path>',
      'host 二进制来源（Linux/macOS 生效；缺省按 BEECODEAI_HOST_BINARY/相邻 beecodeai-desktop/已装 libexec 解析）',
    )
    .option('--no-start', '只安装（落文件/写配置/注册任务），不启动服务')
    .action(
      async (options: {
        config?: string
        deployment?: string
        port?: string
        start?: boolean
        hostExecutable?: string
      }) => {
        const self = resolveSelfInvocation()
        const requestedDeployment =
          options.deployment?.trim().toLowerCase() ??
          (runtime.platform === 'win32' ? windowsDeployment(runtime.env) : undefined)
        if (!requestedDeployment) {
          throw invalidParams(
            '缺少 --deployment <代号>；例：beecodeai daemon install --deployment <代号>',
          )
        }
        const deployment = validateDeploymentCode(requestedDeployment)
        const port = parseDeploymentPort(options.port)
        const noStart = options.start === false
        // 非 root 时 CLI 自行提权重入：bootstrap 只负责下载并执行发布二进制。
        // sudo/su 会设置 SUDO_USER，安装用户仍由 resolveLinuxInstallTarget/resolveMacOSInstallTarget 解析。
        if (runtime.platform === 'linux' || runtime.platform === 'darwin') {
          assertServiceInstallInvocation(runtime.platform, self.argsPrefix)
          // B4：sudo/su 默认重置环境，提权前把 BEECODEAI_HOST_BINARY 固化成显式参数，
          // 避免重入后来源被静默换成 adjacent/libexec（Linux/macOS host 来源都用它）。
          const escalationExtraArgv = resolveHostExecutableEscalationArgv({
            hostExecutableOption: options.hostExecutable,
            hostExecutableEnv: runtime.env.BEECODEAI_HOST_BINARY,
          })
          const escalation = resolveInstallEscalation({
            platform: runtime.platform,
            uid: runtime.uid,
            executable: self.executable,
            argsPrefix: self.argsPrefix,
            argv: runtime.argv,
            extraArgv: escalationExtraArgv,
          })
          if (escalation) {
            const sudoResult = spawnSync(escalation.sudo.command, escalation.sudo.args, {
              stdio: 'inherit',
            })
            if (sudoResult.error) {
              if ((sudoResult.error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw sudoResult.error
              const suResult = spawnSync(escalation.su.command, escalation.su.args, {
                stdio: 'inherit',
              })
              if (suResult.error) throw suResult.error
              process.exit(suResult.status ?? 1)
            }
            process.exit(sudoResult.status ?? 1)
          }
        }
        let service: {
          install(options?: {
            start?: boolean
            waitForHealth?: boolean
            enable?: boolean
          }): Promise<unknown>
        }
        let configPath: string
        let writeConfig: (config: {
          computerId: number
          serverUrl: string
          computerToken: string
        }) => Promise<void>
        let rollbackConfig: (() => Promise<void>) | undefined
        let installBinary: () => void
        let installHost: ((options: { start: boolean }) => Promise<unknown | undefined>) | undefined
        if (runtime.platform === 'linux') {
          const target = resolveLinuxInstallTarget(
            runtime.env,
            (user) => execFileSync('getent', ['passwd', user], { encoding: 'utf8' }),
            (gid) => execFileSync('getent', ['group', String(gid)], { encoding: 'utf8' }),
          )
          const deploymentDir = getDeploymentDir(deployment, target.home)
          const binaryPath = getDeploymentExecutable(deployment, target.home)
          service = linuxDaemonService(binaryPath, target, deployment, port)
          configPath = installConfigPath(target.home, runtime.env, deployment)
          writeConfig = (config) =>
            writeCanonicalComputerConfig(configPath, config, {
              uid: target.uid,
              gid: target.gid,
              dataRoot: deploymentDir,
            })
          installBinary = () =>
            placeDeploymentBinary(self.executable, binaryPath, target.uid, target.gid)
          installHost = async ({ start }) => {
            const config = await readInstallConfigIfPresent(configPath)
            if (!config) return undefined
            const hostExecutable = resolveHostExecutable({
              explicit: options.hostExecutable,
              envValue: runtime.env.BEECODEAI_HOST_BINARY,
              selfExecutable: self.executable,
              deployment,
              buildId: buildId ?? null,
            })
            return linuxHostService(deployment).install(
              {
                dataRoot: deploymentDir,
                sourceExecutable: hostExecutable.executable,
                config: { ...config, deployment, dataRoot: deploymentDir },
              },
              { start },
            )
          }
        } else if (runtime.platform === 'darwin') {
          const target = resolveMacOSInstallTarget(
            runtime.env,
            readMacOSAccount,
            readMacOSInstallOwner(deployment),
            deployment,
          )
          // 在任何落盘副作用之前做同部署 scope 的 legacy 检测，避免半迁移状态。
          assertNoLegacyMacOSInstallation({
            deployment,
            home: target.home,
            isUserServiceLoaded: () => {
              try {
                execFileSync(
                  'launchctl',
                  ['print', `gui/${target.uid}/${macosServiceLabel(deployment)}`],
                  { stdio: 'ignore' },
                )
                return true
              } catch {
                return false
              }
            },
          })
          const deploymentDir = getDeploymentDir(deployment, target.home)
          const binaryPath = getDeploymentExecutable(deployment, target.home)
          mkdirSync(deploymentDir, { recursive: true, mode: 0o700 })
          chownSync(deploymentDir, target.uid, target.gid)
          writeRootFileAtomic(
            macosInstallOwnerPath(deployment, target.home),
            `${target.user}\n`,
            0o644,
          )
          const logsDir = macosLogsDir(deployment, target.home)
          mkdirSync(logsDir, { recursive: true, mode: 0o755 })
          chownSync(logsDir, target.uid, target.gid)
          configPath = join(deploymentDir, 'daemon-config.json')
          const configSnapshot = snapshotRegularFile(configPath)
          let configurationRestored = false
          writeConfig = (config) =>
            writeCanonicalComputerConfig(configPath, config, {
              uid: target.uid,
              gid: target.gid,
              dataRoot: deploymentDir,
            })
          rollbackConfig = async () => {
            if (configurationRestored) return
            restoreRegularFile(configPath, configSnapshot)
            configurationRestored = true
          }
          service = macOSInstallService(target, deployment, true, fetchImpl, port)
          installBinary = () =>
            placeDeploymentBinary(self.executable, binaryPath, target.uid, target.gid)
          installHost = async ({ start }) => {
            const config = await readInstallConfigIfPresent(configPath)
            if (!config) return undefined
            const hostExecutable = resolveHostExecutable({
              explicit: options.hostExecutable,
              envValue: runtime.env.BEECODEAI_HOST_BINARY,
              selfExecutable: self.executable,
              deployment,
              buildId: buildId ?? null,
            })
            return macOSHostService(deployment, true).install(
              {
                dataRoot: deploymentDir,
                home: target.home,
                sourceExecutable: hostExecutable.executable,
                config: { ...config, deployment, dataRoot: deploymentDir },
              },
              { start },
            )
          }
        } else {
          const home = homedir()
          service = windowsDaemonService(
            deployment,
            undefined,
            runtime.fetch,
            options.hostExecutable,
          )
          configPath = installConfigPath(home, runtime.env, deployment)
          const configSnapshot = snapshotRegularFile(configPath)
          let configurationRestored = false
          writeConfig = (config) => writeCanonicalComputerConfig(configPath, config)
          rollbackConfig = async () => {
            if (configurationRestored) return
            restoreRegularFile(configPath, configSnapshot)
            configurationRestored = true
          }
          installBinary = () => undefined
        }
        let result: unknown
        if (options.config !== undefined && noStart) {
          // 安装与运行分离：先注册任务（停止态），再 enrollment + 写配置；整个安装阶段不启动服务。
          // 有配置时：Linux 保持任务启用（Enabled 未启动）；macOS Option A 为 launchctl disable（安装即停用），
          // 下一次登录 / 桌面端 daemon start 会 enable 并拉起。无配置（另一分支）保持禁用。
          installBinary()
          result = await service.install({ start: false, enable: true })
          const config = parseDaemonInstallConfig(options.config)
          await installDaemon(config, {
            fetch: fetchImpl,
            writeConfig,
            rollbackConfig,
            installService: async () => {
              // 配置落盘后才装 host（此前在 writeConfig 前被跳过）；host 跟随 --no-start 保持停止。
              if (runtime.platform !== 'linux' && runtime.platform !== 'darwin') return
              result = await attachHostInstallResult(
                result,
                installHost ? () => installHost({ start: false }) : undefined,
              )
            },
          })
        } else if (options.config !== undefined) {
          const config = parseDaemonInstallConfig(options.config)
          await installDaemon(config, {
            fetch: fetchImpl,
            writeConfig,
            rollbackConfig,
            installService: async () => {
              installBinary()
              result = await service.install()
              result = await attachHostInstallResult(
                result,
                installHost ? () => installHost({ start: true }) : undefined,
              )
            },
          })
        } else {
          const existing = await readOptionalComputerConfig(configPath)
          if (existing.exists && !existing.valid) {
            throw operationFailed(`现有 Daemon 配置无效：${existing.issues.join('; ')}`)
          }
          installBinary()
          // 无 --config 的安装只负责落盘与注册；--no-start（安装器默认）不启动、不等健康。
          // 已有有效配置时保持任务启用（Enabled 未启动），下一次登录/桌面端 daemon start 会拉起。
          result = await service.install({
            start: noStart ? false : existing.exists,
            waitForHealth: false,
            enable: existing.exists,
          })
          result = await attachHostInstallResult(
            result,
            installHost
              ? () => installHost({ start: noStart ? false : existing.exists })
              : undefined,
          )
        }
        output(result ?? { ok: true })
      },
    )

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载 daemon 系统服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        output(
          await windowsDaemonService(
            windowsDeployment(runtime.env),
            undefined,
            runtime.fetch,
          ).uninstall(),
        )
        return
      }
      const deployment = getDeployment()
      if (runtime.platform === 'darwin') {
        // 先卸 host，再卸 daemon：host 是独立于 daemon 的定时进程。
        await macOSHostService(deployment, runtime.uid === 0).uninstall()
        // 幂等：服务/owner 标记已不存在时跳过 daemon 卸载；两种模式都输出卸载后的服务状态。
        output(
          readMacOSInstallOwner(deployment)
            ? await macOSInstallService(
                installedMacOSTarget(deployment),
                deployment,
                runtime.uid === 0,
                fetchImpl,
              ).uninstall()
            : { service: macosServiceLabel(deployment), active: false },
        )
        return
      }
      // 先停掉 host，再卸载 daemon：host 是独立于 daemon 的定时进程。
      await linuxHostService(deployment).uninstall()
      output(
        await linuxDaemonService(
          resolveSelfInvocation().executable,
          undefined,
          deployment,
        ).uninstall(),
      )
    })

  // daemon start
  daemon
    .command('start')
    .description('启动 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        output(
          await windowsDaemonService(
            windowsDeployment(runtime.env),
            undefined,
            runtime.fetch,
          ).start(),
        )
        return
      }
      const deployment = getDeployment()
      if (runtime.platform === 'darwin') {
        const result = await macOSInstallService(
          installedMacOSTarget(deployment),
          deployment,
          runtime.uid === 0,
          fetchImpl,
        ).start()
        await ensureHostLaunchDaemonActive(deployment, runtime.uid === 0, (message) =>
          runtime.stderr.write(`${message}\n`),
        )
        output(result)
        return
      }
      const result = await linuxDaemonService(
        resolveSelfInvocation().executable,
        undefined,
        deployment,
      ).start()
      ensureHostTimerActive(deployment, { warn: (message) => runtime.stderr.write(`${message}\n`) })
      output(result)
    })

  // daemon stop
  daemon
    .command('stop')
    .description('停止 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        output(
          await windowsDaemonService(
            windowsDeployment(runtime.env),
            undefined,
            runtime.fetch,
          ).stop(),
        )
        return
      }
      const deployment = getDeployment()
      if (runtime.platform === 'darwin') {
        const result = await macOSInstallService(
          installedMacOSTarget(deployment),
          deployment,
          runtime.uid === 0,
          fetchImpl,
        ).stop()
        output(result)
        return
      }
      output(
        await linuxDaemonService(resolveSelfInvocation().executable, undefined, deployment).stop(),
      )
    })

  // daemon restart
  daemon
    .command('restart')
    .description('重启 daemon 服务')
    .action(async () => {
      if (runtime.platform === 'win32') {
        output(
          await windowsDaemonService(
            windowsDeployment(runtime.env),
            undefined,
            runtime.fetch,
          ).restart(),
        )
        return
      }
      const deployment = getDeployment()
      if (runtime.platform === 'darwin') {
        const result = await macOSInstallService(
          installedMacOSTarget(deployment),
          deployment,
          runtime.uid === 0,
          fetchImpl,
        ).restart()
        await ensureHostLaunchDaemonActive(deployment, runtime.uid === 0, (message) =>
          runtime.stderr.write(`${message}\n`),
        )
        output(result)
        return
      }
      const result = await linuxDaemonService(
        resolveSelfInvocation().executable,
        undefined,
        deployment,
      ).restart()
      ensureHostTimerActive(deployment, { warn: (message) => runtime.stderr.write(`${message}\n`) })
      output(result)
    })

  // daemon status
  daemon
    .command('status')
    .description('查看 daemon 状态')
    .option('--port <port>', '显式端口；缺省读本部署 daemon.runtime.json')
    .action(async (opts: { port?: string }) => {
      const deployment =
        runtime.platform === 'win32' ? windowsDeployment(runtime.env) : getDeployment()
      const explicitPort = parseDeploymentPort(opts.port)
      if (runtime.platform === 'win32') {
        const statusData = await windowsDaemonService(deployment, undefined, runtime.fetch).status({
          explicitPort,
        })
        const config = await readComputerConfig(
          installConfigPath(homedir(), runtime.env, deployment),
        )
        const enrichedStatus: Record<string, unknown> = enrichWindowsDaemonStatus(
          statusData,
          config,
        )
        const settings = await readWindowsHostSettings(
          windowsHostSettingsPath(getDeploymentDir(deployment, homedir())),
        )
        const task = await readWindowsTaskDefinition(windowsTaskName(deployment))
        enrichedStatus.runAsAdmin = resolveWindowsRunAsAdmin(settings, task)
        const localStatus = statusData.localStatus
        if (localStatus.body) Object.assign(enrichedStatus, localStatus.body)
        // body 合并可能覆盖派生字段，显式补回，保证 CLI --json 的现有消费者不变。
        enrichedStatus.health = statusData.health
        enrichedStatus.registered = statusData.registered
        if (localStatus.port !== null) enrichedStatus.port = localStatus.port
        if (localStatus.portError) enrichedStatus.port_error = localStatus.portError
        if (localStatus.httpError) enrichedStatus.http_error = localStatus.httpError
        if (localStatus.httpStatus !== null) enrichedStatus.httpStatus = localStatus.httpStatus
        output(enrichedStatus, (data) => {
          for (const line of humanizeWindowsDaemonStatus(data as Record<string, unknown>)) {
            write(line)
          }
        })
        return
      }
      if (runtime.platform === 'darwin') {
        const target = installedMacOSTarget(deployment)
        const serviceStatus = await macOSInstallService(
          target,
          deployment,
          runtime.uid === 0,
          fetchImpl,
        ).status()
        const hostStatus = readMacOSHostStatus(
          deployment,
          getDeploymentDir(deployment, target.home),
        )
        const statusData: Record<string, unknown> = {
          ...serviceStatus,
          host: hostStatus,
          // daemon 二进制（dataRoot/bin/beecodeai）版本与待升级态；host.* 同名字段保留为 deprecated。
          daemonBinary: {
            installedBuildId: hostStatus.installedBuildId,
            upgradePending: hostStatus.upgradePending,
          },
        }
        const published = publishedRuntimeStateFor(explicitPort, deployment, target.home)
        const port = explicitPort ?? published?.port
        if (port !== undefined) statusData.port = port
        if (serviceStatus.active && port !== undefined) {
          try {
            const response = await fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
              signal: AbortSignal.timeout(3000),
            })
            if (response.ok) {
              const body = (await response.json()) as Record<string, unknown>
              if (published && body.instanceId !== published.instanceId) {
                statusData.port_error = '运行端口已过期（instanceId 不匹配）'
              } else {
                Object.assign(statusData, body)
              }
            } else {
              statusData.httpStatus = response.status
            }
          } catch {
            statusData.http_error = `无法连接 daemon (端口 ${port})`
          }
        } else if (serviceStatus.active) {
          statusData.port_error = '运行端口未发布（daemon.runtime.json 不存在）'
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
          const host = d.host as
            | {
                timerActive: boolean | null
                binaryBuildId?: string | null
                lastError: string | null
              }
            | undefined
          if (host) {
            write(`Host: ${host.timerActive ? '在线' : '离线'}`)
            if (host.binaryBuildId) write(`Host 已装版本: ${host.binaryBuildId}`)
            if (host.lastError) write(`Host 最近错误: ${host.lastError}`)
          }
          const daemonBinary = d.daemonBinary as { upgradePending?: boolean } | undefined
          if (daemonBinary?.upgradePending) write('Daemon: 升级进行中')
          if (d.port !== undefined) write(`端口: ${d.port}`)
          if (d.buildId) write(`构建: ${d.buildId}`)
          if (d.port_error) write(`端口: ${d.port_error}`)
          if (d.http_error) write(`HTTP: ${d.http_error}`)
          if (d.httpStatus) write(`HTTP 状态: ${d.httpStatus}`)
        })
        return
      }
      const serviceName = linuxServiceName(deployment)
      let isActive = false
      try {
        const result = execSync(`systemctl is-active ${serviceName}`, {
          encoding: 'utf-8',
        }).trim()
        isActive = result === 'active'
      } catch {
        isActive = false
      }

      const hostStatus = readHostStatus(deployment, getDeploymentDir(deployment))
      const statusData: Record<string, unknown> = {
        service: serviceName,
        active: isActive,
        host: hostStatus,
        // daemon 二进制（dataRoot/bin/beecodeai）的版本与待升级态；host.* 同名字段
        // 保留为 deprecated，语义不变。
        daemonBinary: {
          installedBuildId: hostStatus.installedBuildId,
          upgradePending: hostStatus.upgradePending,
        },
      }

      if (isActive) {
        const published = publishedRuntimeStateFor(explicitPort, deployment)
        const port = explicitPort ?? published?.port
        if (port === undefined) {
          statusData.port_error = '运行端口未发布（daemon.runtime.json 不存在）'
        } else {
          statusData.port = port
          const url = `http://127.0.0.1:${port}/api/daemon/status`
          try {
            const response = await fetchImpl(url, {
              signal: AbortSignal.timeout(3000),
            })
            if (response.ok) {
              const data = (await response.json()) as Record<string, unknown>
              if (published && data.instanceId !== published.instanceId) {
                statusData.port_error = '运行端口已过期（instanceId 不匹配）'
              } else {
                statusData.buildId = data.buildId
                statusData.sdkVersion = data.sdkVersion
                statusData.activeQueries = data.activeQueries
                if (data.resourceMonitor) {
                  statusData.resourceMonitor = data.resourceMonitor
                }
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
        for (const line of humanizeLinuxDaemonStatus(data as Record<string, unknown>)) {
          write(line)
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
        const result = await windowsDaemonService(
          windowsDeployment(runtime.env),
          undefined,
          runtime.fetch,
        ).logs(opts.lines, opts.follow ?? false)
        if (result) write(result)
        return
      }
      const deployment = getDeployment()
      if (runtime.platform === 'darwin') {
        await macOSInstallService(
          installedMacOSTarget(deployment),
          deployment,
          runtime.uid === 0,
          fetchImpl,
        ).logs(opts.lines, opts.follow ?? false)
        return
      }
      await linuxDaemonService(resolveSelfInvocation().executable, undefined, deployment).logs(
        opts.lines,
        opts.follow ?? false,
      )
    })

  registerDaemonResourceCommand(daemon, services)
  registerDaemonVerifyRuntimeCommand(daemon, services)
}
