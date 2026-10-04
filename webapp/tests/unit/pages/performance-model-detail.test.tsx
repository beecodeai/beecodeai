import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'

const summary = vi.fn()
const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ modelPerformance: { summary, list } }),
}))

import { PerformanceModelDetail } from '@/pages/performance/model-detail'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'

function summaryFixture(compression: Record<string, number>): PerformanceSummary {
  return {
    since: 0,
    until: 1,
    timezone: 'UTC',
    totals: {
      requests: 4,
      completed: 4,
      successRate: 1,
      cancelled: 0,
      dropped: 0,
      observeFailures: 0,
      otherRequests: 0,
    },
    firstModelEvent: { p50: 100, p95: 200, p99: 300, sampleCount: 4 },
    outputSpeed: { tokensPerSecond: 10, sampleCount: 4 },
    traffic: {
      requestBytes: 4000,
      responseBytes: 20000,
      requestHeaderBytes: 400,
      responseHeaderBytes: 200,
      averageRequestBytes: 1100,
    },
    compression,
    byModel: [
      {
        key: '4|deepseek-v4.1-flash',
        providerId: 4,
        requestedModel: 'deepseek-v4.1-flash',
        runtimeType: 'deepseekharness',
        proxyMode: 'direct',
        requests: 4,
        completed: 4,
        successRate: 1,
        firstModelEvent: { p50: 100, p95: 200, p99: 300, sampleCount: 4 },
        tokensPerSecond: 10,
        requestBytes: 4000,
        responseBytes: 20000,
        inputTokens: 100,
        cacheReadTokens: 10,
        outputTokens: 20,
      },
    ],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [],
  }
}

beforeEach(() => {
  summary.mockReset()
  list.mockReset()
  useModelPerformanceStore.setState({ computerId: 1, days: 30 })
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

describe('PerformanceModelDetail', () => {
  it('Token 与流量展示压缩分布', async () => {
    summary.mockResolvedValue(summaryFixture({ none: 2, br: 2 }))
    list.mockResolvedValue({ items: [], total: 0 })
    render(
      <MemoryRouter
        initialEntries={[`/performance/models/${encodeURIComponent('4|deepseek-v4.1-flash')}`]}
      >
        <Routes>
          <Route path="/performance/models/:modelKey" element={<PerformanceModelDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('压缩')).toBeInTheDocument()
    expect(screen.getByText('无 2 · br 2')).toBeInTheDocument()
  })
})
