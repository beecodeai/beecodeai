/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * POST /api/daemon/info → DaemonInfoSchema
 * POST /api/daemon/restartOpencodeServer → RestartResultSchema
 */

import { z } from 'zod'

export const DaemonInfoSchema = z.object({
  version: z.string(),
  uptime: z.number().int().nonnegative(),
  pid: z.number().int().positive(),
  nodeVersion: z.string(),
  registeredRuntimes: z.array(z.string()),
  supportedRuntimes: z.array(z.string()),
  openCodeServer: z.object({
    initialized: z.boolean(),
    running: z.boolean(),
    providerCount: z.number().int().nonnegative(),
  }),
  opencodeAgentCount: z.number().int().nonnegative(),
  totalAgents: z.number().int().nonnegative(),
  totalProviders: z.number().int().nonnegative(),
})
export type DaemonInfoOut = z.infer<typeof DaemonInfoSchema>

export const RestartResultSchema = z.object({
  ok: z.literal(true),
  providerCount: z.number().int().nonnegative(),
  providerIds: z.array(z.string()),
})
export type RestartResultOut = z.infer<typeof RestartResultSchema>
