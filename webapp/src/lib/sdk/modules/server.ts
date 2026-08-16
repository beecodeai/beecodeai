import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z
  .object({
    service: z.literal('beecodeai-server'),
    ready: z.literal(true),
    buildId: BuildIdSchema.optional(),
  })
  .strict()
export type ServerHealth = z.infer<typeof ServerHealthSchema>

export class ServerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async health(): Promise<ServerHealth> {
    return ServerHealthSchema.parse(await this.http.post('server/health'))
  }
}
