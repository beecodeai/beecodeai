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
  activity: z.object({
    status: z
      .enum(['preparing', 'opening', 'idle', 'turn-running', 'turn-error', 'closing'])
      .nullable(),
    runtime_output_age_ms: z.number().nullable(),
    turn_age_ms: z.number().nullable(),
    idle_deadline_ms: z.number().nullable(),
  }),
})

const DiskCapacitySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['ok', 'warning', 'critical']),
    path: z.string(),
    total_bytes: z.number(),
    available_bytes: z.number(),
    used_bytes: z.number(),
    warning_percent: z.number(),
    block_percent: z.number(),
    used_percent: z.number(),
  }),
  z.object({
    status: z.literal('unavailable'),
    path: z.string(),
    error: z.string(),
  }),
])

const BtrfsHealthSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['ok', 'warning', 'critical']),
    path: z.string(),
    metadata_runway: z.object({
      chunks: z.number().nonnegative(),
      current_chunks: z.number().nonnegative(),
      expandable_chunks: z.number().int().nonnegative(),
      chunk_size_bytes: z.number().positive(),
      warning_chunks: z.number().positive(),
      critical_chunks: z.number().positive(),
    }),
  }),
  z.object({ status: z.literal('not_btrfs'), path: z.string() }),
  z.object({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
])

const BtrfsSubvolumeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    total: z.number().int().nonnegative(),
    task: z.number().int().nonnegative(),
    nested: z.number().int().nonnegative(),
    expired_closed: z.number().int().nonnegative(),
  }),
  z.object({ status: z.literal('unavailable'), error: z.string() }),
])

const HeavyWorkloadSchema = z.object({
  name: z.string(),
  alive: z.boolean(),
  pids_current: z.number(),
  pids_max: z.number(),
  memory: z.object({
    current_bytes: z.number(),
    peak_bytes: z.number(),
    max_bytes: z.number(),
    oom_killed: z.boolean(),
  }),
  cpu: z.object({
    cores: z.number(),
    throttle_ratio: z.number(),
  }),
  io: z.object({
    read_bps: z.number(),
    write_bps: z.number(),
  }),
})

const ThermalSensorSchema = z.object({
  id: z.string(),
  category: z.enum([
    'cpu',
    'gpu-edge',
    'gpu-hotspot',
    'nvme',
    'memory',
    'ethernet',
    'wifi',
    'board',
    'peripheral',
  ]),
  source: z.enum(['hwmon', 'thermal-zone']),
  driver: z.string(),
  label: z.string(),
  input_millicelsius: z.number().int().nullable(),
  warning_millicelsius: z.number().int().positive(),
  critical_millicelsius: z.number().int().positive(),
  status: z.enum(['normal', 'warning', 'critical', 'unknown']),
  hardware: z.object({
    max_millicelsius: z.number().int().nullable(),
    critical_millicelsius: z.number().int().nullable(),
    alarm: z.boolean().nullable(),
  }),
  error: z.string().nullable(),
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
  disk: DiskCapacitySchema,
  btrfs: z.object({
    health: BtrfsHealthSchema,
    subvolumes: BtrfsSubvolumeSchema,
  }),
  thermal: z.object({
    sensors: z.array(ThermalSensorSchema),
  }),
  active_session_count: z.number(),
  sessions: z.array(SessionResourceSchema),
  heavy_workloads: z.array(HeavyWorkloadSchema),
})

export type DaemonResourceOut = z.infer<typeof DaemonResourceSchema>
export type HeavyWorkloadOut = z.infer<typeof HeavyWorkloadSchema>
