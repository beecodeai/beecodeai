import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PerformanceRecord, PerformanceSummary } from '@/lib/sdk/modules/model-performance'

const summary = vi.fn()
const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ modelPerformance: { summary, list } }),
}))

import { REQUEST_PAGE_SIZE, useModelPerformanceStore } from '@/services/model-performance-store'

function record(id: number, overrides: Partial<PerformanceRecord> = {}): PerformanceRecord {
  return {
    id,
    startedAt: 1_000 + id,
    sessionId: 1,
    taskId: 2,
    agentId: 3,
    runtimeType: 'deepseekharness',
    providerId: 4,
    modelApi: 'openai.chat',
    requestedModel: 'm',
    responseModel: 'm',
    endpointClass: 'openai.chat',
    isStream: true,
    upstreamHeadersMs: 10,
    firstBodyByteMs: 20,
    firstModelEventMs: 30,
    generationMs: 70,
    totalMs: 100,
    streamGapMaxMs: 5,
    outcome: 'completed',
    httpStatus: 200,
    errorClass: null,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: null,
    reasoningTokens: null,
    requestBytes: 10,
    responseBytes: 10,
    requestHeaderBytes: 1,
    responseHeaderBytes: 1,
    responseCompression: 'none',
    proxyMode: 'direct',
    proxySource: 'none',
    requestPath: '/v1/chat/completions',
    upstreamRequestId: null,
    timezone: 'UTC',
    ...overrides,
  }
}

function summaryFixture(): PerformanceSummary {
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
    trend: [],
  }
}

type ListParams = { order?: string; offset?: number; modelOnly?: boolean; problemOnly?: boolean }

afterEach(() => {
  summary.mockReset()
  list.mockReset()
  useModelPerformanceStore.getState().reset()
})

