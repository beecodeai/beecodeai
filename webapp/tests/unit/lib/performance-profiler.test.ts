/**
 * Performance Profiler 测试
 */

import { describe, expect, it } from 'vitest'
import { comparePerformance, PerformanceCollector } from '@/lib/performance-profiler'

describe('PerformanceCollector', () => {
  it('should collect render records', () => {
    const collector = new PerformanceCollector()

    // 模拟 onRender 回调
    collector.onRender('TestComponent', 'mount', 10.5, 8.2, 1000, 1010)
    collector.onRender('TestComponent', 'update', 5.3, 4.1, 2000, 2005)
    collector.onRender('TestComponent', 'update', 6.1, 4.5, 3000, 3006)

    const report = collector.getReport()

    expect(report['TestComponent']).toBeDefined()
    expect(report['TestComponent'].totalRenders).toBe(3)
    expect(report['TestComponent'].mountCount).toBe(1)
    expect(report['TestComponent'].updateCount).toBe(2)
    expect(report['TestComponent'].nestedUpdateCount).toBe(0)
    expect(report['TestComponent'].totalActualDuration).toBeCloseTo(21.9)
    expect(report['TestComponent'].averageActualDuration).toBeCloseTo(7.3)
  })

  it('should collect multiple components', () => {
    const collector = new PerformanceCollector()

    collector.onRender('ComponentA', 'mount', 10, 8, 1000, 1010)
    collector.onRender('ComponentB', 'mount', 20, 15, 1000, 1020)
    collector.onRender('ComponentA', 'update', 5, 4, 2000, 2005)

    const report = collector.getReport()

    expect(Object.keys(report)).toHaveLength(2)
    expect(report['ComponentA'].totalRenders).toBe(2)
    expect(report['ComponentB'].totalRenders).toBe(1)
  })

  it('should get component stats', () => {
    const collector = new PerformanceCollector()

    collector.onRender('TestComponent', 'mount', 10, 8, 1000, 1010)
    collector.onRender('TestComponent', 'update', 5, 4, 2000, 2005)

    const stats = collector.getComponentStats('TestComponent')

    expect(stats).not.toBeNull()
    expect(stats!.totalRenders).toBe(2)
    expect(stats!.mountCount).toBe(1)
    expect(stats!.updateCount).toBe(1)
  })

  it('should return null for unknown component', () => {
    const collector = new PerformanceCollector()
    const stats = collector.getComponentStats('UnknownComponent')
    expect(stats).toBeNull()
  })

  it('should clear specific component', () => {
    const collector = new PerformanceCollector()

    collector.onRender('ComponentA', 'mount', 10, 8, 1000, 1010)
    collector.onRender('ComponentB', 'mount', 20, 15, 1000, 1020)

    collector.clear('ComponentA')

    const report = collector.getReport()
    expect(report['ComponentA']).toBeUndefined()
    expect(report['ComponentB']).toBeDefined()
  })

  it('should clear all components', () => {
    const collector = new PerformanceCollector()

    collector.onRender('ComponentA', 'mount', 10, 8, 1000, 1010)
    collector.onRender('ComponentB', 'mount', 20, 15, 1000, 1020)

    collector.clear()

    const report = collector.getReport()
    expect(Object.keys(report)).toHaveLength(0)
  })

  it('should notify listeners', () => {
    const collector = new PerformanceCollector()
    const reports: any[] = []

    const unsubscribe = collector.subscribe((report) => {
      reports.push(report)
    })

    collector.onRender('TestComponent', 'mount', 10, 8, 1000, 1010)
    collector.onRender('TestComponent', 'update', 5, 4, 2000, 2005)

    expect(reports).toHaveLength(2)
    expect(reports[0]['TestComponent'].totalRenders).toBe(1)
    expect(reports[1]['TestComponent'].totalRenders).toBe(2)

    unsubscribe()
  })

  it('should handle nested-update phase', () => {
    const collector = new PerformanceCollector()

    collector.onRender('TestComponent', 'mount', 10, 8, 1000, 1010)
    collector.onRender('TestComponent', 'nested-update', 3, 2, 2000, 2003)

    const report = collector.getReport()
    expect(report['TestComponent'].nestedUpdateCount).toBe(1)
  })
})

describe('comparePerformance', () => {
  it('should compare two reports', () => {
    const baseline = {
      ComponentA: {
        totalRenders: 10,
        mountCount: 1,
        updateCount: 9,
        nestedUpdateCount: 0,
        totalActualDuration: 100,
        totalBaseDuration: 80,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
      ComponentB: {
        totalRenders: 5,
        mountCount: 1,
        updateCount: 4,
        nestedUpdateCount: 0,
        totalActualDuration: 50,
        totalBaseDuration: 40,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
    }

    const current = {
      ComponentA: {
        totalRenders: 8,
        mountCount: 1,
        updateCount: 7,
        nestedUpdateCount: 0,
        totalActualDuration: 80,
        totalBaseDuration: 64,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
      ComponentB: {
        totalRenders: 6,
        mountCount: 1,
        updateCount: 5,
        nestedUpdateCount: 0,
        totalActualDuration: 60,
        totalBaseDuration: 48,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
      ComponentC: {
        totalRenders: 3,
        mountCount: 1,
        updateCount: 2,
        nestedUpdateCount: 0,
        totalActualDuration: 30,
        totalBaseDuration: 24,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
    }

    const results = comparePerformance(baseline, current)

    expect(results).toHaveLength(3)

    // ComponentA: 10 -> 8 renders (-20%)
    const componentA = results.find((r) => r.componentId === 'ComponentA')
    expect(componentA).toBeDefined()
    expect(componentA!.renderCountDiff).toBe(-2)
    expect(componentA!.renderCountDiffPercent).toBe(-20)

    // ComponentB: 5 -> 6 renders (+20%)
    const componentB = results.find((r) => r.componentId === 'ComponentB')
    expect(componentB).toBeDefined()
    expect(componentB!.renderCountDiff).toBe(1)
    expect(componentB!.renderCountDiffPercent).toBe(20)

    // ComponentC: 0 -> 3 renders (new component)
    const componentC = results.find((r) => r.componentId === 'ComponentC')
    expect(componentC).toBeDefined()
    expect(componentC!.renderCountDiff).toBe(3)
    expect(componentC!.renderCountDiffPercent).toBe(0) // no baseline
  })

  it('should handle empty reports', () => {
    const baseline = {}
    const current = {
      ComponentA: {
        totalRenders: 5,
        mountCount: 1,
        updateCount: 4,
        nestedUpdateCount: 0,
        totalActualDuration: 50,
        totalBaseDuration: 40,
        averageActualDuration: 10,
        averageBaseDuration: 8,
        records: [],
      },
    }

    const results = comparePerformance(baseline, current)
    expect(results).toHaveLength(1)
    expect(results[0].componentId).toBe('ComponentA')
    expect(results[0].baseline).toBeNull()
    expect(results[0].current).not.toBeNull()
  })
})
