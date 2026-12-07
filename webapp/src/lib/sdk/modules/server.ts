import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

/**
 * 服务端生命周期的 6 个值（互斥）。含义见 `server/src/health.ts`：
 * 先答「这一秒能不能用」，再答「卡在哪一步」。
 */
export const ServerHealthStateSchema = z.enum([
  'database_unavailable',
  'database_initializing',
  'database_failed',
  'initializing',
  'initialization_failed',
  'ready',
])
export type ServerHealthState = z.infer<typeof ServerHealthStateSchema>

/** 读状态的请求超时（服务端数据库探测预算 5 秒 + 网络余量；必须大于 5 秒）。 */
export const SERVER_HEALTH_TIMEOUT_MS = 10_000

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  /** 旧 Server 没有这个字段：按 ready/initialized 回落成 'ready'。 */
  state: ServerHealthStateSchema.optional(),
  /** 失败原因码；只有非 ready 时才有值。 */
  error: z.string().nullable().optional(),
  /** 诊断读数：本次请求真实 select 1 的结果，不参与状态判断。 */
  database: z.object({ connected: z.boolean(), latencyMs: z.number().nullable() }).optional(),
  /** 旧 Server 恒 true；新 Server 在数据库/初始化未就绪时为 false。 */
  ready: z.boolean(),
  /** 有没有「已设密码」的超管；查询超时或数据库不可用时为 null（未知，不是 false）。 */
  initialized: z.boolean().nullable(),
  buildId: BuildIdSchema.optional(),
  // 服务器安装标识；旧 Server 不返回、未配置时为 null，按空处理。
  serverId: z.string().nullish(),
  deployment: z.string().nullable().optional(),
  // 缺失 = 读不到（数据库不可用）：调用方保持原值，不要当成「已启用」写进 store。
  giteaEnabled: z.boolean().optional(),
  search: z
    .object({
      state: z.enum(['normal', 'degraded', 'rebuilding', 'unavailable']),
      pendingDocuments: z.number().int().nonnegative(),
      oldestPendingAt: z.number().int().nonnegative().nullable(),
    })
    .optional(),
})
export type ServerHealth = z.infer<typeof ServerHealthSchema>

/** 把新旧 Server 归一成一个状态：旧 Server 只有 ready（恒 true），按就绪处理。 */
export function serverHealthState(health: ServerHealth): ServerHealthState {
  return health.state ?? 'ready'
}

export class ServerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async health(timeoutMs?: number): Promise<ServerHealth> {
    return ServerHealthSchema.parse(
      await this.http.post('server/health', {}, timeoutMs ?? SERVER_HEALTH_TIMEOUT_MS, {
        token: null,
      }),
    )
  }
}
