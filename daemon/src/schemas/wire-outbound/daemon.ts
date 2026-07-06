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
  openCodeServer: z.record(
    z.string(),
    z.object({
      providerCount: z.number().int().nonnegative(),
      running: z.boolean(),
    }),
  ),
  opencodeAgentCount: z.number().int().nonnegative(),
  mimoAgentCount: z.number().int().nonnegative().optional(),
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

// ─── daemon/memory ───────────────────────────────────────────────────

export const DaemonMemorySchema = z.object({
  platform: z.string(),
  daemon: z.object({
    pid: z.number().int().positive(),
    rss_bytes: z.number().int().nonnegative(),
    heap_used: z.number().int().nonnegative(),
    heap_total: z.number().int().nonnegative(),
    external: z.number().int().nonnegative(),
    array_buffers: z.number().int().nonnegative(),
  }),
  system: z.object({
    total_bytes: z.number().int().nonnegative(),
    free_bytes: z.number().int().nonnegative(),
    used_bytes: z.number().int().nonnegative(),
  }),
  sessions: z.array(
    z.object({
      session_id: z.string(),
      task_id: z.string(),
      agent_id: z.string(),
      runtime_type: z.string(),
      workdir: z.string(),
      rss_bytes: z.number().int().nonnegative(),
      process_count: z.number().int().nonnegative(),
      task_title: z.string().optional(),
      agent_display_name: z.string().optional(),
    }),
  ),
  unattributed: z.object({
    rss_bytes: z.number().int().nonnegative(),
    process_count: z.number().int().nonnegative(),
    note: z.string(),
  }),
})
export type DaemonMemoryOut = z.infer<typeof DaemonMemorySchema>
