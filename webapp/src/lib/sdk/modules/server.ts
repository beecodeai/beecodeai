import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  ready: z.literal(true),
  initialized: z.boolean(),
  buildId: BuildIdSchema.optional(),
  deployment: z.string().nullable().optional(),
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
