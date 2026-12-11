/**
 * daemon status 子命令 — 各平台状态采集与人类可读输出。
 *
 * 来源：原 commands/daemon.ts 行 319–410（humanize/enrich）、1282–1454（status 注册链）；纯搬移，未改行为。
 * 配合：daemon-platform-*.ts（平台接线）、daemon-install-artifacts.ts（配置路径）、shared.ts（运行期发布文件）。
 *
 * Android 没有部署代号与系统服务：接入器跑在 App 进程里，数据根由宿主注入 BEECODEAI_DIR。
 * 该分支只读本机发布的 daemon.runtime.json 并用 /api/daemon/status 核对，不经过 getDeployment()。
 */
import { execSync } from 'node:child_process'
import { homedir } from 'node:os'
import type { Command } from 'commander'
import { type ComputerConfigRead, readComputerConfig } from '../../computer/config'
import { daemonRuntimeStatePath, readDaemonRuntimeState } from '../../daemon-runtime-state'
import {
  getBeecodeaiDir,
  getDeployment,
  getDeploymentDir,
  linuxServiceName,
} from '../../env-config'
import { installConfigPath } from '../daemon-install-artifacts'
import { installedMacOSTarget, macOSInstallService } from '../daemon-platform-macos'
import { windowsDaemonService, windowsDeployment } from '../daemon-platform-windows'
import { readWindowsTaskDefinition, windowsTaskName } from '../daemon-service-windows'
import { readDaemonBinaryStatus, readDesktopStatus, readMacOSDesktopStatus } from '../desktop'
import { type CliCommandServices, parseDeploymentPort } from '../runtime-services'
import { readDeploymentRuntimeState } from '../shared'
import {
  readWindowsDesktopSettings,
  resolveWindowsRunAsAdmin,
  windowsDesktopSettingsPath,
} from '../windows-desktop-settings'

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
 * （`beecodeai-desktop.exe supervise-daemon`），daemon 是它的子进程。状态映射：
 * - 桌面端在线 = Scheduled Task 正在运行（`taskState === 'Running'`），与 daemon 健康解耦；
 * - 已装版本 = 本机健康上报的 `buildId`（Windows 只替换 `beecodeai.exe`，桌面端固定不单独计版本）；
 * - 错误来源 = 桌面端与 daemon 共用的 `logs/daemon.log`，用 `daemon logs` 查看，不在此臆造桌面端错误。
 */
