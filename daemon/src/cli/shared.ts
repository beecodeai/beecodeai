/** Pure/local CLI utilities retained outside the per-invocation runtime. */

import { execSync } from 'node:child_process'
import {
  type DaemonRuntimeState,
  daemonRuntimeStatePath,
  readDaemonRuntimeState,
} from '../daemon-runtime-state'
import { getDeploymentDir } from '../env-config'

/**
 * 读取当前部署数据根发布的运行期状态（daemon.runtime.json）。
 *
 * 这是 CLI 运维命令未显式给 `--port` 时获取本部署真实端口的**唯一**来源：
 * 不再从 systemd unit / launchd plist / 编译期常量解析默认端口。
 * 文件缺失、损坏或字段非法时返回 null（不猜端口）。
 */
export function readDeploymentRuntimeState(
  deployment: string,
  home?: string,
): DaemonRuntimeState | null {
  return readDaemonRuntimeState(daemonRuntimeStatePath(getDeploymentDir(deployment, home)))
}

export interface DaemonStatusProbe {
  /** 显式端口；给出时直接探测，不读发布文件。 */
  explicitPort?: number
  deployment: string
  home?: string
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  timeoutMs?: number
}

export interface DaemonStatusProbeResult {
  body: Record<string, unknown>
  port: number
  source: 'explicit' | 'runtime-state'
}

/**
 * 探测本部署 Daemon 的 `/api/daemon/status`：
 * 1. 显式 `--port` 优先；否则只读本部署运行期发布文件，都不存在则返回 null（不猜）。
 * 2. 未显式给端口时必须核对响应 `instanceId` 与发布文件一致，避免连到过期/别的部署。
 */
export async function probeDaemonStatus(
  options: DaemonStatusProbe,
): Promise<DaemonStatusProbeResult | null> {
  const published =
    options.explicitPort === undefined
      ? readDeploymentRuntimeState(options.deployment, options.home)
      : null
  const port = options.explicitPort ?? published?.port
  if (port === undefined) return null
  try {
    const response = await options.fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 1500),
    })
    if (!response.ok) return null
    const body = (await response.json()) as Record<string, unknown>
    if (published && body.instanceId !== published.instanceId) return null
    return { body, port, source: options.explicitPort === undefined ? 'runtime-state' : 'explicit' }
  } catch {
    return null
  }
}

export { daemonRuntimeStatePath }

export function execSudo(cmd: string): void {
  execSync(cmd, { stdio: 'inherit' })
}
