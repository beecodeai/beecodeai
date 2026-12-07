import { postgresSqlState } from './postgres-errors.js'

/**
 * health 的一次数据库探测预算。
 *
 * 5 秒的来源不是「本地 select 1 要 2 秒」，而是失败面：读状态的客户端超时必须大于这个
 * 预算（本仓库统一取 10 秒），而客户端太短会把「远程 / 慢库」误报成服务挂掉。
 * 实测（带时延代理，数据库单向时延 0 / 50 / 200 / 500ms）health 耗时 3ms / 307ms /
 * 1.2s / 3.0s，约 6 倍单向时延；5 秒覆盖到单向 ~600ms 的跨区域远程库。
 */
export const DATABASE_PROBE_BUDGET_MS = 5_000

/**
 * 服务端生命周期，6 个值互斥。ready 由 state 派生，不另定义一套真值：
 * state 说「现在走到哪一步」，error 说「为什么没走通」，database 只给诊断读数。
 */
export type ServerHealthState =
  /** 本次探测连不上数据库（进程不在 / 网络断了 / 鉴权失败 / 超时） */
  | 'database_unavailable'
  /** 连上了，正在迁移 / canary */
  | 'database_initializing'
  /** 连上了，但迁移或 canary 失败 */
  | 'database_failed'
  /** 库就绪，正在建登录凭据 / 预创建管理员 */
  | 'initializing'
  /** 库就绪，但第二阶段失败 */
  | 'initialization_failed'
  /** 机器能做的都做完：认领（initialized=false）或正常使用 */
  | 'ready'

export type ServerHealthError =
  | 'connection_refused'
  | 'timeout'
  | 'auth_failed'
  | 'migration_failed'
  | 'canary_failed'
  | 'bootstrap_failed'

export interface DatabaseProbe {
  connected: boolean
  /** 本次 select 1 的往返耗时；连不上时为 null（不是 0，0 会被读成「很快」）。 */
  latencyMs: number | null
  error: ServerHealthError | null
}

/** 初始化两段的完成情况。只用于算 state，不出现在响应里。 */
export interface HealthLifecycleSnapshot {
  databaseReady: boolean
  bootstrapReady: boolean
  databaseError: 'migration_failed' | 'canary_failed' | null
  bootstrapError: 'bootstrap_failed' | null
}

export interface HealthStateResult {
  state: ServerHealthState
  error: ServerHealthError | null
}

/**
 * state 的完整判定。顺序就是优先级，先答「现在这一秒能不能用」，再答「卡在哪一步」。
 *
 * 注意 database_unavailable 排在最前：已经 ready 的服务器后来数据库断了，也要如实降级，
 * 不能因为「初始化早就做完了」继续报 ready。
 */
export function healthState(
  snapshot: HealthLifecycleSnapshot,
  probe: DatabaseProbe,
): HealthStateResult {
  if (!probe.connected)
    return { state: 'database_unavailable', error: probe.error ?? 'connection_refused' }
  if (!snapshot.databaseReady)
    return snapshot.databaseError
      ? { state: 'database_failed', error: snapshot.databaseError }
      : { state: 'database_initializing', error: null }
  if (!snapshot.bootstrapReady)
    return snapshot.bootstrapError
      ? { state: 'initialization_failed', error: snapshot.bootstrapError }
      : { state: 'initializing', error: null }
  return { state: 'ready', error: null }
}

/**
 * 一次探测失败的原因码。UI 只用这三种区分「连不上 / 没响应 / 口令不对」，
 * 其余连接类失败（连接池满、库不存在、被服务端掐断）统一归到 connection_refused：
 * 对用户都是「数据库连不上」，给更细的码只会多一个没人处理的枚举。
 */
export function classifyDatabaseError(error: unknown): ServerHealthError {
  const code = postgresSqlState(error)
  if (code === '28P01' || code === '28000') return 'auth_failed'
  if (code === 'ETIMEDOUT') return 'timeout'
  const message = errorMessage(error)
  if (
    /Query read timeout|timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(
      message,
    )
  )
    return 'timeout'
  return 'connection_refused'
}

function errorMessage(error: unknown): string {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('message' in current && typeof current.message === 'string') return current.message
    current = 'cause' in current ? current.cause : undefined
  }
  return ''
}

/** 预算用尽的哨兵值：和「查询结果恰好是这个值」区分开。 */
export const BUDGET_TIMEOUT = Symbol('health-budget-timeout')

/**
 * 给一次等待套上截止时间。超时不取消底层工作（pg 自己还有 query_timeout 30 秒兜底），
 * 只保证 health 不会因为一个挂住的查询越过预算。
 */
export async function withBudget<T>(
  work: Promise<T>,
  budgetMs: number,
): Promise<T | typeof BUDGET_TIMEOUT> {
  if (budgetMs <= 0) return BUDGET_TIMEOUT
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof BUDGET_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(BUDGET_TIMEOUT), budgetMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
