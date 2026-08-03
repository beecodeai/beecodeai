/**
 * Daemon 模块 — daemon 自身能力
 *
 * POST /api/daemon/{action}
 */

import type { HttpClient } from '../http-transport.js'

export interface RuntimeInfo {
  type: string
  name: string
  supportsBuiltinModels: boolean
  registered: boolean
  version?: string
}

export interface DaemonInfo {
  version: string
  uptime: number
  pid: number
  nodeVersion: string
  system: {
    cpuCores: number
    memoryTotalBytes: number
    diskTotalBytes: number | null
  }
  runtimeInfos: RuntimeInfo[]
  totalAgents: number
  totalProviders: number
}

// ── daemon/resource ─────────────────────────────────────────────────
// cgroup 资源管控快照：全局隔离状态 + daemon 级压力/配额 + 各活跃会话资源。
// 派生速率（CPU 核数、IO 速率）由后端 ResourceMonitor 滚动采样算好，前端只展示。

/** daemon 级压力分档（后端把 PSI full avg10 映射为三档） */
export type PsiLevel = 'ok' | 'warning' | 'critical'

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
  input_millicelsius: number | null
  warning_millicelsius: number
  critical_millicelsius: number
  status: 'normal' | 'warning' | 'critical' | 'unknown'
  hardware: {
    max_millicelsius: number | null
    critical_millicelsius: number | null
    alarm: boolean | null
  }
  error: string | null
}

export interface DaemonResourceSession {
  session_id: string
  task_id: string
  agent_id: string
  runtime_type: string
  task_title: string | null
  agent_display_name: string | null
  /** 本会话是否被隔离；noop 时下方指标不可信，前端据此渲染"未隔离"态 */
  isolation: IsolationStatus
  cpu: {
    /** 当前占用核数（后端按采样 delta 算） */
    cores: number
    /** cpu.max 配额核数 */
    quota_cores: number
    /** 限流比例 0..1（delta nr_throttled / nr_periods），>0 表示撞到 CPU 天花板 */
    throttle_ratio: number
  }
  memory: {
    /** memory.current 当前字节 */
    current_bytes: number
    /** memory.peak 历史峰值字节 */
    peak_bytes: number
    /** memory.max 硬上限字节 */
    max_bytes: number
    /** 是否发生过 OOM kill（memory.events.oom_kill > 0） */
    oom_killed: boolean
  }
  io: {
    /** 读速率 字节/秒（后端按采样 delta 算） */
    read_bps: number
    /** 写速率 字节/秒 */
    write_bps: number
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
}

/** Heavy workload 资源状态 */
export interface DaemonResourceHeavy {
  name: string
  alive: boolean
  pids_current: number
  pids_max: number
  memory: {
    current_bytes: number
    peak_bytes: number
    max_bytes: number
    oom_killed: boolean
  }
  cpu: {
    cores: number
    throttle_ratio: number
  }
  io: {
    read_bps: number
    write_bps: number
  }
}

export type DiskCapacity =
  | {
      status: 'ok' | 'warning' | 'critical'
      path: string
      total_bytes: number
      available_bytes: number
      used_bytes: number
      warning_percent: number
      block_percent: number
      used_percent: number
    }
  | { status: 'unavailable'; path: string; error: string }

export type BtrfsHealth =
  | {
      status: 'ok' | 'warning' | 'critical'
      path: string
      metadata_runway: {
        chunks: number
        current_chunks: number
        expandable_chunks: number
        chunk_size_bytes: number
        warning_chunks: number
        critical_chunks: number
      }
    }
  | { status: 'not_btrfs'; path: string }
  | { status: 'unavailable'; path: string; error: string }

export type BtrfsSubvolumes =
  | {
      status: 'ok'
      total: number
      task: number
      nested: number
      expired_closed: number
    }
  | { status: 'unavailable'; error: string }

export interface DaemonResource {
  /** 全局隔离是否生效 */
  isolation: IsolationStatus
  /** noop 时的降级原因（non-linux / cgroup-v1 / not-delegated / ...） */
  fallback_reason: string | null
  guard: {
    /** daemon 子树压力 */
    psi: {
      memory: PsiLevel
      io: PsiLevel
    }
    /** daemon 级资源配额（换算后的绝对值） */
    limits: {
      cpu_cores: number
      memory_high_bytes: number
      memory_max_bytes: number
    }
  }
  disk: DiskCapacity
  btrfs: {
    health: BtrfsHealth
    subvolumes: BtrfsSubvolumes
  }
  thermal: {
    sensors: ThermalSensor[]
  }
  active_session_count: number
  sessions: DaemonResourceSession[]
  /** Heavy workload 资源状态 */
  heavy_workloads: DaemonResourceHeavy[]
}

export class DaemonModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  ping(): Promise<{ pong: true }> {
    return this.#http.post('daemon/ping')
  }

  info(): Promise<DaemonInfo> {
    return this.#http.post('daemon/info')
  }

  /** cgroup 资源管控快照（全局 + 各活跃会话） */
  resource(options: { includeBtrfs?: boolean } = {}): Promise<DaemonResource> {
    return this.#http.post<DaemonResource>('daemon/resource', {
      include_btrfs: options.includeBtrfs ?? false,
    })
  }
}
