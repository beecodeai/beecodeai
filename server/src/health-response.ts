import type { ServerDependencies } from './dependencies.js'
import { isGiteaConfigured, readGiteaOrgConfig } from './gitea-config.js'
import {
  BUDGET_TIMEOUT,
  DATABASE_PROBE_BUDGET_MS,
  type DatabaseProbe,
  type HealthLifecycleSnapshot,
  healthState,
  withBudget,
} from './health.js'
import { logCatch } from './log-catch.js'

export interface HealthIdentity {
  buildId?: string
  deployment: string | null
  serverId: string | null
}

/** health 需要的最小能力面：`ServerLifecycle` 实现它，测试可换成固定替身。 */
export interface HealthSource {
  /** 发起或复用一次就绪流程；不阻塞本次响应。 */
  ensureReady(): void
  probe(budgetMs: number): Promise<DatabaseProbe>
  snapshot(): HealthLifecycleSnapshot
}

/** liveness：只答「这个进程还在不在、是哪个构建」，不碰数据库。容器健康检查用它。 */
export function livenessHealth(identity: HealthIdentity): Record<string, unknown> {
  return {
    service: 'beecodeai-server',
    ...(identity.buildId ? { buildId: identity.buildId } : {}),
    deployment: identity.deployment,
    serverId: identity.serverId,
  }
}

/**
 * readiness：每次请求现查数据库，不缓存、不定时探针。
 * 三个查询（select 1 / initialized / giteaEnabled）共享一个 5 秒预算，谁先撞上截止时刻谁按
 * 「拿不到」处理，但**绝不**因此返回 5xx——health 自己不能说不出话。
 */
export async function readinessHealth(input: {
  deps: ServerDependencies
  source: HealthSource
  identity: HealthIdentity
}): Promise<Record<string, unknown>> {
  const { deps, source, identity } = input
  const startedAt = Date.now()
  const deadline = startedAt + DATABASE_PROBE_BUDGET_MS
  // 先踢一次就绪流程：本次不等它，只保证「有人推过」。失败由 lifecycle 记账，下次请求重来。
  source.ensureReady()
  const probe = await source.probe(Math.max(1, deadline - Date.now()))
  const { state, error } = healthState(source.snapshot(), probe)

  // 数据库连不上时这两个字段没有意义（查了也只会再失败一次），直接给「拿不到」。
  let initialized: boolean | null = null
  let giteaEnabled: boolean | null = null
  if (probe.connected) {
    const budget = Math.max(0, deadline - Date.now())
    const [init, gitea] = await Promise.all([
      runQuery(() => deps.humanAuth.isInitialized(), budget),
      runQuery(
        async () => isGiteaConfigured(await readGiteaOrgConfig(deps.db.orm, deps.secretBox)),
        budget,
      ),
    ])
    initialized = init
    giteaEnabled = gitea
  }

  return {
    ...livenessHealth(identity),
    state,
    error,
    database: { connected: probe.connected, latencyMs: probe.latencyMs },
    // ready 是 state 的派生值，只留给旧客户端与安装器：不另定义一套真值。
    ready: state === 'ready',
    initialized,
    search: deps.search.health(),
    // 读不到就不给字段：前端据此保持原值，不会把「未知」写成「已启用」。
    ...(giteaEnabled === null ? {} : { giteaEnabled }),
  }
}

async function runQuery<T>(work: () => Promise<T>, budgetMs: number): Promise<T | null> {
  if (budgetMs <= 0) return null
  try {
    const value = await withBudget(Promise.resolve().then(work), budgetMs)
    return value === BUDGET_TIMEOUT ? null : value
  } catch (error) {
    logCatch('health.query', error)
    return null
  }
}

/**
 * 没有 lifecycle 时的替身（测试与嵌入式构造用）。生产路径永远传入 ServerLifecycle：
 * 这个替身假定两段初始化都已完成，也不会真的探测数据库。
 */
export const STATIC_READY_HEALTH: HealthSource = {
  ensureReady() {},
  probe: async () => ({ connected: true, latencyMs: null, error: null }),
  snapshot: () => ({
    databaseReady: true,
    bootstrapReady: true,
    databaseError: null,
    bootstrapError: null,
  }),
}
