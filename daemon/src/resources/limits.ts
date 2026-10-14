/**
 * resources/limits — daemon 资源与监控的固定参数
 *
 * 这些值原为 BEECODEAI_* 环境变量，但生产、脚本与测试从不设置，全部走默认，
 * 属于"看起来可调、实际没人调"的假接口。固化到代码，保留原默认值（行为不变）。
 * 需要调整时必须改这里并升级，不再通过环境变量。
 */

// ─── daemon / session 资源配额 ─────────────────────────────────────

/** daemon 整体 CPU 配额（占物理核数百分比） */
export const DAEMON_CPU_QUOTA_PERCENT = 80
/** daemon 内存软线（占物理内存百分比），超过后回收 page cache */
export const DAEMON_MEMORY_HIGH_PERCENT = 70
/** daemon 内存硬上限（占物理内存百分比），超过触发 OOM */
export const DAEMON_MEMORY_MAX_PERCENT = 80
/** 单会话 CPU 配额（占 daemon CPU 配额百分比） */
export const SESSION_CPU_QUOTA_PERCENT = 50
/** 单会话内存软线（占 daemon 内存软线百分比） */
export const SESSION_MEMORY_HIGH_PERCENT = 30
/** 单会话内存硬上限（占 daemon 内存硬上限百分比） */
export const SESSION_MEMORY_MAX_PERCENT = 30
/** per-session pids 硬上限（防 fork 炸弹）；cgroup 与熔断基准共用 */
export const CGROUP_PIDS_MAX = 1024
/** heavy workload 资源配额（占 daemon 配额百分比） */
export const HEAVY_QUOTA_PERCENT = 80

// ─── 监控时间参数 ──────────────────────────────────────────────────

/** 过期任务根清理扫描间隔 */
export const DAEMON_TASK_SWEEP_INTERVAL_MS = 5 * 60_000
/** 资源熔断采样间隔 */
export const RESOURCE_MONITOR_INTERVAL_MS = 5000
/** CPU 持续满载触发熔断的窗口时间 */
export const CPU_SUSTAINED_WINDOW_MS = 15_000
/** 熔断 interrupt 后 grace period */
export const CIRCUIT_BREAKER_GRACE_MS = 5000
/** CPU 限流比例阈值 delta(nr_throttled)/delta(nr_periods) */
export const CPU_THROTTLE_RATIO_THRESHOLD = 0.5
/** CPU 输出停滞判定阈值 */
export const CPU_OUTPUT_STALL_MS = 120_000
/** CPU 高频输出判定阈值 (events/s) */
export const CPU_HIGH_FREQ_APPEND_RATE = 100
