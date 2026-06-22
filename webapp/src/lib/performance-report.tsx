/**
 * Performance Report — 性能数据展示组件
 *
 * 在开发模式下展示组件的 re-render 次数和渲染时间，
 * 支持性能数据对比和导出。
 */

import { useEffect, useState } from 'react'
import {
  type ComparisonResult,
  comparePerformance,
  type PerformanceReport as PerformanceReportData,
  type PerformanceStats,
  performanceCollector,
} from './performance-profiler'

// ---------------------------------------------------------------------------
// 格式化工具
// ---------------------------------------------------------------------------

function formatDuration(ms: number): string {
  if (ms < 1) return `${(ms * 1000).toFixed(0)}μs`
  if (ms < 1000) return `${ms.toFixed(2)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function formatPercent(value: number): string {
  const sign = value >= 0 ? '+' : ''
  return `${sign}${value.toFixed(1)}%`
}

// ---------------------------------------------------------------------------
// 统计卡片组件
// ---------------------------------------------------------------------------

interface StatCardProps {
  label: string
  value: string | number
  subtitle?: string
  trend?: 'up' | 'down' | 'neutral'
  trendValue?: string
}

function StatCard({ label, value, subtitle, trend, trendValue }: StatCardProps) {
  const trendColor =
    trend === 'up' ? 'text-red-600' : trend === 'down' ? 'text-green-600' : 'text-gray-500'

  return (
    <div className="bg-white rounded-lg border p-3 min-w-[120px]">
      <div className="text-xs text-gray-500 mb-1">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
      {subtitle && <div className="text-xs text-gray-400 mt-1">{subtitle}</div>}
      {trendValue && <div className={`text-xs mt-1 ${trendColor}`}>{trendValue}</div>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 组件性能详情
// ---------------------------------------------------------------------------

interface ComponentDetailProps {
  id: string
  stats: PerformanceStats
}

function ComponentDetail({ id, stats }: ComponentDetailProps) {
  return (
    <div className="border rounded-lg p-3 mb-2">
      <div className="font-medium text-sm mb-2">{id}</div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div>
          <span className="text-gray-500">Total Renders:</span>
          <span className="ml-1 font-medium">{stats.totalRenders}</span>
        </div>
        <div>
          <span className="text-gray-500">Mount:</span>
          <span className="ml-1 font-medium">{stats.mountCount}</span>
        </div>
        <div>
          <span className="text-gray-500">Update:</span>
          <span className="ml-1 font-medium">{stats.updateCount}</span>
        </div>
        <div>
          <span className="text-gray-500">Nested Update:</span>
          <span className="ml-1 font-medium">{stats.nestedUpdateCount}</span>
        </div>
        <div>
          <span className="text-gray-500">Avg Duration:</span>
          <span className="ml-1 font-medium">{formatDuration(stats.averageActualDuration)}</span>
        </div>
        <div>
          <span className="text-gray-500">Total Duration:</span>
          <span className="ml-1 font-medium">{formatDuration(stats.totalActualDuration)}</span>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 对比结果组件
// ---------------------------------------------------------------------------

interface ComparisonDetailProps {
  result: ComparisonResult
}

function ComparisonDetail({ result }: ComparisonDetailProps) {
  const renderCountTrend =
    result.renderCountDiff > 0 ? 'up' : result.renderCountDiff < 0 ? 'down' : 'neutral'
  const durationTrend =
    result.averageDurationDiff > 0 ? 'up' : result.averageDurationDiff < 0 ? 'down' : 'neutral'

  return (
    <div className="border rounded-lg p-3 mb-2">
      <div className="font-medium text-sm mb-2">{result.componentId}</div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div>
          <span className="text-gray-500">Renders:</span>
          <span className="ml-1 font-medium">
            {result.baseline?.totalRenders ?? 0} → {result.current?.totalRenders ?? 0}
          </span>
          <span className={`ml-1 ${renderCountTrend === 'up' ? 'text-red-600' : 'text-green-600'}`}>
            ({formatPercent(result.renderCountDiffPercent)})
          </span>
        </div>
        <div>
          <span className="text-gray-500">Avg Duration:</span>
          <span className="ml-1 font-medium">
            {formatDuration(result.baseline?.averageActualDuration ?? 0)} →{' '}
            {formatDuration(result.current?.averageActualDuration ?? 0)}
          </span>
          <span className={`ml-1 ${durationTrend === 'up' ? 'text-red-600' : 'text-green-600'}`}>
            ({formatPercent(result.averageDurationDiffPercent)})
          </span>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主报告组件
// ---------------------------------------------------------------------------

interface PerformanceReportProps {
  visible?: boolean
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left'
  baselineData?: PerformanceReportData
}

export function PerformanceReport({
  visible = false,
  position = 'bottom-right',
  baselineData,
}: PerformanceReportProps) {
  const [report, setReport] = useState<PerformanceReportData>({})
  const [isExpanded, setIsExpanded] = useState(false)
  const [activeTab, setActiveTab] = useState<'current' | 'comparison'>('current')

  useEffect(() => {
    const unsubscribe = performanceCollector.subscribe(setReport)
    setReport(performanceCollector.getReport())
    return unsubscribe
  }, [])

  const comparisonResults = baselineData ? comparePerformance(baselineData, report) : null

  const totalRenders = Object.values(report).reduce((sum, stats) => sum + stats.totalRenders, 0)
  const totalDuration = Object.values(report).reduce(
    (sum, stats) => sum + stats.totalActualDuration,
    0,
  )

  const handleClear = () => {
    performanceCollector.clear()
  }

  const handleExport = () => {
    const data = JSON.stringify(report, null, 2)
    const blob = new Blob([data], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `performance-report-${Date.now()}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (!visible) return null

  const positionClasses = {
    'bottom-right': 'bottom-4 right-4',
    'bottom-left': 'bottom-4 left-4',
    'top-right': 'top-4 right-4',
    'top-left': 'top-4 left-4',
  }

  return (
    <div
      className={`fixed ${positionClasses[position]} z-50 bg-white rounded-xl shadow-lg border max-w-[400px] max-h-[600px] overflow-hidden`}
      style={{ fontSize: '12px' }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between px-3 py-2 bg-gray-50 border-b cursor-pointer"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-2">
          <span className="font-medium">Performance</span>
          <span className="text-gray-500">
            {totalRenders} renders · {formatDuration(totalDuration)}
          </span>
        </div>
        <span className="text-gray-400">{isExpanded ? '▼' : '▶'}</span>
      </div>

      {/* Content */}
      {isExpanded && (
        <div className="p-3 overflow-auto max-h-[500px]">
          {/* Tabs */}
          <div className="flex gap-2 mb-3">
            <button
              type="button"
              className={`px-2 py-1 rounded text-xs ${
                activeTab === 'current' ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'
              }`}
              onClick={() => setActiveTab('current')}
            >
              Current
            </button>
            {baselineData && (
              <button
                type="button"
                className={`px-2 py-1 rounded text-xs ${
                  activeTab === 'comparison'
                    ? 'bg-blue-100 text-blue-700'
                    : 'bg-gray-100 text-gray-600'
                }`}
                onClick={() => setActiveTab('comparison')}
              >
                Comparison
              </button>
            )}
          </div>

          {/* Summary Stats */}
          <div className="grid grid-cols-3 gap-2 mb-3">
            <StatCard label="Components" value={Object.keys(report).length} />
            <StatCard label="Total Renders" value={totalRenders} />
            <StatCard label="Total Time" value={formatDuration(totalDuration)} />
          </div>

          {/* Tab Content */}
          {activeTab === 'current' && (
            <div>
              {Object.entries(report)
                .sort(([, a], [, b]) => b.totalRenders - a.totalRenders)
                .map(([id, stats]) => (
                  <ComponentDetail key={id} id={id} stats={stats} />
                ))}
            </div>
          )}

          {activeTab === 'comparison' && comparisonResults && (
            <div>
              {comparisonResults
                .filter((r) => r.baseline || r.current)
                .map((result) => (
                  <ComparisonDetail key={result.componentId} result={result} />
                ))}
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-2 mt-3">
            <button
              type="button"
              className="flex-1 px-2 py-1 text-xs bg-gray-100 rounded hover:bg-gray-200"
              onClick={handleClear}
            >
              Clear
            </button>
            <button
              type="button"
              className="flex-1 px-2 py-1 text-xs bg-blue-100 text-blue-700 rounded hover:bg-blue-200"
              onClick={handleExport}
            >
              Export JSON
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 性能数据导出工具
// ---------------------------------------------------------------------------

export function exportPerformanceData(): PerformanceReportData {
  return performanceCollector.getReport()
}

export function importBaselineData(data: PerformanceReportData) {
  return data
}
