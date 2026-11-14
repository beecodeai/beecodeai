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

const quantiles = (p50: number, p95: number, p99 = p95) => ({ p50, p95, p99, sampleCount: 4 })

function metrics() {
  return {
    firstOutput: quantiles(100, 200),
    requestTotal: quantiles(300, 500),
    requestBodySent: quantiles(10, 30),
    requestSize: quantiles(1000, 2000),
    inputTokens: quantiles(100, 200),
    thinkingTokens: quantiles(20, 40),
    visibleTokens: quantiles(50, 80),
    visibleTokensPerSecond: 10,
    thinkingShare: 0.3,
    cacheHitRate: 0.2,
  }
}

function tokenTotals() {
  return {
    inputTokens: 1000,
    outputTokens: 100,
    thinkingTokens: 20,
    visibleTokens: 80,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
  }
}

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
    metrics: metrics(),
    tokens: tokenTotals(),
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
        metrics: metrics(),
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
  it('展示输出拆分、输入与请求发出，不再展示压缩', async () => {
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
    expect(await screen.findByText('首可见输出 P50/P95')).toBeInTheDocument()
    expect(screen.getByText('请求发出 P50/P95')).toBeInTheDocument()
    expect(screen.getByText('思考 tokens P50/P95')).toBeInTheDocument()
    expect(screen.getByText('输入 Tokens P50/P95')).toBeInTheDocument()
    expect(screen.getByText('思考 tokens（合计）')).toBeInTheDocument()
    expect(screen.getByText('可见 tokens（合计）')).toBeInTheDocument()
    expect(screen.queryByText('压缩')).not.toBeInTheDocument()
  })
})
