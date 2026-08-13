import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { HeavyWorkloadStats } from '../resources/heavy-stats'
import type { RpcHandler } from '../rpc'
import {
  HeavyListResultSchema,
  HeavyStartResultSchema,
  HeavyStopResultSchema,
} from '../schemas/wire-outbound/heavy'
import { HEAVY_NAME_RE } from '../services/heavy-name'

const name = z.string().regex(HEAVY_NAME_RE, 'heavy workload 名称格式无效')
const startSchema = z
  .object({
    name,
    argv: z.array(z.string().min(1).max(100_000)).min(1).max(1_024),
  })
  .strict()
const listSchema = z.object({}).strict()
const stopSchema = z.object({ name }).strict()

export interface HeavyOperations {
  start(name: string, argv: string[]): Promise<{ name: string; pid: number; status: 'started' }>
  list(): Promise<HeavyWorkloadStats[]>
  stop(name: string): Promise<void>
}

export function createHeavyHandlers(operations: HeavyOperations): {
  start: RpcHandler
  list: RpcHandler
  stop: RpcHandler
} {
  return {
    start: async (_ctx, raw) => {
      const params = parseInbound('daemon/heavy/start', startSchema, raw)
      return HeavyStartResultSchema.parse(await operations.start(params.name, params.argv))
    },
    list: async (_ctx, raw) => {
      parseInbound('daemon/heavy/list', listSchema, raw)
      return HeavyListResultSchema.parse({ workloads: await operations.list() })
    },
    stop: async (_ctx, raw) => {
      const params = parseInbound('daemon/heavy/stop', stopSchema, raw)
      await operations.stop(params.name)
      return HeavyStopResultSchema.parse({ name: params.name, stopped: true })
    },
  }
}
