/**
 * Wire outbound — daemon/resource 返回值 schema
 *
 * POST /api/daemon/resource → DaemonResourceSchema
 *
 * 命名规范：wire 层面用 snake_case，对齐现有 daemon/memory 的 session 字段风格。
 */

import { z } from 'zod'

const SessionResourceSchema = z.object({
  session_id: z.string(),
  task_id: z.string(),
  agent_id: z.string(),
  runtime_type: z.string(),
  task_title: z.string().nullable(),
  agent_display_name: z.string().nullable(),
  isolation: z.enum(['cgroup', 'noop']),
  cpu: z.object({
    cores: z.number(),
    quota_cores: z.number(),
    throttle_ratio: z.number(),
  }),
  memory: z.object({
    current_bytes: z.number(),
    peak_bytes: z.number(),
    max_bytes: z.number(),
    oom_killed: z.boolean(),
  }),
  io: z.object({
    read_bps: z.number(),
    write_bps: z.number(),
  }),
  pids: z.object({
    current: z.number(),
    max: z.number(),
  }),
  breaker: z.object({
    state: z.enum(['normal', 'interrupted']),
    dimension: z.string().nullable(),
    since: z.number().nullable(),
  }),
})

export const DaemonResourceSchema = z.object({
  isolation: z.enum(['cgroup', 'noop']),
  fallback_reason: z.string().nullable(),
  guard: z.object({
    psi: z.object({
      memory: z.enum(['ok', 'warning', 'critical']),
      io: z.enum(['ok', 'warning', 'critical']),
    }),
    limits: z.object({
      cpu_cores: z.number(),
      memory_high_bytes: z.number(),
      memory_max_bytes: z.number(),
    }),
  }),
  active_session_count: z.number(),
  sessions: z.array(SessionResourceSchema),
})

export type DaemonResourceOut = z.infer<typeof DaemonResourceSchema>
