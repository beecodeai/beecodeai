/**
 * ResourceGuard — cgroup 资源管控框架层类型定义
 *
 * Runtime 通过 RuntimeResourceScope 接口将进程挂入 session cgroup，
 * 不感知 cgroup 路径、文件系统操作细节。
 */

/**
 * 会话级资源管控 scope。
 *
 * Runtime 在 spawn 根进程后调用 attachPid() 将进程树挂入 cgroup。
 * daemon 框架层负责 scope 的创建（ResourceGuard）和销毁（ScopedRuntimeSession）。
 */
export interface RuntimeResourceScope {
  /** 所属 session ID */
  readonly sessionId: string

  /** 将指定 PID 及其后代移入 session cgroup */
  attachPid(pid: number): Promise<void>

  /** 读取资源累计指标（原始累计值，调用方按 delta 计算速率） */
  stats(): Promise<ResourceStats>

  /** 原子杀整个 session cgroup 内的所有进程 */
  kill(): Promise<void>

  /** 等待 cgroup 内进程退出并删除 cgroup 目录 */
  close(): Promise<void>
}

/** 资源累计指标（cgroup 原始值，非速率/百分比） */
export interface ResourceStats {
  /** cpu.stat usage_usec 累计微秒 */
  cpuUsageUsec: number
  /** cpu.stat throttled_usec 累计被限流微秒 */
  cpuThrottledUsec: number
  /** cpu.stat nr_throttled 累计被限流次数 */
  cpuNrThrottled: number
  /** memory.current 当前字节 */
  memoryCurrent: number
  /** memory.peak 历史峰值字节（内核 >= 5.19 支持，否则返回 memory.current） */
  memoryPeak: number
  /** pids.current 当前进程数 */
  pidsCurrent: number
  /** io.stat 多设备汇总 */
  ioStats: IoStatEntry[]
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
  /** 是否支持 cgroup.kill 硬杀 */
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
