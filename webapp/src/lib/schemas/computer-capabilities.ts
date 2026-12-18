import { z } from 'zod'

export const EngineCredentialSchema = z.object({
  state: z.enum(['configured', 'logged-in', 'none']),
  origin: z.enum(['config', 'login', 'none']),
  modelId: z.string().nullable(),
  modelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
    .nullable(),
  baseUrl: z.string().nullable(),
  canFetchKey: z.boolean(),
})
export type EngineCredential = z.infer<typeof EngineCredentialSchema>

export const RuntimeInfoSchema = z.object({
  type: z.string(),
  supportsBuiltinModels: z.boolean(),
  included: z.boolean(),
  execution: z.enum(['embedded', 'externalProduct']),
  deliveryLevel: z.enum(['required', 'bestEffort']),
  registered: z.boolean(),
  availability: z.enum(['available', 'unavailable']),
  /** 本机平台能否运行该引擎；老 daemon 不带 → 交给现状逻辑判断。 */
  supported: z.boolean().optional(),
  installable: z.boolean(),
  installing: z.boolean(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorDetail: z.string().optional(),
  unavailableReason: z.string().optional(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  /** 已装版本高于云端适配上限；latestVersion 是可装回的目标版本。 */
  compatOutOfRange: z.boolean().optional(),
  blockedByDependency: z.literal('git-for-windows').optional(),
  credential: EngineCredentialSchema.nullable().optional(),
  /** 只在详情页（view=manage）出现；老 daemon 不带 → 不渲染账号行。 */
  login: z
    .object({
      state: z.enum(['logged-in', 'none']),
      accountName: z.string().nullable(),
    })
    .optional(),
})
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>

export const SystemDependencyInfoSchema = z.object({
  id: z.literal('git-for-windows'),
  status: z.enum(['ready', 'missing', 'installing', 'error']),
  installable: z.boolean(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
})
export type SystemDependencyInfo = z.infer<typeof SystemDependencyInfoSchema>

// ── daemon/resource ─────────────────────────────────────────────────
// cgroup 资源管控快照：全局隔离状态 + daemon 级压力/配额 + 各活跃会话资源。
// 派生速率（CPU 核数、IO 速率）由后端 ResourceMonitor 滚动采样算好，前端只展示。

/** daemon 级压力分档（后端把 PSI full avg10 映射为三档） */
export type PsiLevel = 'ok' | 'warning' | 'critical' | 'unavailable'

/** 隔离状态：cgroup=精确隔离生效，noop=降级（无法按会话统计/限制/精准释放） */
export type IsolationStatus = 'cgroup' | 'noop'

/** 会话熔断状态：normal=正常，interrupted=正被系统压制（interrupt/grace 中） */
export type BreakerState = 'normal' | 'interrupted'

export type ThermalCategory =
  | 'cpu'
  | 'gpu-edge'
  | 'gpu-hotspot'
  | 'nvme'
  | 'memory'
  | 'ethernet'
  | 'wifi'
  | 'board'
  | 'peripheral'

export interface ThermalSensor {
  id: string
  category: ThermalCategory
  source: 'hwmon' | 'thermal-zone'
  driver: string
  label: string
  inputMillicelsius: number | null
  warningMillicelsius: number
  criticalMillicelsius: number
  status: 'normal' | 'warning' | 'critical' | 'unknown'
  hardware: {
    maxMillicelsius: number | null
    criticalMillicelsius: number | null
    alarm: boolean | null
  }
  error: string | null
}

export interface DaemonResourceSession {
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: string
  taskTitle: string | null
  agentName: string | null
  /** 本会话是否被隔离；noop 时下方指标不可信，前端据此渲染"未隔离"态 */
  isolation: IsolationStatus
  cpu: {
    /** 当前占用核数（后端按采样 delta 算） */
    cores: number
    /** cpu.max 配额核数 */
    quotaCores: number
    /** 限流比例 0..1（delta nr_throttled / nr_periods），>0 表示撞到 CPU 天花板 */
    throttleRatio: number
  }
  memory: {
    /** memory.current 当前字节 */
    currentBytes: number
    /** memory.peak 历史峰值字节 */
    peakBytes: number
    /** memory.max 硬上限字节 */
    maxBytes: number
    /** 是否发生过 OOM kill（memory.events.oom_kill > 0） */
    oomKilled: boolean
  }
  io: {
    /** 读速率 字节/秒（后端按采样 delta 算） */
    readBps: number
    /** 写速率 字节/秒 */
    writeBps: number
  }
  pids: {
    current: number
    max: number
  }
  breaker: {
    state: BreakerState
    /** 触发维度（cpu/memory/io/pids/progress...），后端为可扩展字符串 */
    dimension: string | null
    since: number | null
  }
  activity: {
    status:
      | 'preparing'
      | 'opening'
      | 'idle'
      | 'turn_running'
      | 'turn_error'
      | 'background_running'
      | 'closing'
      | null
    runtimeOutputAgeMs: number | null
    turnAgeMs: number | null
    idleDeadlineMs: number | null
  }
}

/** Heavy workload 资源状态 */
export interface DaemonResourceHeavy {
  name: string
  alive: boolean
  pidsCurrent: number
  pidsMax: number
  memory: {
    currentBytes: number
    peakBytes: number
    maxBytes: number
    oomKilled: boolean
  }
  cpu: {
    cores: number
    throttleRatio: number
  }
  io: {
    readBps: number
    writeBps: number
  }
}

export type DiskCapacity =
  | {
      status: 'ok' | 'warning' | 'critical'
      path: string
      totalBytes: number
      availableBytes: number
      usedBytes: number
      warningPercent: number
      blockPercent: number
      usedPercent: number
    }
  | { status: 'unavailable'; path: string; error: string }

export type BtrfsHealth =
  | {
      status: 'ok' | 'warning' | 'critical'
      path: string
      metadataRunway: {
        chunks: number
        currentChunks: number
        expandableChunks: number
        chunkSizeBytes: number
        warningChunks: number
        criticalChunks: number
      }
    }
  | { status: 'not_btrfs'; path: string; filesystemType?: string }
  | { status: 'unavailable'; path: string; error: string }

/** 任务目录清理观测；旧 Daemon 缺省该字段 */
export interface TaskCleanup {
  status: 'ok' | 'blocked' | 'unavailable'
  pendingCount: number
  oldestPendingAgeMs: number | null
  lastRunAt: number | null
  lastSuccessAt: number | null
  reasonCode: string | null
  reasonMessage: string | null
}

export interface DaemonResource {
  /** 全局隔离是否生效 */
  isolation: IsolationStatus
  /** noop 时的降级原因（non-linux / cgroup-v1 / not-delegated / ...） */
  fallbackReason: string | null
  /** 整机内存占用（跨平台）；旧 Daemon / 采集失败时缺省 */
  systemMemory?: { totalBytes: number; availableBytes: number; usedPercent: number }
  /** 宿主 CPU 使用率（cores 复用系统核数）；旧 Daemon 缺省 */
  systemCpu?: { cores: number; usedPercent: number }
  guard: {
    /** daemon 子树压力 */
    psi: {
      memory: PsiLevel
      io: PsiLevel
    }
    /** daemon 级资源配额（换算后的绝对值） */
    limits: {
      cpuCores: number
      memoryHighBytes: number
      memoryMaxBytes: number
    }
  }
  disk: DiskCapacity
  btrfs: {
    health: BtrfsHealth
  }
  thermal: {
    sensors: ThermalSensor[]
  }
  activeSessionCount: number
  sessions: DaemonResourceSession[]
  /** Heavy workload 资源状态 */
  heavyWorkloads: DaemonResourceHeavy[]
  /** 任务目录清理观测；旧 Daemon 缺省 */
  taskCleanup?: TaskCleanup
}

export const DaemonResourceSchema: z.ZodType<DaemonResource> = z.object({
  isolation: z.enum(['cgroup', 'noop']),
  fallbackReason: z.string().nullable(),
  systemMemory: z
    .object({
      totalBytes: z.number(),
      availableBytes: z.number(),
      usedPercent: z.number(),
    })
    .optional(),
  systemCpu: z
    .object({
      cores: z.number(),
      usedPercent: z.number(),
    })
    .optional(),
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
  disk: z.union([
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
    z.object({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
  ]),
  btrfs: z.object({
    health: z.union([
      z.object({
        status: z.enum(['ok', 'warning', 'critical']),
        path: z.string(),
        metadataRunway: z.object({
          chunks: z.number(),
          currentChunks: z.number(),
          expandableChunks: z.number(),
          chunkSizeBytes: z.number(),
          warningChunks: z.number(),
          criticalChunks: z.number(),
        }),
      }),
      z.object({
        status: z.literal('not_btrfs'),
        path: z.string(),
        filesystemType: z.string().optional(),
      }),
      z.object({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
    ]),
  }),
  thermal: z.object({
    sensors: z.array(
      z.object({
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
        inputMillicelsius: z.number().nullable(),
        warningMillicelsius: z.number(),
        criticalMillicelsius: z.number(),
        status: z.enum(['normal', 'warning', 'critical', 'unknown']),
        hardware: z.object({
          maxMillicelsius: z.number().nullable(),
          criticalMillicelsius: z.number().nullable(),
          alarm: z.boolean().nullable(),
        }),
        error: z.string().nullable(),
      }),
    ),
  }),
  activeSessionCount: z.number(),
  sessions: z.array(
    z.object({
      sessionId: z.number().int().positive().safe(),
      taskId: z.number().int().positive(),
      agentId: z.number().int().positive().safe(),
      runtimeType: z.string(),
      taskTitle: z.string().nullable(),
      agentName: z.string().nullable(),
      isolation: z.enum(['cgroup', 'noop']),
      cpu: z.object({ cores: z.number(), quotaCores: z.number(), throttleRatio: z.number() }),
      memory: z.object({
        currentBytes: z.number(),
        peakBytes: z.number(),
        maxBytes: z.number(),
        oomKilled: z.boolean(),
      }),
      io: z.object({ readBps: z.number(), writeBps: z.number() }),
      pids: z.object({ current: z.number(), max: z.number() }),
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
    }),
  ),
  heavyWorkloads: z.array(
    z.object({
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
      cpu: z.object({ cores: z.number(), throttleRatio: z.number() }),
      io: z.object({ readBps: z.number(), writeBps: z.number() }),
    }),
  ),
  taskCleanup: z
    .object({
      status: z.enum(['ok', 'blocked', 'unavailable']),
      pendingCount: z.number(),
      oldestPendingAgeMs: z.number().nullable(),
      lastRunAt: z.number().nullable(),
      lastSuccessAt: z.number().nullable(),
      reasonCode: z.string().nullable(),
      reasonMessage: z.string().nullable(),
    })
    .optional(),
})
