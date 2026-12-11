/**
 * daemon 子命令组 — 注册入口
 *
 * beecodeai daemon run [--port PORT]
 * beecodeai daemon install [--config <config>]
 * beecodeai daemon uninstall
 * beecodeai daemon start
 * beecodeai daemon stop
 * beecodeai daemon restart
 * beecodeai daemon status
 * beecodeai daemon logs [-n N] [-f]
 *
 * 本文件只做注册与编排：run/root-tick/inspect/logs 在这里；install、uninstall/start/stop/restart、
 * status 分别在 commands/daemon-{install,control,status}-command.ts；平台接线在 cli/daemon-platform-<os>.ts，
 * 安装落盘工具在 cli/daemon-install-artifacts.ts。子命令注册顺序决定 --help 中的排列，勿调整。
 */
import { lstatSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Command } from 'commander'
import { buildId } from '../../build-id'
import { getDeployment } from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import { linuxDaemonService } from '../daemon-platform-linux'
import {
  installedMacOSTarget,
  macOSInstallService,
  readMacOSInstallOwnerAt,
} from '../daemon-platform-macos'
import { windowsDaemonService, windowsDeployment } from '../daemon-platform-windows'
import { readMacOSAccount } from '../daemon-service-macos'
import { readWindowsTaskDefinition, windowsTaskName } from '../daemon-service-windows'
import {
  buildServiceInspection,
  type InspectAccount,
  resolveDesktopPaths,
  resolveLinuxAccountByUid,
} from '../desktop'
import { addPublicCommand } from '../public-command-metadata'
import { runRootTick } from '../root-tick'
import { type CliCommandServices, operationFailed } from '../runtime-services'
import {
  readWindowsDesktopSettings,
  resolveWindowsRunAsAdmin,
  windowsDesktopSettingsPath,
} from '../windows-desktop-settings'
import { registerDaemonControlCommand } from './daemon-control-command'
import { registerDaemonInstallCommand } from './daemon-install-command'
import { registerDaemonResourceCommand } from './daemon-resource'
import { registerDaemonStatusCommand } from './daemon-status-command'
import { registerDaemonVerifyRuntimeCommand } from './daemon-verify-runtime'

/**
 * Android 上不成立的 daemon 子命令：这些动作依赖部署代号与系统服务，
 * 而主机版里接入器由客户端进程托管（没有 systemd/launchd/计划任务，也没有
 * `~/.beecodeai-<代号>/bin/beecodeai`）。统一给一条明确提示，避免把用户
 * 指向手机上不存在的路径。
 */
const ANDROID_UNSUPPORTED_SERVICE_COMMANDS = new Set([
  'install',
  'uninstall',
  'start',
  'stop',
  'restart',
  'logs',
])

export function registerDaemonCommands(program: Command, services: CliCommandServices): void {
  const { output, runtime, write } = services
  // logs 的 macOS 分支要把 fetchImpl 传给 MacOSDaemonService（health/registered 探测）。
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input, init)
  const daemon = addPublicCommand(program, 'daemon')
  daemon.hook('preAction', (_thisCommand, actionCommand) => {
    if (runtime.platform !== 'android') return
    if (!ANDROID_UNSUPPORTED_SERVICE_COMMANDS.has(actionCommand.name())) return
    throw operationFailed(
      'Android 主机版由客户端托管接入器，没有可安装或控制的系统服务；查看状态请用 beecodeai daemon status',
    )
  })

  // daemon run [--port PORT]
  daemon
    .command('run')
    .description('前台运行接入器（开发用）')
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
    .option('--desktop-executable <path>', '桌面端二进制来源（Windows 任务定义比较用）')
    .action(
      async (opts: { dataRoot: string; installRoot?: string; desktopExecutable?: string }) => {
        const paths = resolveDesktopPaths(opts.dataRoot)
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
          const settings = await readWindowsDesktopSettings(
            windowsDesktopSettingsPath(paths.dataRoot),
          )
          const task = await readWindowsTaskDefinition(windowsTaskName(paths.deployment))
          runLevel = resolveWindowsRunAsAdmin(settings, task) ? 'Highest' : 'Limited'
        }
        const service = buildServiceInspection({
          platform: runtime.platform,
          deployment: paths.deployment,
          dataRoot: paths.dataRoot,
          installRoot: opts.installRoot ?? dirname(process.execPath),
          desktopExecutable: opts.desktopExecutable,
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
      },
    )

  registerDaemonInstallCommand(daemon, services)
  registerDaemonControlCommand(daemon, services)
  registerDaemonStatusCommand(daemon, services)

  // daemon logs [-n N] [-f]
  daemon
    .command('logs')
    .description('查看接入器日志')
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
