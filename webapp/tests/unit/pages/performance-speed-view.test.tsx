import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PerformanceGroup, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SpeedView } from '@/pages/performance/speed-view'
import { useProviderStore } from '@/services/provider-store'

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
    tokensPerSecond: 10,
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
    outputSpeed: { tokensPerSecond: 10, sampleCount: 4 },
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
    expect(screen.getByText('首字延迟 P95')).toBeInTheDocument()
    expect(screen.getByText('输出速度')).toBeInTheDocument()
    expect(screen.getByText('成功率')).toBeInTheDocument()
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
