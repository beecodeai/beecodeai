/**
 * Windows 平台接线 — 部署代号解析与 WindowsDaemonService 工厂。
 *
 * 职责：部署代号从 env / deployment 标记 / 安装目录名 BeeCodeAI-<代号> 解析；计划任务服务构造。
 * 来源：原 commands/daemon.ts 行 263–317（纯搬移，未改行为）。
 * 配合：daemon-service-windows.ts、commands/daemon-install-command.ts。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { validateDeploymentCode } from '../env-config'
import { createWindowsDaemonService } from './daemon-service-windows'
import { operationFailed } from './runtime-services'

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
    `Windows 上需要部署代号：已尝试 BEECODEAI_ENV、${markerPath}、安装目录名 BeeCodeAI-<代号>；请设置 BEECODEAI_ENV 或用 --deployment 指定`,
  )
}

export function windowsDaemonService(
  deployment: string,
  installRoot = dirname(process.execPath),
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  desktopExecutable?: string,
) {
  return createWindowsDaemonService(installRoot, homedir(), deployment, fetchImpl, {
    desktopExecutable,
  })
}
