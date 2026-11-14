import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PerformanceGroup, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SpeedView } from '@/pages/performance/speed-view'
import { useProviderStore } from '@/services/provider-store'

const quantiles = (p50: number, p95: number, p99 = p95) => ({ p50, p95, p99, sampleCount: 4 })

function metrics() {
  return {
    firstOutput: quantiles(120, 240),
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

function group(index: number, overrides: Partial<PerformanceGroup> = {}): PerformanceGroup {
  return {
    key: `1|model-${index}`,
    providerId: 1,
    requestedModel: `model-${index}`,
    runtimeType: 'deepseekharness',
    proxyMode: 'direct',
    requests: 100 - index,
    completed: 100 - index,
    successRate: 1,
    firstModelEvent: { p50: 100, p95: 200, p99: 300, sampleCount: 10 },
    metrics: metrics(),
    requestBytes: 1,
    responseBytes: 1,
    inputTokens: 1000,
    cacheReadTokens: 400,
    outputTokens: 100,
    ...overrides,
  }
}

function summary(overrides: {
  models?: PerformanceGroup[]
  observeFailures?: number
  dropped?: number
}): PerformanceSummary {
  return {
    since: 0,
    until: 1,
    timezone: 'UTC',
    totals: {
      requests: 4,
      completed: 4,
      successRate: 1,
      cancelled: 0,
      dropped: overrides.dropped ?? 0,
      observeFailures: overrides.observeFailures ?? 0,
      otherRequests: 0,
    },
    firstModelEvent: { p50: 1, p95: 2, p99: 3, sampleCount: 4 },
    metrics: metrics(),
    tokens: tokenTotals(),
    traffic: {
      requestBytes: 1,
      responseBytes: 1,
      requestHeaderBytes: 1,
      responseHeaderBytes: 1,
      averageRequestBytes: 1,
    },
    compression: {},
    byModel: overrides.models ?? [],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [],
  }
}

beforeEach(() => {
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

describe('SpeedView 模型卡片', () => {
  it('渲染 Provider + 模型卡片与核心指标', () => {
    render(
      <MemoryRouter>
        <SpeedView summary={summary({ models: [group(1)] })} />
      </MemoryRouter>,
    )
    expect(screen.getByText('model-1')).toBeInTheDocument()
    expect(screen.getByText('首可见输出')).toBeInTheDocument()
    expect(screen.getByText('输出速度')).toBeInTheDocument()
    expect(screen.getByText('请求总时长')).toBeInTheDocument()
    expect(screen.getByText(/P50–P95/)).toBeInTheDocument()
    expect(screen.getByText(/成功率/)).toBeInTheDocument()
  })

  it('默认只显示前 5 个，展开后显示全部', () => {
    const models = Array.from({ length: 6 }, (_, index) => group(index + 1))
    render(
      <MemoryRouter>
        <SpeedView summary={summary({ models })} />
      </MemoryRouter>,
    )
    expect(screen.getByText('model-1')).toBeInTheDocument()
    expect(screen.getByText('model-5')).toBeInTheDocument()
    expect(screen.queryByText('model-6')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('查看全部 6 个模型'))
    expect(screen.getByText('model-6')).toBeInTheDocument()
  })

  it('模型不超过 5 个时不出现展开按钮', () => {
    const models = Array.from({ length: 5 }, (_, index) => group(index + 1))
    render(
      <MemoryRouter>
        <SpeedView summary={summary({ models })} />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/查看全部/)).not.toBeInTheDocument()
  })

  it('观测有缺口时显示完整性提示', () => {
    render(
      <MemoryRouter>
        <SpeedView summary={summary({ models: [group(1)], observeFailures: 3, dropped: 2 })} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/无法观测 3 条/)).toBeInTheDocument()
    expect(screen.getByText(/丢弃 2 条/)).toBeInTheDocument()
  })

  it('无缺口时不显示完整性提示', () => {
    render(
      <MemoryRouter>
        <SpeedView summary={summary({ models: [group(1)] })} />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/统计可能不完整/)).not.toBeInTheDocument()
  })
})
