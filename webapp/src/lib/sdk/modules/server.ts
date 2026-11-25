import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  ready: z.literal(true),
  initialized: z.boolean(),
  buildId: BuildIdSchema.optional(),
  // 服务器安装标识；旧 Server 不返回、未配置时为 null，按空处理。
  serverId: z.string().nullish(),
  deployment: z.string().nullable().optional(),
  // 旧 Server 不带该字段：默认按已启用，保持旧行为（Server 先升级、App 后升级）。
  giteaEnabled: z.boolean().default(true),
  search: z
    .object({
      state: z.enum(['normal', 'degraded', 'rebuilding', 'unavailable']),
      pendingDocuments: z.number().int().nonnegative(),
      oldestPendingAt: z.number().int().nonnegative().nullable(),
    })
    .optional(),
})
export type ServerHealth = z.infer<typeof ServerHealthSchema>

export class ServerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async health(): Promise<ServerHealth> {
    return ServerHealthSchema.parse(
      await this.http.post('server/health', {}, undefined, { token: null }),
    )
  }
}
