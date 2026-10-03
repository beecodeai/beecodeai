/**
 * local-model-gateway/service — 网关的进程内单例与集成辅助。
 *
 * 惰性启动：仅当某个开启 localGatewayEnabled 的 Provider 会话物化时才创建独立
 * SQLite + 回环 Gateway；未开启任何 Provider 时零足迹（不建库、不监听、不改写）。
 */

import {
  createDroppedCounter,
  isPerformanceDbUnusable,
  openPerformanceStoreReadOnly,
  type PerformanceDroppedCounter,
  PerformanceStore,
  quarantinePerformanceDb,
  resolvePerformanceDbPath,
} from '../model-performance/store'
import type { ProxySnapshot } from '../model-performance/types'
import { mergeLoopbackNoProxy } from '../services/session-environment'
import { LocalModelGateway } from './gateway'
import { readSystemProxy, type SystemProxySnapshot } from './system-proxy'

/** 固定保留 90 天（不新增配置项）。 */
export const PERFORMANCE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const PERFORMANCE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface LocalModelGatewayService {
  /** 首次被开启 Provider 的会话触发；单飞幂等；失败 fail-open 返回 null。 */
  ensureStarted(): Promise<LocalModelGateway | null>
  /** 网关的读写 store；未启动时为 null。 */
  getStore(): PerformanceStore | null
  /**
   * 读接口专用：网关已启动返回其 store；否则惰性只读打开已存在的观测库。
   * 库文件不存在或不可读返回 null；不启动网关、不建库、不监听。
   */
  getQueryStore(): PerformanceStore | null
  getDroppedCount(): number
  getObserveFailureCount(): number
  stop(): Promise<void>
}

export function createLocalModelGatewayService(options?: {
  now?: () => number
  fallbackTimeoutMs?: number
  noResponseTimeoutMs?: number
}): LocalModelGatewayService {
  const now = options?.now ?? (() => Date.now())
  const dropped: PerformanceDroppedCounter = createDroppedCounter()
  const observeFailures: PerformanceDroppedCounter = createDroppedCounter()
  let store: PerformanceStore | null = null
  let readStore: PerformanceStore | null = null
  let readStoreAttempted = false
  let gateway: LocalModelGateway | null = null
  let cleanupTimer: ReturnType<typeof setInterval> | null = null
  let startPromise: Promise<LocalModelGateway | null> | null = null

  const purge = () => {
    try {
      store?.deleteOlderThan(now() - PERFORMANCE_RETENTION_MS)
    } catch (error) {
      console.error(`[performance] retention cleanup failed: ${String(error)}`)
    }
  }

  /** 释放只读句柄；下次查询允许重新打开（例如 stop 之后）。 */
  const closeReadStore = () => {
    const current = readStore
    readStore = null
    readStoreAttempted = false
    try {
      current?.close()
    } catch {
      /* best-effort */
    }
  }

  const getQueryStore = (): PerformanceStore | null => {
    if (store) return store
    if (!readStoreAttempted) {
      readStoreAttempted = true
      try {
        readStore = openPerformanceStoreReadOnly(resolvePerformanceDbPath())
      } catch (error) {
        console.error(`[performance] read-only store open failed: ${String(error)}`)
        readStore = null
      }
    }
    return readStore
  }

  const ensureStarted = (): Promise<LocalModelGateway | null> => {
    if (gateway) return Promise.resolve(gateway)
    if (!startPromise) {
      startPromise = (async () => {
        try {
          const dbPath = resolvePerformanceDbPath()
          // 释放缓存的只读句柄，避免它继续指向即将被改名/重建的旧 inode。
          closeReadStore()
          // 写库前先只读探测：损坏/缺表/深页损坏则隔离现场，随后重建空库。
          let probe: PerformanceStore | null = null
          let probeError: unknown
          try {
            probe = openPerformanceStoreReadOnly(dbPath)
            // quick_check 才能发现 assertReadable 采样不到的深页损坏。
            probe?.assertIntegrity()
          } catch (error) {
            probeError = error
          } finally {
            // 先关闭探测句柄；Windows 上打开的文件无法 rename。
            probe?.close()
            probe = null
          }
          if (probeError !== undefined && isPerformanceDbUnusable(probeError)) {
            console.error(
              `[performance] unusable store detected; quarantining: ${String(probeError)}`,
            )
            quarantinePerformanceDb(dbPath)
          }
          // 若写库初始化仍因不可用失败（如探测未覆盖的页损坏），隔离后重试一次。
          let created: PerformanceStore
          try {
            created = new PerformanceStore({ dbPath, dropped, now })
          } catch (error) {
            if (!isPerformanceDbUnusable(error)) throw error
            console.error(
              `[performance] store init failed; quarantining and retrying: ${String(error)}`,
            )
            quarantinePerformanceDb(dbPath)
            created = new PerformanceStore({ dbPath, dropped, now })
          }
          const createdGateway = new LocalModelGateway({
            store: created,
            dropped,
            observeFailures,
            now,
            ...(options?.fallbackTimeoutMs === undefined
              ? {}
              : { fallbackTimeoutMs: options.fallbackTimeoutMs }),
            ...(options?.noResponseTimeoutMs === undefined
              ? {}
              : { noResponseTimeoutMs: options.noResponseTimeoutMs }),
          })
          await createdGateway.start()
          store = created
          gateway = createdGateway
          // 启动期间若并发查询又开了只读句柄，这里一并释放，避免遗留句柄。
          closeReadStore()
          setActiveLocalModelGateway(createdGateway)
          purge()
          cleanupTimer = setInterval(purge, PERFORMANCE_CLEANUP_INTERVAL_MS)
          cleanupTimer.unref?.()
          return createdGateway
        } catch (error) {
          console.error(
            `[performance] gateway start failed; continue without observation: ${String(error)}`,
          )
          startPromise = null
          return null
        }
      })()
    }
    return startPromise
  }

  return {
    ensureStarted,
    getStore: () => store,
    getQueryStore,
    getDroppedCount: () => dropped.count(),
    getObserveFailureCount: () => observeFailures.count(),
    async stop() {
      closeReadStore()
      if (cleanupTimer) {
        clearInterval(cleanupTimer)
        cleanupTimer = null
      }
      setActiveLocalModelGateway(null)
      try {
        await gateway?.stop()
      } catch {
        /* best-effort */
      }
      gateway = null
      try {
        store?.close()
      } catch {
        /* best-effort */
      }
      store = null
      startPromise = null
    },
  }
}

