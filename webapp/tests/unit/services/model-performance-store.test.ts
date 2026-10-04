import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'

const summary = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ modelPerformance: { summary, list: vi.fn() } }),
}))

import { useModelPerformanceStore } from '@/services/model-performance-store'

function summaryFixture(overrides: Partial<PerformanceSummary['totals']> = {}): PerformanceSummary {
  return {
    since: 0,
    until: 1,
    timezone: 'UTC',
    totals: {
      requests: 1,
      completed: 1,
      successRate: 1,
      cancelled: 0,
      dropped: 0,
      observeFailures: 0,
      otherRequests: 0,
      ...overrides,
    },
    firstModelEvent: { p50: null, p95: null, p99: null, sampleCount: 0 },
    outputSpeed: { tokensPerSecond: null, sampleCount: 0 },
    traffic: {
      requestBytes: 0,
      responseBytes: 0,
      requestHeaderBytes: 0,
      responseHeaderBytes: 0,
      averageRequestBytes: null,
    },
    compression: {},
    byModel: [],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [],
  }
}

afterEach(() => {
  summary.mockReset()
  useModelPerformanceStore.getState().reset()
})

describe('model performance store', () => {
  it('fetches the summary for the window and keeps the selected days', async () => {
    const fixture = summaryFixture()
    summary.mockResolvedValue(fixture)

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(7)

    expect(summary).toHaveBeenCalledTimes(1)
    expect(summary.mock.calls[0][0]).toMatchObject({ computerId: 9, bucket: 'day' })
    const state = useModelPerformanceStore.getState()
    expect(state.summary).toBe(fixture)
    expect(state.days).toBe(7)
    expect(state.loading).toBe(false)
    expect(state.error).toBeNull()
  })

  it('ignores an older refresh that finishes after a newer one', async () => {
    let resolveOld!: (value: PerformanceSummary) => void
    let resolveNew!: (value: PerformanceSummary) => void
    summary
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveNew = resolve)))

    useModelPerformanceStore.getState().selectComputer(9)
    const oldRefresh = useModelPerformanceStore.getState().refresh(1)
    const newRefresh = useModelPerformanceStore.getState().refresh(7)
    resolveNew(summaryFixture())
    await newRefresh
    resolveOld(summaryFixture())
    await oldRefresh

    expect(useModelPerformanceStore.getState().days).toBe(7)
  })

  it('clears the previous summary when the computer changes', async () => {
    summary.mockResolvedValue(summaryFixture())
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)
    expect(useModelPerformanceStore.getState().summary).not.toBeNull()

    useModelPerformanceStore.getState().selectComputer(10)
    expect(useModelPerformanceStore.getState().summary).toBeNull()
  })

  it('reports an error when no computer is selected', async () => {
    await useModelPerformanceStore.getState().refresh(1)
    expect(summary).not.toHaveBeenCalled()
    expect(useModelPerformanceStore.getState().error).toBe('请选择电脑')
  })
})
