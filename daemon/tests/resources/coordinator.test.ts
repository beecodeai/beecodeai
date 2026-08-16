/**
 * CircuitBreakerCoordinator 单元测试
 *
 * 覆盖启动可观测性：start() 必须打启动日志（间隔 + 注册的 detector 数），
 * 避免运维误判「监控没启动」（历史上 ResourceMonitor.start 打日志、Coordinator.start 不打）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CircuitBreakerCoordinator } from '../../src/resources/coordinator'

function makeFakeRegistry() {
  return {
    get: () => undefined,
    async interrupt() {},
    async close() {},
  } as any
}

describe('CircuitBreakerCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('delays every accepted kill proposal for 300ms after interrupting', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const registry = {
      get: () => ({ sessionId: 335153 }),
      async interrupt() {
        calls.push('interrupt')
      },
    } as any
    const coordinator = new CircuitBreakerCoordinator(registry)
    coordinator.registerDetector({
      evaluate: async () => [
        {
          sessionId: 335153,
          source: 'resource-monitor' as const,
          dimension: 'cpu' as const,
          action: 'kill' as const,
          priority: 0,
          metrics: {},
          onAccepted: () => calls.push('close'),
        },
      ],
    })

    const tick = coordinator.tick()
    await vi.advanceTimersByTimeAsync(299)
    expect(calls).toEqual(['interrupt'])

    await vi.advanceTimersByTimeAsync(1)
    await tick
    expect(calls).toEqual(['interrupt', 'close'])
  })

  it('start() 打印启动日志，含间隔与已注册 detector 数', () => {
    const logs: string[] = []
    const coordinator = new CircuitBreakerCoordinator(makeFakeRegistry(), {
      onLog: (m) => logs.push(m),
    })
    coordinator.registerDetector({ evaluate: async () => [] })
    coordinator.registerDetector({ evaluate: async () => [] })

    coordinator.start(5000)
    coordinator.stop()

    const startLog = logs.find((m) => m.includes('[Coordinator]') && m.includes('started'))
    expect(startLog).toBeDefined()
    expect(startLog).toContain('5000')
    expect(startLog).toContain('detectors=2')
  })

  it('重复 start() 不重复打日志（幂等）', () => {
    const logs: string[] = []
    const coordinator = new CircuitBreakerCoordinator(makeFakeRegistry(), {
      onLog: (m) => logs.push(m),
    })
    coordinator.start(3000)
    coordinator.start(3000)
    coordinator.stop()

    const startLogs = logs.filter((m) => m.includes('[Coordinator]') && m.includes('started'))
    expect(startLogs).toHaveLength(1)
  })

  it('tick 重入保护：上一轮未结束时并发 tick 直接跳过并打日志，不并发调用 evaluate', async () => {
    const logs: string[] = []
    let evalCount = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const slowDetector = {
      evaluate: async () => {
        evalCount++
        await gate // 第一轮阻塞，模拟一轮 evaluate 超过采样间隔
        return []
      },
    }

    const coordinator = new CircuitBreakerCoordinator(makeFakeRegistry(), {
      onLog: (m) => logs.push(m),
    })
    coordinator.registerDetector(slowDetector)

    // 第一轮进入并阻塞（不 await）
    const p1 = coordinator.tick()
    await new Promise((r) => setTimeout(r, 10)) // 让第一轮进入 evaluate
    expect(evalCount).toBe(1)

    // 第二轮并发触发：应命中重入守卫，立即返回、不调用 evaluate
    const r2 = await coordinator.tick()
    expect(evalCount).toBe(1)
    expect(r2).toEqual([])
    expect(logs.some((m) => m.includes('[Coordinator]') && m.includes('skipped'))).toBe(true)

    // 释放后可恢复
    release()
    await p1
    await coordinator.tick()
    expect(evalCount).toBe(2)
  })
})
