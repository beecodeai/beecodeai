/**
 * env-config — daemon 可调参数的环境变量读取
 *
 * 提供环境统一管理：DEFAULT_ENV（安全默认值）+ DEPLOY_ENV（当前部署环境）。
 * 所有路径、服务名、DB 名均从 getEnvSuffix() 派生。
 */

import { homedir } from 'node:os'
import { join, normalize } from 'node:path'
import { resolveSelfInvocation } from './services/self-invocation'

// ─── 环境 & 部署配置 ──────────────────────────────────────────────

/** getEnv() 的 fallback，永远 dev（安全默认，永不变） */
const DEFAULT_ENV = 'dev'

/** 当前部署的环境值，切版本改这里 */
export const DEPLOY_ENV = 'v6'

/** 当前部署端口，切版本共存改这里 */
export const DEPLOY_PORT = 9690

/** 开发端口 */
export const DEV_PORT = 9628

/**
 * 检查路径是否为生产数据路径（~/.beecodeai*），排除 workdir 子路径。
 *
 * 生产数据根目录：~/.beecodeai/、~/.beecodeai-v4/、~/.beecodeai-v5/、~/.beecodeai-v6/ 等。
 * workdir 子路径（如 ~/.beecodeai-v4/workdirs/）是 Agent 工作目录，非生产路径。
 */
export function isProductionPath(p: string): boolean {
  return p.startsWith(join(homedir(), '.beecodeai')) && !p.includes('/workdirs/')
}

// ─── 运行时参数 ────────────────────────────────────────────────────

const DEFAULT_IDLE_TIMEOUT_MS = 24 * 60 * 60_000
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000
/**
 * 等待 `InputConsumed` 消费回执的上界。
 *
 * 这是「prompt 已被接受、等 runtime 在真实取队点回执」的上界，不是 turn 时长；
 * 超时说明适配器没有在预期内产出回执（例如 qwencode 某轮不产 `system/init`），
 * 需要显式失败而不是永久挂起。
 */
const DEFAULT_INPUT_CONSUMPTION_TIMEOUT_MS = 120_000

/** 读取整数环境变量；非整数或 < min 时回退 fallback */
function readInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) {
    console.warn(`[env-config] invalid ${name}="${raw}", using default ${fallback}`)
    return fallback
  }
  return n
}

/** 读取浮点环境变量；NaN 或 < min 时回退 fallback */
function readFloat(name: string, fallback: number, min: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (Number.isNaN(n) || n < min) {
    console.warn(`[env-config] invalid ${name}="${raw}", using default ${fallback}`)
    return fallback
  }
  return n
}

// ─── 环境函数 ──────────────────────────────────────────────────────

/** 运行时环境（默认 dev，Secure by Default） */
export function getEnv(): string {
  return (process.env.BEECODEAI_ENV || DEFAULT_ENV).toLowerCase()
}

/** 是否为开发环境 */
export function isDevEnv(): boolean {
  return getEnv() === 'dev'
}

/** Whether the workdir dependency cache is enabled (enabled by default). */
export function isWorkdirCacheEnabled(): boolean {
  const raw = process.env.BEECODEAI_WORKDIR_CACHE_ENABLED?.trim().toLowerCase()
  if (!raw) return true
  if (['0', 'false', 'off', 'no'].includes(raw)) return false
  return true
}

/** 根据 env 值计算后缀：prod → ''，其他 → '-{env}' */
export function getEnvSuffixFor(env: string): string {
  return env === 'prod' ? '' : `-${env}`
}

/** 运行时环境后缀 */
export function getEnvSuffix(): string {
  return getEnvSuffixFor(getEnv())
}

/** 获取 beecodeai 数据目录路径：支持 BEECODEAI_DIR 环境变量覆盖 */
export function getBeecodeaiDir(): string {
  // 支持环境变量覆盖（用于验收测试等场景）
  const envDir = process.env.BEECODEAI_DIR
  if (envDir) return envDir
  if (isDevEnv()) return join(import.meta.dirname, '../../data')
  return join(homedir(), `.beecodeai${getEnvSuffix()}`)
}

