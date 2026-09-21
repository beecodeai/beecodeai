/**
 * observation/service — 观测服务的进程内单例与集成辅助。
 *
 * Daemon 启动时创建独立 SQLite + 回环 Gateway；会话物化时由 adapter 通过
 * getActiveObservationGateway() 注册描述符并改写 providerEnv 的 Base URL。
 */

import { ObservationGateway } from './gateway'
import { createDroppedCounter, ObservationStore, resolveObservationDbPath } from './store'
import type { ProxySnapshot } from './types'

/** 固定保留 90 天（不新增配置项）。 */
export const OBSERVATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const OBSERVATION_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface ObservationService {
  store: ObservationStore
  gateway: ObservationGateway
  dropped: ReturnType<typeof createDroppedCounter>
  start(): Promise<void>
  stop(): Promise<void>
}

/**
 * 运行时 kill switch：`BEECODEAI_OBSERVATION_ENABLED` 为 0/false/off/no 时关闭观测采集，
 * 未设置或其它值默认开启。故障时改 env 重启 Daemon 即可停观测，不必回滚整包。
 */
export function isObservationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.BEECODEAI_OBSERVATION_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return !['0', 'false', 'off', 'no'].includes(raw)
}

export function createObservationService(options?: { now?: () => number }): ObservationService {
  const now = options?.now ?? (() => Date.now())
  const dropped = createDroppedCounter()
  const store = new ObservationStore({ dbPath: resolveObservationDbPath(), dropped, now })
  const gateway = new ObservationGateway({ store, dropped, now })
  let cleanupTimer: ReturnType<typeof setInterval> | null = null

  const purge = () => {
    try {
      store.deleteOlderThan(now() - OBSERVATION_RETENTION_MS)
    } catch (error) {
      console.error(`[observation] retention cleanup failed: ${String(error)}`)
    }
  }

  return {
    store,
    gateway,
    dropped,
    async start() {
      if (!isObservationEnabled()) {
        console.log('[observation] disabled by BEECODEAI_OBSERVATION_ENABLED')
        return
      }
      await gateway.start()
      setActiveObservationGateway(gateway)
      purge()
      cleanupTimer = setInterval(purge, OBSERVATION_CLEANUP_INTERVAL_MS)
      cleanupTimer.unref?.()
    },
    async stop() {
      if (cleanupTimer) {
        clearInterval(cleanupTimer)
        cleanupTimer = null
      }
      setActiveObservationGateway(null)
      await gateway.stop()
      store.close()
    },
  }
}

let activeGateway: ObservationGateway | null = null

export function setActiveObservationGateway(gateway: ObservationGateway | null): void {
  activeGateway = gateway
}

export function getActiveObservationGateway(): ObservationGateway | null {
  return activeGateway
}

/** 从 Runtime login env 提取代理快照；只驻留内存，不落库、不外发。 */
export function captureProxySnapshot(env: Readonly<Record<string, string>>): ProxySnapshot {
  return {
    httpProxy: env.HTTP_PROXY ?? env.http_proxy,
    httpsProxy: env.HTTPS_PROXY ?? env.https_proxy,
    allProxy: env.ALL_PROXY ?? env.all_proxy,
    noProxy: env.NO_PROXY ?? env.no_proxy,
  }
}

/** 把 providerEnv 的 Base URL 改写为网关地址；未配置的协议键不动。 */
export function rewriteBaseUrlEnv(
  providerEnv: Record<string, string>,
  rewrittenBaseUrl: string,
  noProxy?: string,
): Record<string, string> {
  const next = { ...providerEnv }
  if (next.ANTHROPIC_BASE_URL) next.ANTHROPIC_BASE_URL = rewrittenBaseUrl
  if (next.OPENAI_BASE_URL) next.OPENAI_BASE_URL = rewrittenBaseUrl
  // Runtime → 网关回环必须被 NO_PROXY 命中；与 login env 的 NO_PROXY 合并。
  if (noProxy) next.NO_PROXY = noProxy
  return next
}
