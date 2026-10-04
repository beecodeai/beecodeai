import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PerformanceGroup, PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { TrafficView } from '@/pages/performance/traffic-view'
import { useProviderStore } from '@/services/provider-store'

function group(
  model: string,
  requestBytes: number,
  responseBytes: number,
  requests: number,
): PerformanceGroup {
  return {
    key: `9|${model}`,
    providerId: 9,
    requestedModel: model,
    runtimeType: 'deepseekharness',
    proxyMode: 'direct',
    requests,
    completed: requests,
    successRate: 1,
    firstModelEvent: { p50: 100, p95: 200, p99: 300, sampleCount: requests },
    tokensPerSecond: 10,
    requestBytes,
    responseBytes,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
  }
}

function summary(options: {
  models?: PerformanceGroup[]
  dropped?: number
  observeFailures?: number
}): PerformanceSummary {
  return {
    since: 0,
    until: 1,
    timezone: 'UTC',
    totals: {
      requests: 1,
      completed: 1,
      successRate: 1,
      cancelled: 0,
      dropped: options.dropped ?? 0,
      observeFailures: options.observeFailures ?? 0,
      otherRequests: 0,
    },
    firstModelEvent: { p50: null, p95: null, p99: null, sampleCount: 0 },
    outputSpeed: { tokensPerSecond: null, sampleCount: 0 },
    traffic: {
      requestBytes: 400,
      responseBytes: 60,
      requestHeaderBytes: 0,
      responseHeaderBytes: 0,
      averageRequestBytes: 100,
    },
    compression: { none: 5, br: 1 },
    byModel: options.models ?? [],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [{ bucketStart: 0, requests: 3, failures: 0, firstModelEventP95: 200 }],
  }
}

beforeEach(() => {
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

describe('TrafficView 流量视角', () => {
  it('排序、右侧数字与条长都以总流量为准', () => {
    render(
      <TrafficView
        summary={summary({ models: [group('model-a', 100, 50, 3), group('model-b', 300, 10, 5)] })}
      />,
    )
    // 总量：a = 150 B，b = 310 B
    expect(screen.getByText('条长 = 占总流量比例')).toBeInTheDocument()
    expect(screen.getByText('310 B')).toBeInTheDocument()
    expect(screen.getByText('150 B')).toBeInTheDocument()
    expect(screen.getAllByText(/^model-/).map((el) => el.textContent)).toEqual([
      'model-b',
      'model-a',
    ])
    expect(screen.getByText('上行 300 B · 下行 10 B · 5 次')).toBeInTheDocument()
    expect(screen.getByText('上行 100 B · 下行 50 B · 3 次')).toBeInTheDocument()
    expect(screen.getByText('压缩 无 5 · br 1')).toBeInTheDocument()
  })

  it('观测有缺口时显示完整性提示', () => {
    render(<TrafficView summary={summary({ models: [group('model-a', 1, 1, 1)], dropped: 2 })} />)
    expect(screen.getByText(/丢弃 2 条/)).toBeInTheDocument()
  })
})
