/**
 * macOS 平台接线 — 把 MacOSDaemonService / MacOSDesktopService 接到真实 launchctl 与 plist 上。
 *
 * 职责：install-owner 元数据读写、已装 target 解析、plist 落盘、launchctl/plutil/tail、LaunchDaemon 激活。
 * 来源：原 commands/daemon.ts 行 117–121、159–195、412–429、443–520、611–628、743–764（纯搬移，未改行为）。
 * 配合：daemon-install-artifacts.ts（原子写/复制二进制）、daemon-service-macos.ts、desktop.ts。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { macosServiceLabel } from '../env-config'
import { copyRootExecutable, writeRootFileAtomic } from './daemon-install-artifacts'
import {
  launchdJobLoaded,
  MacOSDaemonService,
  type MacOSInstallTarget,
  macosExecutablePath,
  macosInstallOwnerPath,
  macosLogName,
  macosLogsDir,
  macosPlistPath,
  readMacOSAccount,
} from './daemon-service-macos'
import { desktopLaunchDaemonLabel, desktopLogName, MacOSDesktopService } from './desktop'
import { ensureMacOSCodeSignature, runCodesign } from './launch-daemon'
import { operationFailed } from './runtime-services'
import { probeDaemonStatus } from './shared'

function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
  )
}

export function readMacOSInstallOwnerAt(deployment: string, home: string): string | undefined {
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
export function readMacOSInstallOwner(deployment: string): string | undefined {
  return readMacOSInstallOwnerAt(deployment, homedir())
}
export function installedMacOSTarget(deployment: string): MacOSInstallTarget {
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

/**
 * macOS `daemon logs` 要 tail 的文件：daemon stdout + 桌面端 stdout + 桌面端 stderr。
 *
 * 桌面端失败原因由桌面端进程写入自己的 StandardErrorPath（`.err.log`），
 * 只 tail `.out.log` 会看不到失败原因，因此 `.err.log` 必须一并纳入；文件不存在则跳过。
 */
export function macosDaemonLogFiles(options: { logsDir: string; deployment: string }): string[] {
  const daemonLog = join(options.logsDir, `${macosLogName(options.deployment)}.out.log`)
  const desktopLogBase = desktopLogName(options.deployment)
  const files = [
    daemonLog,
    join(options.logsDir, `${desktopLogBase}.out.log`),
    join(options.logsDir, `${desktopLogBase}.err.log`),
  ].filter((file) => existsSync(file))
  if (files.length === 0) files.push(daemonLog)
  return files
}

export function macOSInstallService(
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
      ensureSignature: async () => ensureMacOSCodeSignature(target.executablePath, runCodesign),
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
      readActive: async () => launchdJobLoaded(label),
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
        // daemon logs 同时 tail 桌面端日志：桌面端失败原因在 .err.log，必须一并纳入。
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
/** macOS 桌面端安装/卸载的进程内依赖（安装期 root，卸载期按 uid 走 sudo）。 */
export function macOSDesktopService(deployment: string, privileged: boolean): MacOSDesktopService {
  const runPrivileged = (command: string, args: string[]) => {
    if (privileged) execFileSync(command, args, { stdio: 'inherit' })
    else execFileSync('sudo', [command, ...args], { stdio: 'inherit' })
  }
  return new MacOSDesktopService(deployment, {
    copyExecutable: async (source, destination) => copyRootExecutable(source, destination),
    ensureSignature: async (executable) => ensureMacOSCodeSignature(executable, runCodesign),
    writeRootFile: async (path, content, mode) => writeRootFileAtomic(path, content, mode),
    readRootFile: async (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    runLaunchctl: async (args) => runPrivileged('launchctl', args),
    isLoaded: async (label) => launchdJobLoaded(label),
    removeFiles: async (paths) => runPrivileged('rm', ['-f', ...paths]),
    removeDirectory: async (directory) => runPrivileged('rm', ['-rf', directory]),
    exists: async (path) => existsSync(path),
  })
}
/**
 * 确保 macOS host LaunchDaemon 已加载（幂等）：已加载 no-op；plist 不存在只告警不失败。
 * 由安装用户执行 start/restart 时，MacOSDesktopService 注入的 runLaunchctl 会走 sudo。
 */
export async function ensureHostLaunchDaemonActive(
  deployment: string,
  privileged: boolean,
  warn: (message: string) => void,
): Promise<boolean> {
  // host 激活是尽力而为：接入器已启动健康，host 是独立定时进程，失败只告警不拖挂命令。
  let ensured: boolean
  try {
    ensured = await macOSDesktopService(deployment, privileged).ensureActive()
  } catch (error) {
    warn(
      `warning: 桌面端 LaunchDaemon 启动失败，接入器已启动（${error instanceof Error ? error.message : String(error)}）；可重跑 beecodeai daemon start 或 beecodeai daemon install`,
    )
    return false
  }
  if (!ensured) warn(`warning: 桌面端未安装，跳过（${desktopLaunchDaemonLabel(deployment)}）`)
  return ensured
}
