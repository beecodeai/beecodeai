import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'
import { SpeedView } from '@/pages/performance/speed-view'
import { useProviderStore } from '@/services/provider-store'

function summary(observeFailures: number): PerformanceSummary {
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
      observeFailures,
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
    byModel: [],
    byRuntime: [],
    byProxy: [],
    trend: [],
  }
}

beforeEach(() => {
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

describe('SpeedView 观测失败显示', () => {
  it('observeFailures > 0 时显示「无法观测 N 条」', () => {
    render(
      <MemoryRouter>
        <SpeedView summary={summary(3)} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/无法观测 3 条/)).toBeInTheDocument()
  })

  it('observeFailures = 0 时不显示', () => {
    render(
      <MemoryRouter>
        <SpeedView summary={summary(0)} />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/无法观测/)).not.toBeInTheDocument()
  })
})
