/**
 * env-config — daemon 可调参数的环境变量读取
 *
 * 提供环境统一管理：DEFAULT_ENV（安全默认值）+ DEPLOY_ENV（当前部署环境）。
 * 所有路径、服务名、DB 名均从 getEnvSuffix() 派生。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

// ─── 环境 & 部署配置 ──────────────────────────────────────────────

/** getEnv() 的 fallback，永远 dev（安全默认，永不变） */
const DEFAULT_ENV = 'dev'

/** 当前部署的环境值，切版本改这里 */
export const DEPLOY_ENV = 'v4'

/** 当前部署端口，切版本共存改这里 */
export const DEPLOY_PORT = 9688

/** 开发端口 */
export const DEV_PORT = 9628

// ─── 运行时参数 ────────────────────────────────────────────────────

const DEFAULT_KEEP_RECENT_TURNS = 2
const DEFAULT_IDLE_TIMEOUT_MS = 24 * 60 * 60_000
const DEFAULT_RECURRING_SCHEDULER_INTERVAL_MS = 30_000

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

// ─── 环境函数 ──────────────────────────────────────────────────────

/** 运行时环境（默认 dev，Secure by Default） */
export function getEnv(): string {
  return (process.env.BEECODEAI_ENV || DEFAULT_ENV).toLowerCase()
}

/** 是否为开发环境 */
export function isDevEnv(): boolean {
  return getEnv() === 'dev'
}

/** 根据 env 值计算后缀：prod → ''，其他 → '-{env}' */
export function getEnvSuffixFor(env: string): string {
  return env === 'prod' ? '' : `-${env}`
}

/** 运行时环境后缀 */
export function getEnvSuffix(): string {
  return getEnvSuffixFor(getEnv())
}

/** 获取 beecodeai 数据目录路径：dev → 项目本地 data/，其他 → ~/.beecodeai{suffix} */
export function getBeecodeaiDir(): string {
  if (isDevEnv()) return join(import.meta.dirname, '../../data')
  return join(homedir(), `.beecodeai${getEnvSuffix()}`)
}

// ─── 会话参数 ──────────────────────────────────────────────────────

/** buffer 保留最近 N 个 turn；默认 2，必须 >= 1 */
export function getKeepRecentTurns(): number {
  return readInt('BEECODEAI_KEEP_RECENT_TURNS', DEFAULT_KEEP_RECENT_TURNS, 1)
}

/** idle 自动关闭超时（ms）；默认 24h，可为 0（禁用 idle TTL） */
export function getIdleTimeoutMs(): number {
  return readInt('BEECODEAI_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0)
}

/**
 * 是否启用重复任务调度器。
 *
 * 默认关闭（值未设置或非 '1'/'true' 时返回 false）。
 * 等功能稳定后再通过环境变量开启。
 */
export function isRecurringSchedulerEnabled(): boolean {
  const raw = process.env.BEECODEAI_RECURRING_SCHEDULER_ENABLED
  return raw === '1' || raw === 'true'
}

/** 调度器扫描间隔（ms）；默认 30 秒，最小 1 */
export function getRecurringSchedulerIntervalMs(): number {
  return readInt(
    'BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS',
    DEFAULT_RECURRING_SCHEDULER_INTERVAL_MS,
    1,
  )
}
