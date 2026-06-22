/**
 * Performance Test Utilities — 自动化性能测试工具
 *
 * 用于在 E2E 测试和单元测试中收集性能数据，
 * 支持 React Compiler 开启/关闭的性能对比。
 */

import type { PerformanceReport } from './performance-profiler'
import { performanceCollector } from './performance-profiler'

// ---------------------------------------------------------------------------
// 测试场景定义
// ---------------------------------------------------------------------------

export interface TestScenario {
  name: string
  description: string
  actions: Array<() => Promise<void>>
}

export interface ScenarioResult {
  scenario: string
  report: PerformanceReport
  duration: number
  timestamp: number
}

// ---------------------------------------------------------------------------
// 性能测试运行器
// ---------------------------------------------------------------------------

export class PerformanceTestRunner {
  private results: ScenarioResult[] = []
  private baselineResults: Map<string, ScenarioResult> = new Map()

  async runScenario(scenario: TestScenario): Promise<ScenarioResult> {
    // 清空之前的收集数据
    performanceCollector.clear()

    const startTime = performance.now()

    // 执行测试场景的所有操作
    for (const action of scenario.actions) {
      await action()
    }

    const endTime = performance.now()
    const report = performanceCollector.getReport()

    const result: ScenarioResult = {
      scenario: scenario.name,
      report,
      duration: endTime - startTime,
      timestamp: Date.now(),
    }

    this.results.push(result)
    return result
  }

  setBaseline(scenarioName: string, result: ScenarioResult) {
    this.baselineResults.set(scenarioName, result)
  }

  getBaseline(scenarioName: string): ScenarioResult | undefined {
    return this.baselineResults.get(scenarioName)
  }

  getResults(): ScenarioResult[] {
    return [...this.results]
  }

  clearResults() {
    this.results = []
  }

