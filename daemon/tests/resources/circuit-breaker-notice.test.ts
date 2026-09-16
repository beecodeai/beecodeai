import { describe, expect, it } from 'vitest'
import { buildCircuitBreakerNotice } from '../../src/resources/circuit-breaker-notice'

describe('buildCircuitBreakerNotice', () => {
  it('renders a kill notice with dimension label, metrics and duration', () => {
    const notice = buildCircuitBreakerNotice({
      dimension: 'pids',
      metrics: { pidsCurrent: 1022, pidsMax: 1024, sustainedMs: 25_006 },
      sustainedMs: 25_006,
      action: 'kill',
    })

    expect(notice).toContain('进程数接近上限')
    expect(notice).toContain('被资源熔断终止')
    expect(notice).toContain('pidsCurrent=1022, pidsMax=1024')
    // sustainedMs 单独以「持续」展示，不在指标列表里重复
    expect(notice).not.toContain('sustainedMs=')
    expect(notice).toContain('持续: 25.0s')
  })

  it('renders interrupt warning wording and keeps string metrics', () => {
    const notice = buildCircuitBreakerNotice({
      dimension: 'cpu',
      metrics: { cpuPercent: 95.5, outputCategory: 'no-output' },
      sustainedMs: 1_000,
      action: 'interrupt',
    })

    expect(notice).toContain('CPU 持续满载')
    expect(notice).toContain('触发资源熔断预警')
    expect(notice).toContain('cpuPercent=95.5')
    expect(notice).toContain('outputCategory=no-output')
    expect(notice).toContain('持续: 1.0s')
  })

  it('labels memory / io / stall progress variants', () => {
    expect(
      buildCircuitBreakerNotice({
        dimension: 'memory',
        metrics: { victimAnonBytes: 1 },
        sustainedMs: 0,
        action: 'kill',
      }),
    ).toContain('内存持续高压')

    expect(
      buildCircuitBreakerNotice({
        dimension: 'io',
        metrics: { victimIoPressureFullAvg10: 1 },
        sustainedMs: 0,
        action: 'kill',
      }),
    ).toContain('IO 持续高压')

    expect(
      buildCircuitBreakerNotice({
        dimension: 'progress',
        stallType: 'quiet-hot',
        metrics: { stallType: 'quiet-hot' },
        sustainedMs: 500,
        action: 'kill',
      }),
    ).toContain('长时间无新输出但持续占用 CPU')

    expect(
      buildCircuitBreakerNotice({
        dimension: 'progress',
        stallType: 'spam-hot',
        metrics: { stallType: 'spam-hot' },
        sustainedMs: 0,
        action: 'interrupt',
      }),
    ).toContain('持续高频空转输出')
  })

  it('omits metric and duration lines when there is nothing to show', () => {
    const notice = buildCircuitBreakerNotice({
      dimension: 'pids',
      metrics: {},
      sustainedMs: 0,
      action: 'kill',
    })

    expect(notice).not.toContain('触发指标')
    expect(notice).not.toContain('持续:')
    expect(notice).toContain('进程数接近上限')
  })
})
