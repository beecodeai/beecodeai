/**
 * Linux 平台接线 — 把 LinuxDaemonService / LinuxDesktopService 接到真实 systemd 与文件系统上。
 *
 * 职责：systemd unit 路径、systemctl/journalctl/sudo 执行、桌面端 unit+timer 激活。
 * 来源：原 commands/daemon.ts 行 106–108、206–261、582–609、714–741（纯搬移，未改行为）。
 * 配合：daemon-install-artifacts.ts（原子写/放置二进制）、daemon-service-linux.ts、desktop.ts。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { linuxServiceName } from '../env-config'
import { copyRootExecutable, writeRootFileAtomic } from './daemon-install-artifacts'
import { LinuxDaemonService, type resolveLinuxInstallTarget } from './daemon-service-linux'
import {
  desktopServiceFile,
  desktopTimerFile,
  desktopUnitBase,
  LinuxDesktopService,
} from './desktop'

function linuxServiceFile(deployment: string): string {
  return `/etc/systemd/system/${linuxServiceName(deployment)}.service`
}

export function linuxDaemonService(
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
      if (args.length === 0) return
      execPrivileged(args[0], args.slice(1))
    },
    removeUnit: async () => {
      execPrivileged('rm', ['-f', serviceFile])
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
      // daemon logs 同时 tail 桌面端日志：桌面端是独立 unit，失败原因通常只在这里。
      execFileSync(
        'journalctl',
        [
          '-u',
          serviceName,
          '-u',
          `${desktopUnitBase(deployment)}.service`,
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
/** root 时直接执行；非 root 时走 sudo（安装期本来就以 root 跑，没有 sudo 也不该失败）。 */
function execPrivileged(command: string, args: string[]): void {
  if (typeof process.getuid === 'function' && process.getuid() === 0)
    execFileSync(command, args, { stdio: 'inherit' })
  else execFileSync('sudo', [command, ...args], { stdio: 'inherit' })
}

/** Linux 桌面端安装/卸载的进程内依赖（安装期 root，卸载期 sudo）。 */
export function linuxDesktopService(deployment: string): LinuxDesktopService {
  return new LinuxDesktopService(deployment, {
    copyExecutable: async (source, destination) => copyRootExecutable(source, destination),
    writeRootFile: async (path, content, mode) => writeRootFileAtomic(path, content, mode),
    runSystemctl: async (args) => {
      execFileSync('systemctl', args, { stdio: 'inherit' })
    },
    runSudo: async (args) => {
      if (args.length === 0) return
      execPrivileged(args[0], args.slice(1))
    },
    removeFiles: async (paths) => {
      execPrivileged('rm', ['-f', ...paths])
    },
    removeDirectory: async (directory) => {
      execPrivileged('rm', ['-rf', directory])
    },
    exists: async (path) => existsSync(path),
  })
}
export interface DesktopTimerActivationOptions {
  exists?: (path: string) => boolean
  runSystemctl?: (args: string[]) => void
  warn?: (message: string) => void
}

/**
 * 确保 host timer 处于 enabled+active（幂等）。host unit/timer 缺失（全新无配置安装
 * 跳过了 host）时只告警不失败，避免把 daemon start/restart 拖挂（§7.3 B5）。
 */
export function ensureDesktopTimerActive(
  deployment: string,
  options: DesktopTimerActivationOptions = {},
): boolean {
  const exists = options.exists ?? existsSync
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`))
  const timer = `${desktopUnitBase(deployment)}.timer`
  if (!exists(desktopServiceFile(deployment)) || !exists(desktopTimerFile(deployment))) {
    warn(`warning: 桌面端未安装，跳过（${timer}）`)
    return false
  }
  // daemon start/restart 的 service 操作走 runSudo；host timer 的 enable 同样需要 root，
  // 用 sudo 保持与 LinuxDaemonService 一致（注入的 runSystemctl 仍是 systemctl 参数）。
  const runSystemctl =
    options.runSystemctl ?? ((args: string[]) => execPrivileged('systemctl', args))
  runSystemctl(['enable', '--now', timer])
  return true
}