export function humanizeWindowsDaemonStatus(data: Record<string, unknown>): string[] {
  const lines = [
    `服务: ${data.service}`,
    `状态: ${data.active ? '运行中' : '未运行'}`,
    `桌面端: ${data.taskState === 'Running' ? '在线' : '离线'}（Windows 计划任务）`,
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
  lines.push('错误来源: logs/daemon.log（接入器）与 logs/desktop.log（桌面端）')
  return lines
}

/**
 * Linux `daemon status` 人类可读输出。
 *
 * 桌面端是该部署独立的 systemd oneshot + timer：桌面端在线 = timer active；桌面端版本 =
 * libexec 副本跑 `version` 的构建号；桌面端最近错误 = 最近一次 tick 的 systemd Result/日志摘要；
 * 接入器的「升级进行中」看 `daemonBinary.upgradePending`。
 */
export function humanizeLinuxDaemonStatus(data: Record<string, unknown>): string[] {
  const lines = [`服务: ${data.service}`, `状态: ${data.active ? '运行中' : '未运行'}`]
  const desktop = data.desktop as
    | {
        timerActive: boolean | null
        binaryBuildId?: string | null
        lastError: string | null
      }
    | undefined
  if (desktop) {
    lines.push(`桌面端: ${desktop.timerActive ? '在线' : '离线'}`)
    if (desktop.binaryBuildId) lines.push(`桌面端版本: ${desktop.binaryBuildId}`)
    if (desktop.lastError) lines.push(`桌面端最近错误: ${desktop.lastError}`)
  }
  const daemonBinary = data.daemonBinary as { upgradePending?: boolean } | undefined
  if (daemonBinary?.upgradePending) lines.push('接入器: 升级进行中')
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
 * Android 主机版 `daemon status` 人类可读输出。
 *
 * 接入器由客户端进程托管，没有系统服务与桌面端：只报本机接入器自身的事实。
 */
export function humanizeAndroidDaemonStatus(data: Record<string, unknown>): string[] {
  const lines = [`接入器: ${data.active ? '运行中' : '未运行'}`]
  const port = data.port
  if (port !== undefined) lines.push(`端口: ${port}`)
  if (data.active) {
    lines.push(
      `构建: ${typeof data.buildId === 'string' && data.buildId ? data.buildId : '开发构建'}`,
    )
    if (data.sdkVersion !== undefined) lines.push(`SDK 版本: ${data.sdkVersion}`)
    if (data.activeQueries !== undefined) lines.push(`活跃查询: ${data.activeQueries}`)
    const register = (data.computerControl as { register?: { state?: unknown } } | undefined)
      ?.register
    if (register) lines.push(`注册: ${register.state === 'registered' ? '已注册' : '未注册'}`)
  }
  const psi = (data.resourceMonitor as { psi?: Record<string, unknown> } | undefined)?.psi
  if (psi) lines.push(`PSI 健康: memory=${psi.memory ?? 'unknown'} io=${psi.io ?? 'unknown'}`)
  if (typeof data.port_error === 'string') lines.push(`端口: ${data.port_error}`)
  if (typeof data.http_error === 'string') lines.push(`HTTP: ${data.http_error}`)
  if (typeof data.httpStatus === 'number') lines.push(`HTTP 状态: ${data.httpStatus}`)
  return lines
}

/**
 * Android 本机接入器状态：数据根由 App 注入（BEECODEAI_DIR），端口取自运行期发布文件；
 * 显式 `--port` 优先且不读发布文件。探测成功才认为「运行中」，并核对 `instanceId`
 * 避免把过期实例的端口当成当前接入器。
 */
export async function collectAndroidDaemonStatus(
  explicitPort: number | undefined,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  dataDir: string = getBeecodeaiDir(),
): Promise<Record<string, unknown>> {
  const published =
    explicitPort === undefined ? readDaemonRuntimeState(daemonRuntimeStatePath(dataDir)) : null
  const port = explicitPort ?? published?.port
  const status: Record<string, unknown> = { active: false }
  if (port === undefined) {
    status.port_error = '运行端口未发布（daemon.runtime.json 不存在）'
    return status
  }
  status.port = port
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) {
      status.httpStatus = response.status
      return status
    }
    const body = (await response.json()) as Record<string, unknown>
    if (published && body.instanceId !== published.instanceId) {
      status.port_error = '运行端口已过期（instanceId 不匹配）'
      return status
    }
    Object.assign(status, body)
    status.active = true
    return status
  } catch {
    status.http_error = `无法连接接入器 (端口 ${port})`
    return status
  }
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

export function registerDaemonStatusCommand(daemon: Command, services: CliCommandServices): void {
  const { output, runtime, write } = services
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input, init)

  // daemon status
  daemon
    .command('status')
    .description('查看接入器状态')
    .option('--port <port>', '显式端口；缺省读本部署 daemon.runtime.json')
    .action(async (opts: { port?: string }) => {
      const explicitPort = parseDeploymentPort(opts.port)
      if (runtime.platform === 'android') {
        const statusData = await collectAndroidDaemonStatus(explicitPort, fetchImpl)
        output(statusData, (data) => {
          for (const line of humanizeAndroidDaemonStatus(data as Record<string, unknown>)) {
            write(line)
          }
        })
        return
      }
      const deployment =
        runtime.platform === 'win32' ? windowsDeployment(runtime.env) : getDeployment()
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
        const settings = await readWindowsDesktopSettings(
          windowsDesktopSettingsPath(getDeploymentDir(deployment, homedir())),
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
        const desktopStatus = readMacOSDesktopStatus(
          deployment,
          getDeploymentDir(deployment, target.home),
        )
        const statusData: Record<string, unknown> = {
          ...serviceStatus,
          desktop: desktopStatus,
          // daemon 二进制（dataRoot/bin/beecodeai）自己的状态，与桌面端分开直读。
          daemonBinary: readDaemonBinaryStatus(getDeploymentDir(deployment, target.home)),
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
            statusData.http_error = `无法连接接入器 (端口 ${port})`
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
          const desktop = d.desktop as
            | {
                timerActive: boolean | null
                binaryBuildId?: string | null
                lastError: string | null
              }
            | undefined
          if (desktop) {
            write(`桌面端: ${desktop.timerActive ? '在线' : '离线'}`)
            if (desktop.binaryBuildId) write(`桌面端版本: ${desktop.binaryBuildId}`)
            if (desktop.lastError) write(`桌面端最近错误: ${desktop.lastError}`)
          }
          const daemonBinary = d.daemonBinary as { upgradePending?: boolean } | undefined
          if (daemonBinary?.upgradePending) write('接入器: 升级进行中')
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

      const desktopStatus = readDesktopStatus(deployment)
      const statusData: Record<string, unknown> = {
        service: serviceName,
        active: isActive,
        desktop: desktopStatus,
        // daemon 二进制（dataRoot/bin/beecodeai）自己的状态，与桌面端分开直读。
        daemonBinary: readDaemonBinaryStatus(getDeploymentDir(deployment)),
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
            statusData.http_error = `无法连接接入器 (端口 ${port})`
          }
        }
      }

      output(statusData, (data) => {
        for (const line of humanizeLinuxDaemonStatus(data as Record<string, unknown>)) {
          write(line)
        }
      })
    })
}