// ─── 本机部署（deployment）访问器 ─────────────────────────────────
//
// 一个物理主机可以并存多个「部署」：不同代（v6/v7）或同代不同用途。
// 部署代号是运维/安装层的身份，落到数据根/服务名/端口/二进制路径。
// 运行时数据根仍由 BEECODEAI_ENV 决定；CLI 服务命令的「当前部署」优先
// 从二进制自身路径解析（见 getDeployment）。

/** 保留代号：dev/acceptance 有既有语义；prod 会落回 legacy ~/.beecodeai。 */
export const RESERVED_DEPLOYMENTS = new Set(['dev', 'acceptance', 'prod'])

const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

/** 校验安装时显式给出的部署代号。 */
export function validateDeploymentCode(code: string): string {
  if (!DEPLOYMENT_CODE_PATTERN.test(code)) {
    throw new Error(`invalid deployment code "${code}" (expected ${DEPLOYMENT_CODE_PATTERN})`)
  }
  if (RESERVED_DEPLOYMENTS.has(code)) {
    throw new Error(`reserved deployment code "${code}"`)
  }
  return code
}

/** 部署根目录：~/.beecodeai-<deployment>（prod 无后缀，仅供 legacy 识别）。 */
export function getDeploymentDir(deployment: string, home: string = homedir()): string {
  return join(home, `.beecodeai${getEnvSuffixFor(deployment)}`)
}

/** 部署二进制路径：<deploymentDir>/bin/beecodeai。 */
export function getDeploymentExecutable(deployment: string, home: string = homedir()): string {
  return join(getDeploymentDir(deployment, home), 'bin', 'beecodeai')
}

/**
 * 从二进制绝对路径后缀解析部署代号：`/.beecodeai-<code>/bin/beecodeai`。
 *
 * 只匹配路径后缀，不要求当前 `homedir()`（sudo/跨用户调用也能命中），
 * `<code>` 必须通过部署代号正则；不匹配时返回 undefined
 * （legacy `/usr/local/bin/beecodeai`、开发态等）。
 */
export function deploymentFromExecutable(
  executablePath: string = process.execPath,
): string | undefined {
  const resolved = normalize(executablePath)
  const match = /\/\.beecodeai-([a-z0-9][a-z0-9-]{0,30})\/bin\/beecodeai$/.exec(resolved)
  return match?.[1]
}

/**
 * CLI 服务命令的「当前部署」：优先二进制自身路径（复用
 * `resolveSelfInvocation().executable`，含 `BEECODEAI_SELF_EXECUTABLE` 覆盖），
 * 不匹配时回落**编译期 `DEPLOY_ENV`**。
 *
 * 不回落 `getEnv()`：操作者漏设 `BEECODEAI_ENV` 时 `getEnv()` 会回落 dev，
 * 那会把服务命令指向开发数据根，比串台更危险。
 */
export function getDeployment(executablePath: string = resolveSelfInvocation().executable): string {
  const fromPath = deploymentFromExecutable(executablePath)
  if (fromPath) return fromPath
  return DEPLOY_ENV
}

/** Linux systemd 服务名：beecodeai-daemon[-<deployment>]。 */
export function linuxServiceName(deployment: string): string {
  return `beecodeai-daemon${getEnvSuffixFor(deployment)}`
}

/** macOS LaunchDaemon label：com.beecodeai.daemon.<deployment>。 */
export function macosServiceLabel(deployment: string): string {
  return `com.beecodeai.daemon.${deployment}`
}

/**
 * Daemon 监听端口：显式 BEECODEAI_PORT 优先（安装器对非默认部署强制注入）；
 * 默认部署（getEnv()===DEPLOY_ENV）回落编译期 DEPLOY_PORT；其余回落 PORT/DEV_PORT。
 */
export function resolveListenerPort(): number {
  const explicit = process.env.BEECODEAI_PORT
  if (explicit !== undefined && explicit !== '') {
    const parsed = Number(explicit)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`[env-config] invalid BEECODEAI_PORT="${explicit}"`)
    }
    return parsed
  }
  if (getEnv() === DEPLOY_ENV) return DEPLOY_PORT
  return Number.parseInt(process.env.PORT ?? String(DEV_PORT), 10)
}

