//! createWindowsDaemonService 装配。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 644–723 行，逐行搬移，未改行为。

import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { probeDaemonStatus, readDeploymentRuntimeState } from '../shared'
import {
  readWindowsDesktopSettings,
  windowsDesktopSettingsPath,
  writeWindowsRunAsAdmin,
} from '../windows-desktop-settings'
import {
  defaultCommandRunner,
  defaultFollowLogFile,
  resolveWindowsDesktopExecutable,
  writeTaskXmlFileDefault,
} from './runtime'
import { WindowsDaemonService } from './service'
import { EMPTY_LOCAL_STATUS } from './status'
import { windowsTaskName } from './task-definition'
import { readWindowsScheduledTask } from './task-parse'
import type { WindowsDaemonServiceOptions } from './types'

export function createWindowsDaemonService(
  installRoot: string,
  home: string,
  deployment: string,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  options: WindowsDaemonServiceOptions = {},
): WindowsDaemonService {
  const root = installRoot
  const executablePath = join(root, 'beecodeai.exe')
  const env = options.env ?? process.env
  const desktopExecutablePath = resolveWindowsDesktopExecutable({
    explicit: options.desktopExecutable,
    envValue: env.BEECODEAI_DESKTOP_BINARY,
    deployment,
    installRoot: root,
    localAppData: env.LOCALAPPDATA,
    exists: options.exists,
  })
  const logPath = join(root, 'logs', 'daemon.log')
  const taskName = windowsTaskName(deployment)
  const settingsPath = windowsDesktopSettingsPath(join(home, `.beecodeai-${deployment}`))
  const runCommand = defaultCommandRunner()
  const probePublishedStatus = async (): Promise<Record<string, unknown> | null> =>
    (await probeDaemonStatus({ deployment, home, fetchImpl }))?.body ?? null
  return new WindowsDaemonService({
    executablePath,
    desktopExecutablePath,
    workingDirectory: root,
    logPath,
    taskName,
    deployment,
    runCommand,
    readTask: () => readWindowsScheduledTask(runCommand, taskName),
    readRunAsAdmin: async () => {
      const settings = await readWindowsDesktopSettings(settingsPath)
      return typeof settings?.runAsAdmin === 'boolean' ? settings.runAsAdmin : null
    },
    writeRunAsAdmin: async (value) => {
      await writeWindowsRunAsAdmin(settingsPath, value)
    },
    readHealth: async () => (await probePublishedStatus()) !== null,
    readLocalStatus: async (explicitPort?: number) => {
      const published =
        explicitPort === undefined ? readDeploymentRuntimeState(deployment, home) : null
      const port = explicitPort ?? published?.port
      if (port === undefined) {
        return { ...EMPTY_LOCAL_STATUS, portError: '运行端口未发布（daemon.runtime.json 不存在）' }
      }
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
          signal: AbortSignal.timeout(1500),
        })
        if (!response.ok) {
          return { ...EMPTY_LOCAL_STATUS, port, httpStatus: response.status }
        }
        const body = (await response.json()) as Record<string, unknown>
        if (published && body.instanceId !== published.instanceId) {
          return { ...EMPTY_LOCAL_STATUS, port, portError: '运行端口已过期（instanceId 不匹配）' }
        }
        return { ...EMPTY_LOCAL_STATUS, body, port }
      } catch (error) {
        return {
          ...EMPTY_LOCAL_STATUS,
          port,
          httpError: error instanceof Error ? error.message : String(error),
        }
      }
    },
    readRuntimeState: () => readDeploymentRuntimeState(deployment, home),
    writeTaskXmlFile: writeTaskXmlFileDefault,
    followLogFile: defaultFollowLogFile(),
    writeDeploymentMarker: async () => {
      await writeFile(join(root, 'deployment'), deployment, 'utf8')
    },
    removeDeploymentMarker: async () => {
      await rm(join(root, 'deployment'), { force: true })
    },
  })
}
