/**
 * Performance Profiler — React 组件性能收集工具
 *
 * 用于收集组件的 re-render 次数和渲染时间，
 * 支持 React Compiler 开启/关闭的性能对比。
 */

import { Profiler, type ProfilerOnRenderCallback } from 'react'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface RenderRecord {
  id: string
  phase: 'mount' | 'update' | 'nested-update'
  actualDuration: number
  baseDuration: number
  startTime: number
  commitTime: number
}

export interface PerformanceStats {
  totalRenders: number
  mountCount: number
  updateCount: number
  nestedUpdateCount: number
  totalActualDuration: number
  totalBaseDuration: number
  averageActualDuration: number
  averageBaseDuration: number
  renders: RenderRecord[]
}

export interface PerformanceReport {
  [componentId: string]: PerformanceStats
}

// ---------------------------------------------------------------------------
// 性能数据收集器
// ---------------------------------------------------------------------------

export class PerformanceCollector {
  private records: Map<string, RenderRecord[]> = new Map()
  private listeners: Set<(report: PerformanceReport) => void> = new Set()

  onRender: ProfilerOnRenderCallback = (
    id,
    phase,
    actualDuration,
    baseDuration,
    startTime,
    commitTime,
  ) => {
    const record: RenderRecord = {
      id,
      phase,
      actualDuration,
      baseDuration,
      startTime,
      commitTime,
    }

    const existing = this.records.get(id) ?? []
    existing.push(record)
    this.records.set(id, existing)

    // 通知监听器
    this.notifyListeners()
  }

  getReport(): PerformanceReport {
    const report: PerformanceReport = {}

    for (const [id, records] of this.records.entries()) {
      const mountCount = records.filter((r) => r.phase === 'mount').length
      const updateCount = records.filter((r) => r.phase === 'update').length
      const nestedUpdateCount = records.filter((r) => r.phase === 'nested-update').length
      const totalActualDuration = records.reduce((sum, r) => sum + r.actualDuration, 0)
      const totalBaseDuration = records.reduce((sum, r) => sum + r.baseDuration, 0)

      report[id] = {
        totalRenders: records.length,
        mountCount,
        updateCount,
        nestedUpdateCount,
        totalActualDuration,
        totalBaseDuration,
        averageActualDuration: records.length > 0 ? totalActualDuration / records.length : 0,
        averageBaseDuration: records.length > 0 ? totalBaseDuration / records.length : 0,
        renders: records,
      }
    }

    return report
  }

  getComponentStats(id: string): PerformanceStats | null {
    const records = this.records.get(id)
    if (!records) return null

    const mountCount = records.filter((r) => r.phase === 'mount').length
    const updateCount = records.filter((r) => r.phase === 'update').length
    const nestedUpdateCount = records.filter((r) => r.phase === 'nested-update').length
    const totalActualDuration = records.reduce((sum, r) => sum + r.actualDuration, 0)
    const totalBaseDuration = records.reduce((sum, r) => sum + r.baseDuration, 0)

    return {
      totalRenders: records.length,
      mountCount,
      updateCount,
      nestedUpdateCount,
      totalActualDuration,
      totalBaseDuration,
      averageActualDuration: records.length > 0 ? totalActualDuration / records.length : 0,
      averageBaseDuration: records.length > 0 ? totalBaseDuration / records.length : 0,
      renders: records,
    }
  }

  clear(id?: string) {
    if (id) {
      this.records.delete(id)
    } else {
      this.records.clear()
    }
    this.notifyListeners()
  }

  subscribe(listener: (report: PerformanceReport) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notifyListeners() {
    const report = this.getReport()
    for (const listener of this.listeners) {
      listener(report)
    }
  }
}

// ---------------------------------------------------------------------------
// 全局收集器实例
// ---------------------------------------------------------------------------

export const performanceCollector = new PerformanceCollector()

// ---------------------------------------------------------------------------
// Profiler 包装组件
// ---------------------------------------------------------------------------

interface PerformanceProfilerProps {
  id: string
  children: React.ReactNode
  enabled?: boolean
}

export function PerformanceProfiler({ id, children, enabled = true }: PerformanceProfilerProps) {
  const onRender = (
    profilerId: string,
    phase: 'mount' | 'update' | 'nested-update',
    actualDuration: number,
    baseDuration: number,
    startTime: number,
    commitTime: number,
  ) => {
    if (enabled) {
      performanceCollector.onRender(
        profilerId,
        phase,
        actualDuration,
        baseDuration,
        startTime,
        commitTime,
      )
    }
  }

  return (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  )
}

// ---------------------------------------------------------------------------
// Hook: 获取组件性能统计
// ---------------------------------------------------------------------------

export function usePerformanceStats(componentId: string) {
  const getStats = () => performanceCollector.getComponentStats(componentId)
  const clearStats = () => performanceCollector.clear(componentId)

  return { getStats, clearStats }
}

// ---------------------------------------------------------------------------
// 性能对比工具
// ---------------------------------------------------------------------------

export interface ComparisonResult {
  componentId: string
  baseline: PerformanceStats | null
  current: PerformanceStats | null
  renderCountDiff: number
  renderCountDiffPercent: number
  averageDurationDiff: number
  averageDurationDiffPercent: number
}

export function comparePerformance(
  baselineReport: PerformanceReport,
  currentReport: PerformanceReport,
): ComparisonResult[] {
  const results: ComparisonResult[] = []
  const allIds = new Set([...Object.keys(baselineReport), ...Object.keys(currentReport)])

  for (const id of allIds) {
    const baseline = baselineReport[id] ?? null
    const current = currentReport[id] ?? null

    const baselineRenders = baseline?.totalRenders ?? 0
    const currentRenders = current?.totalRenders ?? 0
    const renderCountDiff = currentRenders - baselineRenders
    const renderCountDiffPercent =
      baselineRenders > 0 ? (renderCountDiff / baselineRenders) * 100 : 0

    const baselineAvgDuration = baseline?.averageActualDuration ?? 0
    const currentAvgDuration = current?.averageActualDuration ?? 0
    const averageDurationDiff = currentAvgDuration - baselineAvgDuration
    const averageDurationDiffPercent =
      baselineAvgDuration > 0 ? (averageDurationDiff / baselineAvgDuration) * 100 : 0

    results.push({
      componentId: id,
      baseline,
      current,
      renderCountDiff,
      renderCountDiffPercent,
      averageDurationDiff,
      averageDurationDiffPercent,
    })
  }

  return results.sort(
    (a, b) => Math.abs(b.renderCountDiffPercent) - Math.abs(a.renderCountDiffPercent),
  )
}