/** 附件上传客户端超时；默认 10 分钟。 */
export function getUploadTimeoutMs(): number {
  return readInt('BEECODEAI_UPLOAD_TIMEOUT_MS', DEFAULT_UPLOAD_TIMEOUT_MS, 1)
}

// ─── 会话参数 ──────────────────────────────────────────────────────

/** idle 自动关闭超时（ms）；默认 24h，可为 0（禁用 idle TTL） */
export function getIdleTimeoutMs(): number {
  return readInt('BEECODEAI_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0)
}

/** 等待 InputConsumed 消费回执的上界（ms）；<=0 表示不启用看门狗 */
export function getInputConsumptionTimeoutMs(): number {
  return readInt('BEECODEAI_INPUT_CONSUMPTION_TIMEOUT_MS', DEFAULT_INPUT_CONSUMPTION_TIMEOUT_MS, 0)
}

// ─── 资源限额参数 ────────────────────────────────────────────────

/** daemon 整体 CPU 配额（占总核数百分比）；默认 80% */
export function getDaemonCpuQuotaPercent(): number {
  return readInt('BEECODEAI_DAEMON_CPU_QUOTA_PERCENT', 80, 1)
}

/** daemon 整体内存软线（占物理内存百分比）；默认 70% */
export function getDaemonMemoryHighPercent(): number {
  return readInt('BEECODEAI_DAEMON_MEMORY_HIGH_PERCENT', 70, 1)
}

/** daemon 整体内存硬上限（占物理内存百分比）；默认 80% */
export function getDaemonMemoryMaxPercent(): number {
  return readInt('BEECODEAI_DAEMON_MEMORY_MAX_PERCENT', 80, 1)
}

/** per-session CPU 配额（占 daemon CPU 配额百分比）；默认 50% */
export function getSessionCpuQuotaOfDaemonPercent(): number {
  return readInt('BEECODEAI_SESSION_CPU_QUOTA_PERCENT', 50, 1)
}

/** per-session 内存软线（占 daemon 内存软线百分比）；默认 30% */
export function getSessionMemoryHighOfDaemonPercent(): number {
  return readInt('BEECODEAI_SESSION_MEMORY_HIGH_PERCENT', 30, 1)
}

/** per-session 内存硬上限（占 daemon 内存硬上限百分比）；默认 30% */
export function getSessionMemoryMaxOfDaemonPercent(): number {
  return readInt('BEECODEAI_SESSION_MEMORY_MAX_PERCENT', 30, 1)
}

/** 资源监控采样间隔（ms）；默认 3000ms */
export function getResourceMonitorIntervalMs(): number {
  return readInt('BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS', 3000, 1000)
}

/** CPU 持续满载触发熔断的窗口时间（ms）；默认 15000ms */
export function getCpuSustainedWindowMs(): number {
  return readInt('BEECODEAI_CPU_SUSTAINED_WINDOW_MS', 15000, 1000)
}

/** 熔断 interrupt 后 grace period（ms）；默认 5000ms */
export function getCircuitBreakerGraceMs(): number {
  return readInt('BEECODEAI_CIRCUIT_BREAKER_GRACE_MS', 5000, 1000)
}

/** CPU 限流比例阈值 delta(nr_throttled)/delta(nr_periods)；默认 0.5 */
export function getCpuThrottleRatioThreshold(): number {
  return readFloat('BEECODEAI_CPU_THROTTLE_RATIO_THRESHOLD', 0.5, 0)
}

/** CPU 输出停滞判定阈值（ms）；默认 120000 (2min) */
export function getCpuOutputStallMs(): number {
  return readInt('BEECODEAI_CPU_OUTPUT_STALL_MS', 120000, 1000)
}

/** CPU 高频输出判定阈值 (events/s)；默认 100（保守，待实测校准） */
export function getCpuHighFreqAppendRate(): number {
  return readInt('BEECODEAI_CPU_HIGH_FREQ_APPEND_RATE', 100, 1)
}

// ─── StallDetector 配置 ──────────────────────────────────────────

/** StallDetector 采样间隔 (ms)；默认 30000 */
export function getStallDetectorIntervalMs(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_INTERVAL_MS', 30000, 1000)
}

/** StallDetector turn 最小运行时长 (ms)；默认 600000 (10min) */
export function getStallDetectorMinTurnAgeMs(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_MIN_TURN_AGE_MS', 600000, 1000)
}

/** StallDetector CPU hot 判定阈值 (单核百分比)；默认 80 */
export function getStallDetectorCpuHotPercent(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_CPU_HOT_PERCENT', 80, 1)
}

/** StallDetector spam 输出速率阈值 (events/s)；默认 100 */
export function getStallDetectorSpamRateThreshold(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_SPAM_RATE', 100, 1)
}

/** StallDetector spam-hot 窗口 (ms)；默认 180000 (3min) */
export function getStallDetectorSpamHotWindowMs(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_SPAM_HOT_WINDOW_MS', 180000, 1000)
}

/** StallDetector spam-hot max strikes；默认 2 */
export function getStallDetectorSpamHotMaxStrikes(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_SPAM_HOT_MAX_STRIKES', 2, 1)
}

/** StallDetector spam-hot auto-kill 开关；默认 false */
export function getStallDetectorSpamHotAutoKillEnabled(): boolean {
  return readInt('BEECODEAI_STALL_DETECTOR_SPAM_HOT_AUTO_KILL', 0, 0) === 1
}

/** StallDetector quiet-hot 输出停滞窗口 (ms)；默认 600000 (10min) */
export function getStallDetectorQuietHotOutputStallMs(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_QUIET_HOT_OUTPUT_STALL_MS', 600000, 1000)
}

/** StallDetector quiet-hot max strikes；默认 3 */
export function getStallDetectorQuietHotMaxStrikes(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_QUIET_HOT_MAX_STRIKES', 3, 1)
}

/** StallDetector grace (ms)；默认 30000 */
export function getStallDetectorGraceMs(): number {
  return readInt('BEECODEAI_STALL_DETECTOR_GRACE_MS', 30000, 1000)
}

/** Session close 优雅关闭等待超时 (ms)，超时后强制执行 scope.kill()；默认 3000 */
export function getSessionCloseGraceMs(): number {
  return readInt('BEECODEAI_SESSION_CLOSE_GRACE_MS', 3000, 100)
}

/** Per-session pids 硬上限，默认 1024；可通过 BEECODEAI_CGROUP_PIDS_MAX 覆盖 */
export function getCgroupPidsMax(): number {
  return readInt('BEECODEAI_CGROUP_PIDS_MAX', 1024, 64)
}

/** heavy workload 资源配额占 daemon 配额的百分比；默认 80 */
export function getHeavyQuotaOfDaemonPercent(): number {
  return readInt('BEECODEAI_HEAVY_QUOTA_PERCENT', 80, 1)
}

// ─── 磁盘容量保护 ─────────────────────────────────────────────────

const DEFAULT_DISK_WARNING_PERCENT = 80
const DEFAULT_DISK_BLOCK_PERCENT = 95

/** Task 存储磁盘使用率阈值。无效或顺序错误时回退安全默认值。 */
export function getDiskCapacityThresholds(): {
  warningPercent: number
  blockPercent: number
} {
  const warningPercent = readInt('BEECODEAI_DISK_WARNING_PERCENT', DEFAULT_DISK_WARNING_PERCENT, 0)
  const blockPercent = readInt('BEECODEAI_DISK_BLOCK_PERCENT', DEFAULT_DISK_BLOCK_PERCENT, 1)
  if (warningPercent >= blockPercent || blockPercent > 100) {
    console.warn(
      `[env-config] invalid disk thresholds warning=${warningPercent}, block=${blockPercent}; using defaults`,
    )
    return {
      warningPercent: DEFAULT_DISK_WARNING_PERCENT,
      blockPercent: DEFAULT_DISK_BLOCK_PERCENT,
    }
  }
  return { warningPercent, blockPercent }
}
