/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * POST /api/daemon/info → DaemonInfoSchema
 */

import { z } from 'zod'

export const DaemonInfoSchema = z.object({
  version: z.string(),
  uptime: z.number().int().nonnegative(),
  pid: z.number().int().positive(),
  nodeVersion: z.string(),
  registeredRuntimes: z.array(z.string()),
  supportedRuntimes: z.array(z.string()),
  opencodeAgentCount: z.number().int().nonnegative(),
  mimoAgentCount: z.number().int().nonnegative().optional(),
  totalAgents: z.number().int().nonnegative(),
  totalProviders: z.number().int().nonnegative(),
})
export type DaemonInfoOut = z.infer<typeof DaemonInfoSchema>
