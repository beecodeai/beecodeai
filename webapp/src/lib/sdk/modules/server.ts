import { z } from 'zod'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  version: z.string(),
  ready: z.literal(true),
})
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
