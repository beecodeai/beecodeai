/**
 * daemon uninstall / start / stop / restart 子命令 — 三平台服务控制分派。
 *
 * 来源：原 commands/daemon.ts 行 1128–1280（纯搬移，未改行为）。
 * 配合：daemon-platform-*.ts（平台接线）。
 */
import type { Command } from 'commander'
import { getDeployment, macosServiceLabel } from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import {
  ensureDesktopTimerActive,
  linuxDaemonService,
  linuxDesktopService,
} from '../daemon-platform-linux'
import {
  ensureHostLaunchDaemonActive,
  installedMacOSTarget,
  macOSDesktopService,
  macOSInstallService,
  readMacOSInstallOwner,
} from '../daemon-platform-macos'
import { windowsDaemonService, windowsDeployment } from '../daemon-platform-windows'
import type { CliCommandServices } from '../runtime-services'

export function registerDaemonControlCommand(daemon: Command, services: CliCommandServices): void {
  const { output, runtime } = services
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input, init)

  // daemon uninstall
  daemon
    .command('uninstall')
    .description('卸载接入器系统服务')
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
        await macOSDesktopService(deployment, runtime.uid === 0).uninstall()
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
      await linuxDesktopService(deployment).uninstall()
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
    .description('启动接入器服务')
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
      ensureDesktopTimerActive(deployment, {
        warn: (message) => runtime.stderr.write(`${message}\n`),
      })
      output(result)
    })

  // daemon stop
  daemon
    .command('stop')
    .description('停止接入器服务')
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
    .description('重启接入器服务')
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
      ensureDesktopTimerActive(deployment, {
        warn: (message) => runtime.stderr.write(`${message}\n`),
      })
      output(result)
    })
}
