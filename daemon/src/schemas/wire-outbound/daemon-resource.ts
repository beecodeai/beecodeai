/**
 * Wire outbound — daemon/resource 返回值 schema
 *
 * POST /api/daemon/resource → DaemonResourceSchema
 *
 * 命名规范：BeeCodeAI-owned wire key 使用 camelCase。
 */

import { z } from 'zod'

const SessionResourceSchema = z.object({
  sessionId: z.number().int().positive().safe(),
  taskId: z.number().int().positive(),
  agentId: z.number().int().positive().safe(),
  runtimeType: z.string(),
  taskTitle: z.string().nullable(),
  agentName: z.string().nullable(),
  isolation: z.enum(['cgroup', 'noop']),
  cpu: z.object({
    cores: z.number(),
    quotaCores: z.number(),
    throttleRatio: z.number(),
  }),
  memory: z.object({
    currentBytes: z.number(),
    peakBytes: z.number(),
    maxBytes: z.number(),
    oomKilled: z.boolean(),
  }),
  io: z.object({
    readBps: z.number(),
    writeBps: z.number(),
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
      .enum([
        'preparing',
        'opening',
        'idle',
        'turn_running',
        'turn_error',
        'background_running',
        'closing',
      ])
      .nullable(),
    runtimeOutputAgeMs: z.number().nullable(),
    turnAgeMs: z.number().nullable(),
    idleDeadlineMs: z.number().nullable(),
  }),
})

const DiskCapacitySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['ok', 'warning', 'critical']),
    path: z.string(),
    totalBytes: z.number(),
    availableBytes: z.number(),
    usedBytes: z.number(),
    warningPercent: z.number(),
    blockPercent: z.number(),
    usedPercent: z.number(),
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
    metadataRunway: z.object({
      chunks: z.number().nonnegative(),
      currentChunks: z.number().nonnegative(),
      expandableChunks: z.number().int().nonnegative(),
      chunkSizeBytes: z.number().positive(),
      warningChunks: z.number().positive(),
      criticalChunks: z.number().positive(),
    }),
  }),
  z.object({ status: z.literal('not_btrfs'), path: z.string(), filesystemType: z.string() }),
  z.object({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
])

const HeavyWorkloadSchema = z.object({
  name: z.string(),
  alive: z.boolean(),
  pidsCurrent: z.number(),
  pidsMax: z.number(),
  memory: z.object({
    currentBytes: z.number(),
    peakBytes: z.number(),
    maxBytes: z.number(),
    oomKilled: z.boolean(),
  }),
  cpu: z.object({
    cores: z.number(),
    throttleRatio: z.number(),
  }),
  io: z.object({
    readBps: z.number(),
    writeBps: z.number(),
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
  inputMillicelsius: z.number().int().nullable(),
  warningMillicelsius: z.number().int().positive(),
  criticalMillicelsius: z.number().int().positive(),
  status: z.enum(['normal', 'warning', 'critical', 'unknown']),
  hardware: z.object({
    maxMillicelsius: z.number().int().nullable(),
    criticalMillicelsius: z.number().int().nullable(),
    alarm: z.boolean().nullable(),
  }),
  error: z.string().nullable(),
})

const SystemMemorySchema = z.object({
  totalBytes: z.number().int().nonnegative(),
  availableBytes: z.number().int().nonnegative(),
  usedPercent: z.number().min(0).max(100),
})

const SystemCpuSchema = z.object({
  cores: z.number().int().positive(),
  usedPercent: z.number().min(0).max(100),
})

const TaskCleanupSchema = z.object({
  status: z.enum(['ok', 'blocked', 'unavailable']),
  pendingCount: z.number().int().nonnegative(),
  oldestPendingAgeMs: z.number().int().nonnegative().nullable(),
  lastRunAt: z.number().int().nonnegative().nullable(),
  lastSuccessAt: z.number().int().nonnegative().nullable(),
  reasonCode: z.string().nullable(),
  reasonMessage: z.string().nullable(),
})

export const DaemonResourceSchema = z.object({
  isolation: z.enum(['cgroup', 'noop']),
  fallbackReason: z.string().nullable(),
  /** 整机内存；读不到时缺省该字段（不产出 0/0 或 NaN，也不整体报错） */
  systemMemory: SystemMemorySchema.optional(),
  /** 宿主 CPU 使用率；cores 复用 getSystemInfo，仅补 usedPercent */
  systemCpu: SystemCpuSchema.optional(),
  guard: z.object({
    psi: z.object({
      memory: z.enum(['ok', 'warning', 'critical', 'unavailable']),
      io: z.enum(['ok', 'warning', 'critical', 'unavailable']),
    }),
    limits: z.object({
      cpuCores: z.number(),
      memoryHighBytes: z.number(),
      memoryMaxBytes: z.number(),
    }),
  }),
  disk: DiskCapacitySchema,
  btrfs: z.object({
    health: BtrfsHealthSchema,
  }),
  thermal: z.object({
    sensors: z.array(ThermalSensorSchema),
  }),
  activeSessionCount: z.number(),
  sessions: z.array(SessionResourceSchema),
  heavyWorkloads: z.array(HeavyWorkloadSchema),
  /** 任务目录清理观测；老 Daemon 缺省该字段 */
  taskCleanup: TaskCleanupSchema.optional(),
})

export type DaemonResourceOut = z.infer<typeof DaemonResourceSchema>
export type HeavyWorkloadOut = z.infer<typeof HeavyWorkloadSchema>
export type TaskCleanupOut = z.infer<typeof TaskCleanupSchema>
