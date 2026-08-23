/**
 * ResourceGuard — cgroup 资源管控框架层类型定义
 *
 * daemon 通过 RuntimeResourceScope 将 Worker gate 挂入平台 ownership boundary，
 * Worker 不感知 cgroup/PGID 等平台细节。
 */

/**
 * 会话级资源管控 scope。
 *
 * Worker gate 在 exec 正式 Worker 前请求 daemon 调用 attachPid()。
 * daemon 框架层负责 scope 的创建（ResourceGuard）和销毁（ScopedRuntimeSession）。
 */
export interface RuntimeResourceScope {
  /** 所属 session ID */
  readonly sessionId: number

  /** 将指定 PID 及其后代纳入 session ownership boundary */
  attachPid(pid: number): Promise<void>

  /** 读取资源累计指标（原始累计值，调用方按 delta 计算速率） */
  stats(): Promise<ResourceStats>

  /** 原子杀整个 session ownership boundary 内的所有进程 */
  kill(): Promise<void>

  /** 等待 ownership boundary 内所有进程退出。true 表示 timeout 内已清空。 */
  waitUntilEmpty(timeoutMs: number): Promise<boolean>

  /** 轮询 cgroup.events populated=0 后删除 cgroup 目录。signal 用于 daemon shutdown 时提前退出，不设硬超时确保杀干净 */
  close(signal?: AbortSignal): Promise<void>

  /** 检查 scope 是否仍可用或仍持有活进程，用于幂等复用前的防 stale 检查。 */
  isAlive(): Promise<boolean>

  /** 读取 session cgroup 的 cpu.max，返回 { quota, period, isMax } */
  readCpuMax(): Promise<{ quota: number; period: number; isMax: boolean }>
}

/** session scope 关闭时的资源回收结果。 */
export type ScopeCleanupOutcome = 'drained' | 'hard-kill-succeeded' | 'hard-kill-failed'

/** 资源累计指标（cgroup 原始值，非速率/百分比） */
export interface ResourceStats {
  /** cpu.stat usage_usec 累计微秒 */
  cpuUsageUsec: number
  /** cpu.stat throttled_usec 累计被限流微秒 */
  cpuThrottledUsec: number
  /** cpu.stat nr_throttled 累计被限流次数 */
  cpuNrThrottled: number
  /** cpu.stat user_usec 累计用户态 CPU 微秒 */
  cpuUserUsec: number
  /** cpu.stat system_usec 累计内核态 CPU 微秒 */
  cpuSystemUsec: number
  /** cpu.stat nr_periods 累计调度周期数 */
  cpuNrPeriods: number
  /** memory.current 当前字节 */
  memoryCurrent: number
  /** memory.peak 历史峰值字节（内核 >= 5.19 支持，否则返回 memory.current） */
  memoryPeak: number
  /** memory.stat anon 字节（真实匿名内存，不含 page cache） */
  memoryAnon: number
  /** memory.stat file 字节（page cache，可回收） */
  memoryFile: number
  /** memory.events 计数器 */
  memoryEvents: MemoryEvents
  /** pids.current 当前进程数 */
  pidsCurrent: number
  /** io.stat 多设备汇总 */
  ioStats: IoStatEntry[]
  /** cpu.pressure */
  cpuPressure: PressureData
  /** memory.pressure */
  memoryPressure: PressureData
  /** io.pressure */
  ioPressure: PressureData
}

/** memory.events 计数器 */
export interface MemoryEvents {
  /** 撞 memory.high 软线次数 */
  high: number
  /** 撞 memory.max 硬上限次数 */
  max: number
  /** 触发 OOM 次数 */
  oom: number
  /** OOM kill 次数 */
  oomKill: number
  /** OOM group kill 次数（oom.group=1 时） */
  oomGroupKill: number
}

/** PSI（Pressure Stall Information）数据 */
export interface PressureData {
  some: PressureAvg
  full: PressureAvg
}

/** PSI avg 值 */
export interface PressureAvg {
  avg10: number
  avg60: number
  avg300: number
  /** 累计微秒 */
  total: number
}

/** memory.stat 解析结果 */
export interface MemoryStat {
  anon: number
  file: number
}

/** 单个块设备的 io.stat 指标 */
export interface IoStatEntry {
  /** 设备号 major:minor */
  device: string
  /** 读取字节 */
  rbytes: number
  /** 写入字节 */
  wbytes: number
  /** 读取 IO 次数 */
  rios: number
  /** 写入 IO 次数 */
  wios: number
}

/**
 * Runtime 资源管控能力声明。
 *
 * 新增 Runtime 必须明确声明自己的隔离级别，不能静默漏管。
 */
export interface RuntimeCapabilities {
  /** 进程隔离级别：attach-pid = 可通过 scope.attachPid() 管控；unsupported = 无法管控 */
  processIsolation: 'attach-pid' | 'unsupported'
  /** 是否支持 ownership boundary 整体硬杀 */
  hardKill: boolean
  /** 是否可读取 cpu.stat / io.stat / memory.current */
  resourceStats: boolean
}

/** ResourceGuard 降级原因（单次告警，daemon/info 持续可见） */
export type FallbackReason =
  | 'non-linux'
  | 'cgroup-v1'
  | 'not-delegated'
  | 'controllers-unavailable'
  | 'dev-explicit-disable'
