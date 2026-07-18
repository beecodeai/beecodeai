/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * POST /api/daemon/info → DaemonInfoSchema
 */

import { z } from 'zod'

export const RuntimeInfoSchema = z.object({
  type: z.string(),
  name: z.string(),
  supportsBuiltinModels: z.boolean(),
  registered: z.boolean(),
  version: z.string().optional(),
})
export type RuntimeInfoOut = z.infer<typeof RuntimeInfoSchema>

export const DaemonInfoSchema = z.object({
  version: z.string(),
  uptime: z.number().int().nonnegative(),
  pid: z.number().int().positive(),
  nodeVersion: z.string(),
  system: z.object({
    cpu_cores: z.number().int().positive(),
    memory_total_bytes: z.number().positive(),
    disk_total_bytes: z.number().positive().nullable(),
  }),
  runtimeInfos: z.array(RuntimeInfoSchema),
  totalAgents: z.number().int().nonnegative(),
  totalProviders: z.number().int().nonnegative(),
})
export type DaemonInfoOut = z.infer<typeof DaemonInfoSchema>
