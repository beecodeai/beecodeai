/**
 * 资源采集/计量原语
 *
 * 从 cgroup 原始计数与 PSI 文件得到监控用的数值：
 * - CPU 占用百分比、CPU 限流比（delta 计算，纯函数）
 * - sessions 子树 memory.pressure / io.pressure 的读取与解析
 *
 * 只依赖 cgroup 文件格式，不感知 session、不持有监控状态。
 */

import { readFile } from 'node:fs/promises'
import type { IoPsiReadResult, PsiReadResult, SamplePoint } from './resource-monitor-types'

// ─── delta 计量（纯函数） ────────────────────────────────────

export function computeCpuPercent(prev: SamplePoint, curr: SamplePoint): number {
  const deltaWallUs = (curr.timestamp - prev.timestamp) * 1000
  if (deltaWallUs <= 0) return 0
  const deltaCpuUs = curr.stats.cpuUsageUsec - prev.stats.cpuUsageUsec
  return (deltaCpuUs / deltaWallUs) * 100
}

/** 计算限流比例 delta(nr_throttled) / delta(nr_periods) */
export function computeThrottleRatio(prev: SamplePoint, curr: SamplePoint): number {
  const deltaPeriods = curr.stats.cpuNrPeriods - prev.stats.cpuNrPeriods
  if (deltaPeriods <= 0) return 0
  const deltaThrottled = curr.stats.cpuNrThrottled - prev.stats.cpuNrThrottled
  return deltaThrottled / deltaPeriods
}

// ─── sessions 聚合 PSI 采样 ────────────────────────────────────────

export async function readSessionsMemoryPressure(
  sessionsCgroupPath: string,
): Promise<PsiReadResult> {
  if (!sessionsCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'sessionsCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${sessionsCgroupPath}/memory.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    if (!match) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'missing full avg10 in memory.pressure' },
      }
    }
    const value = parseFloat(match[1])
    if (Number.isNaN(value)) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'full avg10 is NaN in memory.pressure' },
      }
    }
    return { ok: true, value }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    const message = (err as Error).message ?? String(err)
    return { ok: false, error: { code, message } }
  }
}

export async function readSessionsIoPressure(sessionsCgroupPath: string): Promise<IoPsiReadResult> {
  if (!sessionsCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'sessionsCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${sessionsCgroupPath}/io.pressure`, 'utf-8')
    const someMatch = content.match(/some avg10=(\d+(?:\.\d+)?)/)
    const fullMatch = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    if (!someMatch || !fullMatch) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'missing some/full avg10 in io.pressure' },
      }
    }
    const some = parseFloat(someMatch[1])
    const full = parseFloat(fullMatch[1])
    if (Number.isNaN(some) || Number.isNaN(full)) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'some/full avg10 is NaN in io.pressure' },
      }
    }
    return { ok: true, some, full }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    const message = (err as Error).message ?? String(err)
    return { ok: false, error: { code, message } }
  }
}