  exportResults(): string {
    return JSON.stringify(
      {
        results: this.results,
        baselines: Object.fromEntries(this.baselineResults),
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    )
  }

  importResults(json: string) {
    const data = JSON.parse(json)
    if (data.results) {
      this.results = data.results
    }
    if (data.baselines) {
      for (const [key, value] of Object.entries(data.baselines)) {
        this.baselineResults.set(key, value as ScenarioResult)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 全局测试运行器实例
// ---------------------------------------------------------------------------

export const performanceTestRunner = new PerformanceTestRunner()

// ---------------------------------------------------------------------------
// 对比报告生成
// ---------------------------------------------------------------------------

export interface ComparisonReport {
  scenario: string
  baseline: ScenarioResult
  current: ScenarioResult
  summary: {
    totalRenders: { baseline: number; current: number; diff: number; diffPercent: number }
    totalDuration: { baseline: number; current: number; diff: number; diffPercent: number }
    scenarioDuration: { baseline: number; current: number; diff: number; diffPercent: number }
  }
  componentDetails: Array<{
    id: string
    baselineRenders: number
    currentRenders: number
    renderDiff: number
    renderDiffPercent: number
    baselineAvgDuration: number
    currentAvgDuration: number
    durationDiff: number
    durationDiffPercent: number
  }>
}

export function generateComparisonReport(
  baseline: ScenarioResult,
  current: ScenarioResult,
): ComparisonReport {
  const baselineTotalRenders = Object.values(baseline.report).reduce(
    (sum, stats) => sum + stats.totalRenders,
    0,
  )
  const currentTotalRenders = Object.values(current.report).reduce(
    (sum, stats) => sum + stats.totalRenders,
    0,
  )
  const renderDiff = currentTotalRenders - baselineTotalRenders
  const renderDiffPercent = baselineTotalRenders > 0 ? (renderDiff / baselineTotalRenders) * 100 : 0

  const baselineTotalDuration = Object.values(baseline.report).reduce(
    (sum, stats) => sum + stats.totalActualDuration,
    0,
  )
  const currentTotalDuration = Object.values(current.report).reduce(
    (sum, stats) => sum + stats.totalActualDuration,
    0,
  )
  const durationDiff = currentTotalDuration - baselineTotalDuration
  const durationDiffPercent =
    baselineTotalDuration > 0 ? (durationDiff / baselineTotalDuration) * 100 : 0

  const scenarioDurationDiff = current.duration - baseline.duration
  const scenarioDurationDiffPercent =
    baseline.duration > 0 ? (scenarioDurationDiff / baseline.duration) * 100 : 0

  // 组件级别对比
  const allComponentIds = new Set([...Object.keys(baseline.report), ...Object.keys(current.report)])

  const componentDetails = Array.from(allComponentIds).map((id) => {
    const baselineStats = baseline.report[id]
    const currentStats = current.report[id]

    const baselineRenders = baselineStats?.totalRenders ?? 0
    const currentRenders = currentStats?.totalRenders ?? 0
    const renderDiff = currentRenders - baselineRenders
    const renderDiffPercent = baselineRenders > 0 ? (renderDiff / baselineRenders) * 100 : 0

    const baselineAvgDuration = baselineStats?.averageActualDuration ?? 0
    const currentAvgDuration = currentStats?.averageActualDuration ?? 0
    const durationDiff = currentAvgDuration - baselineAvgDuration
    const durationDiffPercent =
      baselineAvgDuration > 0 ? (durationDiff / baselineAvgDuration) * 100 : 0

    return {
      id,
      baselineRenders,
      currentRenders,
      renderDiff,
      renderDiffPercent,
      baselineAvgDuration,
      currentAvgDuration,
      durationDiff,
      durationDiffPercent,
    }
  })

  return {
    scenario: baseline.scenario,
    baseline,
    current,
    summary: {
      totalRenders: {
        baseline: baselineTotalRenders,
        current: currentTotalRenders,
        diff: renderDiff,
        diffPercent: renderDiffPercent,
      },
      totalDuration: {
        baseline: baselineTotalDuration,
        current: currentTotalDuration,
        diff: durationDiff,
        diffPercent: durationDiffPercent,
      },
      scenarioDuration: {
        baseline: baseline.duration,
        current: current.duration,
        diff: scenarioDurationDiff,
        diffPercent: scenarioDurationDiffPercent,
      },
    },
    componentDetails: componentDetails.sort(
      (a, b) => Math.abs(b.renderDiffPercent) - Math.abs(a.renderDiffPercent),
    ),
  }
}

// ---------------------------------------------------------------------------
// 预定义测试场景
// ---------------------------------------------------------------------------

export const commonTestScenarios = {
  pageLoad: (navigate: (path: string) => Promise<void>, path: string): TestScenario => ({
    name: `Page Load: ${path}`,
    description: `Load the page at ${path} and wait for initial render`,
    actions: [() => navigate(path)],
  }),

  userInteraction: (name: string, actions: Array<() => Promise<void>>): TestScenario => ({
    name,
    description: `User interaction scenario: ${name}`,
    actions,
  }),

  multipleNavigations: (
    navigate: (path: string) => Promise<void>,
    paths: string[],
  ): TestScenario => ({
    name: 'Multiple Navigations',
    description: `Navigate through multiple pages: ${paths.join(' → ')}`,
    actions: paths.map((path) => () => navigate(path)),
  }),
}

// ---------------------------------------------------------------------------
// 报告格式化
// ---------------------------------------------------------------------------

export function formatComparisonReport(report: ComparisonReport): string {
  const lines: string[] = [
    `# Performance Comparison Report`,
    ``,
    `## Scenario: ${report.scenario}`,
    ``,
    `## Summary`,
    ``,
    `| Metric | Baseline | Current | Diff | Diff % |`,
    `|--------|----------|---------|------|--------|`,
    `| Total Renders | ${report.summary.totalRenders.baseline} | ${report.summary.totalRenders.current} | ${report.summary.totalRenders.diff >= 0 ? '+' : ''}${report.summary.totalRenders.diff} | ${report.summary.totalRenders.diffPercent >= 0 ? '+' : ''}${report.summary.totalRenders.diffPercent.toFixed(1)}% |`,
    `| Total Duration | ${report.summary.totalDuration.baseline.toFixed(2)}ms | ${report.summary.totalDuration.current.toFixed(2)}ms | ${report.summary.totalDuration.diff >= 0 ? '+' : ''}${report.summary.totalDuration.diff.toFixed(2)}ms | ${report.summary.totalDuration.diffPercent >= 0 ? '+' : ''}${report.summary.totalDuration.diffPercent.toFixed(1)}% |`,
    `| Scenario Duration | ${report.summary.scenarioDuration.baseline.toFixed(2)}ms | ${report.summary.scenarioDuration.current.toFixed(2)}ms | ${report.summary.scenarioDuration.diff >= 0 ? '+' : ''}${report.summary.scenarioDuration.diff.toFixed(2)}ms | ${report.summary.scenarioDuration.diffPercent >= 0 ? '+' : ''}${report.summary.scenarioDuration.diffPercent.toFixed(1)}% |`,
    ``,
    `## Component Details`,
    ``,
    `| Component | Baseline Renders | Current Renders | Diff | Diff % | Baseline Avg | Current Avg | Duration Diff | Duration Diff % |`,
    `|-----------|------------------|-----------------|------|--------|--------------|-------------|---------------|-----------------|`,
  ]

  for (const detail of report.componentDetails) {
    lines.push(
      `| ${detail.id} | ${detail.baselineRenders} | ${detail.currentRenders} | ${detail.renderDiff >= 0 ? '+' : ''}${detail.renderDiff} | ${detail.renderDiffPercent >= 0 ? '+' : ''}${detail.renderDiffPercent.toFixed(1)}% | ${detail.baselineAvgDuration.toFixed(2)}ms | ${detail.currentAvgDuration.toFixed(2)}ms | ${detail.durationDiff >= 0 ? '+' : ''}${detail.durationDiff.toFixed(2)}ms | ${detail.durationDiffPercent >= 0 ? '+' : ''}${detail.durationDiffPercent.toFixed(1)}% |`,
    )
  }

  return lines.join('\n')
}
