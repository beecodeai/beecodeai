import { isAbsolute } from 'node:path'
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
const argv = z
  .array(z.string().max(100_000))
  .min(1)
  .max(1_024)
  .superRefine((value, context) => {
    if (value[0]?.length !== 0) return
    context.addIssue({
      code: 'custom',
      path: [0],
      message: 'heavy workload 命令不能为空',
    })
  })
const cwd = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes('\0'), 'cwd 不能包含 NUL')
  .refine(isAbsolute, 'cwd 必须是绝对路径')
const envKey = z
  .string()
  .min(1)
  .refine((value) => !value.includes('=') && !value.includes('\0'), '环境变量名无效')
const envValue = z.string().refine((value) => !value.includes('\0'), '环境变量值不能包含 NUL')
const startSchema = z
  .object({
    name,
    argv,
    cwd,
    env: z.record(envKey, envValue),
  })
  .strict()
const listSchema = z.object({}).strict()
const stopSchema = z.object({ name }).strict()

export interface HeavyOperations {
  start(
    name: string,
    argv: string[],
    cwd: string,
    env: Record<string, string>,
  ): Promise<{ name: string; pid: number; status: 'started' }>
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
      return HeavyStartResultSchema.parse(
        await operations.start(params.name, params.argv, params.cwd, params.env),
      )
    },
    list: async (_ctx, raw) => {
      parseInbound('daemon/heavy/list', listSchema, raw)
      return HeavyListResultSchema.parse({ items: await operations.list() })
    },
    stop: async (_ctx, raw) => {
      const params = parseInbound('daemon/heavy/stop', stopSchema, raw)
      await operations.stop(params.name)
      return HeavyStopResultSchema.parse({ name: params.name, stopped: true })
    },
  }
}
