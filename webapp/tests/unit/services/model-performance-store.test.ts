import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PerformanceRecord, PerformanceSummary } from '@/lib/sdk/modules/model-performance'

const summary = vi.fn()
const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ modelPerformance: { summary, list } }),
}))

import { REQUEST_PAGE_SIZE, useModelPerformanceStore } from '@/services/model-performance-store'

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

function recordFixture(id: number): PerformanceRecord {
  return {
    id,
    startedAt: 1000 + id,
    sessionId: 1,
    taskId: null,
    agentId: null,
    runtimeType: 'deepseekharness',
    providerId: 9,
    modelApi: 'openai.chat',
    requestedModel: `model-${id}`,
    responseModel: null,
    endpointClass: 'openai.chat',
    isStream: true,
    upstreamHeadersMs: null,
    firstBodyByteMs: null,
    firstModelEventMs: null,
    generationMs: null,
    totalMs: 100,
    streamGapMaxMs: null,
    outcome: 'completed',
    httpStatus: 200,
    errorClass: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    requestBytes: 1,
    responseBytes: 1,
    requestHeaderBytes: 1,
    responseHeaderBytes: 1,
    responseCompression: 'none',
    proxyMode: 'direct',
    proxySource: null,
    requestPath: null,
    upstreamRequestId: null,
    timezone: 'UTC',
  }
}

afterEach(() => {
  summary.mockReset()
  list.mockReset()
  useModelPerformanceStore.getState().reset()
})

describe('model performance store', () => {
  it('fetches summary and the fixed request list for the window', async () => {
    const fixture = summaryFixture()
    summary.mockResolvedValue(fixture)
    list.mockResolvedValue({ items: [recordFixture(1)], total: 42 })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(7)

    expect(summary.mock.calls[0][0]).toMatchObject({ computerId: 9, bucket: 'day' })
    expect(list.mock.calls[0][0]).toMatchObject({
      computerId: 9,
      order: 'recent',
      limit: REQUEST_PAGE_SIZE,
      offset: 0,
      modelOnly: true,
      problemOnly: false,
    })
    const state = useModelPerformanceStore.getState()
    expect(state.summary).toBe(fixture)
    expect(state.records).toHaveLength(1)
    expect(state.recordsTotal).toBe(42)
    expect(state.days).toBe(7)
    expect(state.error).toBeNull()
  })

  it('only-problem filter reorders by impact and excludes completed', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockResolvedValue({ items: [], total: 0 })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)
    list.mockClear()

    useModelPerformanceStore.getState().setProblemOnly(true)
    await vi.waitFor(() => expect(list).toHaveBeenCalled())
    expect(list.mock.calls.at(-1)?.[0]).toMatchObject({
      order: 'impact',
      problemOnly: true,
      limit: REQUEST_PAGE_SIZE,
    })
    expect(useModelPerformanceStore.getState().problemOnly).toBe(true)
  })

  it('include-non-model filter turns modelOnly off', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockResolvedValue({ items: [], total: 0 })

    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)
    list.mockClear()

    useModelPerformanceStore.getState().setModelOnly(false)
    await vi.waitFor(() => expect(list).toHaveBeenCalled())
    expect(list.mock.calls.at(-1)?.[0]).toMatchObject({ modelOnly: false, order: 'recent' })
  })

  it('keeps the view independent from the query', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockResolvedValue({ items: [], total: 0 })
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)

    useModelPerformanceStore.getState().setView('traffic')
    expect(useModelPerformanceStore.getState().view).toBe('traffic')
  })

  it('opens and closes a request detail record', () => {
    const record = recordFixture(3)
    useModelPerformanceStore.getState().openRecord(record)
    expect(useModelPerformanceStore.getState().selected).toBe(record)
    useModelPerformanceStore.getState().closeRecord()
    expect(useModelPerformanceStore.getState().selected).toBeNull()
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

  it('clears the previous summary when the computer changes', async () => {
    summary.mockResolvedValue(summaryFixture())
    list.mockResolvedValue({ items: [], total: 0 })
    useModelPerformanceStore.getState().selectComputer(9)
    await useModelPerformanceStore.getState().refresh(1)
    expect(useModelPerformanceStore.getState().summary).not.toBeNull()

    useModelPerformanceStore.getState().selectComputer(10)
    expect(useModelPerformanceStore.getState().summary).toBeNull()
    expect(useModelPerformanceStore.getState().records).toEqual([])
  })

  it('reports an error when no computer is selected', async () => {
    await useModelPerformanceStore.getState().refresh(1)
    expect(summary).not.toHaveBeenCalled()
    expect(useModelPerformanceStore.getState().error).toBe('请选择电脑')
  })
})
