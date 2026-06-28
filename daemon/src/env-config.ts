/**
 * env-config — daemon 可调参数的环境变量读取 (v4.2)
 *
 * 提供默认值与基本校验：非法值（非整数 / 越界）会打印警告并回退默认值。
 * 调用方（buffer / registry）在构造时读取，测试通过显式 option 注入覆盖。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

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

/** 获取 beecodeai 数据目录路径 */
export function getBeecodeaiDir(): string {
  return join(homedir(), '.beecodeai-v4')
}