describe('model performance request list', () => {
  it('defaults to a model-only, non-problem recent page of 50', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact')
        return { items: [record(1, { outcome: 'networkError' })], total: 1 }
      return { items: [record(2)], total: 120 }
    })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    const calls = list.mock.calls.map(([params]) => params as ListParams)
    const problemsCall = calls.find((params) => params.order === 'impact')
    const recordsCall = calls.find((params) => params.order === 'recent')
    expect(problemsCall).toMatchObject({ limit: 5 })
    expect(problemsCall).not.toHaveProperty('problemOnly')
    expect(problemsCall).not.toHaveProperty('modelOnly')
    expect(recordsCall).toMatchObject({
      modelOnly: true,
      problemOnly: false,
      limit: REQUEST_PAGE_SIZE,
      offset: 0,
    })

    expect(useModelPerformanceStore.getState()).toMatchObject({
      recordsTotal: 120,
      recordsOffset: 1,
      modelOnly: true,
      problemOnly: false,
    })
    expect(useModelPerformanceStore.getState().records.map((item) => item.id)).toEqual([2])
  })

  it('loads the next page and dedups repeated ids while advancing the server offset', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      return { items: [record(1), record(2)], total: 4 }
    })
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      return { items: [record(2), record(3)], total: 4 }
    })
    await useModelPerformanceStore.getState().loadMore()

    const state = useModelPerformanceStore.getState()
    expect(state.records.map((item) => item.id)).toEqual([1, 2, 3])
    expect(state.recordsOffset).toBe(4)
    const loadCall = list.mock.calls
      .map(([params]) => params as ListParams)
      .filter((params) => params.order === 'recent')
      .at(-1)
    expect(loadCall).toMatchObject({ offset: 2, modelOnly: true })
  })

  it('ignores an older refresh that finishes after a newer one', async () => {
    let resolveOld!: (value: PerformanceSummary) => void
    let resolveNew!: (value: PerformanceSummary) => void
    summary
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveNew = resolve)))
    list.mockResolvedValue({ items: [], total: 0 })

    useModelPerformanceStore.getState().selectComputer(9)
    const oldRefresh = useModelPerformanceStore.getState().refresh(1)
    const newRefresh = useModelPerformanceStore.getState().refresh(7)
    resolveNew(summaryFixture())
    await newRefresh
    resolveOld(summaryFixture())
    await oldRefresh

    expect(useModelPerformanceStore.getState().days).toBe(7)
  })

  it('re-queries with modelOnly=false when the model-only filter is turned off', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockResolvedValue({ items: [], total: 0 })
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    list.mockClear()
    useModelPerformanceStore.getState().setModelOnly(false)
    await vi.waitFor(() => {
      expect(
        list.mock.calls.map(([params]) => params as ListParams).some((p) => p.modelOnly === false),
      ).toBe(true)
    })

    expect(useModelPerformanceStore.getState().modelOnly).toBe(false)
    expect(useModelPerformanceStore.getState().problemOnly).toBe(false)
  })

  it('drops an in-flight load-more when the query context changes', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      return { items: [record(1), record(2)], total: 10 }
    })
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    let resolvePage!: (value: { items: PerformanceRecord[]; total: number }) => void
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      return new Promise((resolve) => {
        resolvePage = resolve
      })
    })
    const pending = useModelPerformanceStore.getState().loadMore()
    useModelPerformanceStore.getState().setDays(7)
    resolvePage({ items: [record(3), record(4)], total: 10 })
    await pending

    const state = useModelPerformanceStore.getState()
    expect(state.records.map((item) => item.id)).toEqual([1, 2])
    expect(state.recordsOffset).toBe(2)
  })

  it('ignores load-more started while a refresh is in flight', async () => {
    summary.mockResolvedValue(summaryFixture())
    let resolveFirstPage!: (value: { items: PerformanceRecord[]; total: number }) => void
    let recentCalls = 0
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      recentCalls += 1
      if (recentCalls === 1) return { items: [record(1), record(2)], total: 6 }
      return new Promise((resolve) => {
        resolveFirstPage = (value) => resolve(value)
      })
    })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    const refreshPromise = useModelPerformanceStore.getState().refresh(1)
    await useModelPerformanceStore.getState().loadMore()
    // load-more 在 refresh 在途时被守卫拦下，没有发起第二次记录请求
    expect(recentCalls).toBe(2)
    resolveFirstPage({ items: [record(1), record(2)], total: 6 })
    await refreshPromise

    expect(useModelPerformanceStore.getState().loading).toBe(false)
  })

  it('does not page-skip when a refresh overlaps an in-flight load-more', async () => {
    summary.mockResolvedValue(summaryFixture())
    let resolveOffset4!: () => void
    let offset4Deferred = true
    list.mockImplementation(async (params: ListParams) => {
      if (params.order === 'impact') return { items: [], total: 0 }
      if (params.offset === 0) return { items: [record(1), record(2)], total: 6 }
      if (params.offset === 2) return { items: [record(3), record(4)], total: 6 }
      if (offset4Deferred) {
        offset4Deferred = false
        return new Promise((resolve) => {
          resolveOffset4 = () => resolve({ items: [record(5), record(6)], total: 6 })
        })
      }
      return { items: [record(5), record(6)], total: 6 }
    })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)
    await useModelPerformanceStore.getState().loadMore()

    // 在途 load-more（用旧 offset=4 挂起）
    const pendingLoadMore = useModelPerformanceStore.getState().loadMore()
    // 同时手动刷新，先返回首页并把 offset 重置为 2
    const refreshPromise = useModelPerformanceStore.getState().refresh(1)
    await refreshPromise
    resolveOffset4()
    await pendingLoadMore

    // 无跳页：后续加载应依次拿回 [3,4]、[5,6]
    await useModelPerformanceStore.getState().loadMore()
    await useModelPerformanceStore.getState().loadMore()

    const state = useModelPerformanceStore.getState()
    expect(state.records.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6])
    expect(state.recordsOffset).toBe(6)
  })
})