let activeGateway: LocalModelGateway | null = null
let activeService: LocalModelGatewayService | null = null

export function setActiveLocalModelGateway(gateway: LocalModelGateway | null): void {
  activeGateway = gateway
}

export function getActiveLocalModelGateway(): LocalModelGateway | null {
  return activeGateway
}

export function setActiveLocalModelGatewayService(service: LocalModelGatewayService | null): void {
  activeService = service
}

/** 会话物化时按需惰性启动网关；未注册 service 或启动失败返回 null（fail-open）。 */
export async function ensureActiveLocalModelGateway(): Promise<LocalModelGateway | null> {
  return activeService ? activeService.ensureStarted() : null
}

/** env 与系统代理的 NO_PROXY 合并去重。 */
function mergeNoProxy(...values: Array<string | undefined>): string | undefined {
  const entries = new Set<string>()
  for (const value of values) {
    for (const entry of (value ?? '').split(',')) {
      const trimmed = entry.trim()
      if (trimmed) entries.add(trimmed)
    }
  }
  return entries.size > 0 ? [...entries].join(',') : undefined
}

/**
 * 从 Runtime login env 提取代理快照（env 优先），并带上系统静态代理作为兜底。
 *
 * 读取时机：会话 materialization 时与 env 快照同点读一次，随后随 descriptor（registerSession）
 * 驻留网关进程内；网关每个请求只查这份快照，不重复探测平台。
 * @param systemProxy 测试可注入；缺省读取当前平台系统代理。
 */
export function captureProxySnapshot(
  env: Readonly<Record<string, string | undefined>>,
  systemProxy?: SystemProxySnapshot | null,
): ProxySnapshot {
  const system = systemProxy === undefined ? readSystemProxy() : systemProxy
  const noProxy = mergeNoProxy(env.NO_PROXY ?? env.no_proxy, system?.noProxy)
  return {
    httpProxy: env.HTTP_PROXY ?? env.http_proxy,
    httpsProxy: env.HTTPS_PROXY ?? env.https_proxy,
    allProxy: env.ALL_PROXY ?? env.all_proxy,
    ...(noProxy ? { noProxy } : {}),
    ...(system?.httpProxy ? { systemHttpProxy: system.httpProxy } : {}),
    ...(system?.httpsProxy ? { systemHttpsProxy: system.httpsProxy } : {}),
    ...(system?.allProxy ? { systemAllProxy: system.allProxy } : {}),
    ...(system?.autoConfig ? { autoConfig: true } : {}),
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

export interface LocalModelGatewayAttachment {
  providerEnv: Record<string, string>
  token: string | null
}

/**
 * 为一次 session materialization 附加本机网关（session-manager 与 runtime 验收 host 共用）。
 * 未开启 / 网关未运行 / 无原始 Base URL / 注册失败 → 原样返回 providerEnv（fail-open）。
 * 成功 → 返回改写后的 providerEnv 与 token；close 时用
 * `getActiveLocalModelGateway()?.unregisterSession(token)` 注销。
 */
export async function attachSessionToLocalModelGateway(options: {
  providerEnv: Record<string, string>
  originalBaseUrl: string | null
  gatewayEnabled: boolean
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  loginEnv: Readonly<Record<string, string | undefined>>
}): Promise<LocalModelGatewayAttachment> {
  if (!options.gatewayEnabled || !options.originalBaseUrl) {
    return { providerEnv: options.providerEnv, token: null }
  }
  try {
    const gateway = await ensureActiveLocalModelGateway()
    if (!gateway?.isRunning()) return { providerEnv: options.providerEnv, token: null }
    const registered = gateway.registerSession({
      targetBaseUrl: options.originalBaseUrl,
      sessionId: options.sessionId,
      taskId: options.taskId,
      agentId: options.agentId,
      runtimeType: options.runtimeType,
      providerId: options.providerId,
      modelApi: options.modelApi,
      proxy: captureProxySnapshot(options.loginEnv),
    })
    if (!registered) return { providerEnv: options.providerEnv, token: null }
    const noProxy = mergeLoopbackNoProxy(options.loginEnv.NO_PROXY ?? options.loginEnv.no_proxy)
    return {
      providerEnv: rewriteBaseUrlEnv(options.providerEnv, registered.rewrittenBaseUrl, noProxy),
      token: registered.token,
    }
  } catch (error) {
    console.error(
      `[performance] gateway registration failed for session ${options.sessionId}: ${String(error)}`,
    )
    return { providerEnv: options.providerEnv, token: null }
  }
}
