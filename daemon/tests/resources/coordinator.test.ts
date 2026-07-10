/**
 * CircuitBreakerCoordinator 单元测试
 *
 * 覆盖启动可观测性：start() 必须打启动日志（间隔 + 注册的 detector 数），
 * 避免运维误判「监控没启动」（历史上 ResourceMonitor.start 打日志、Coordinator.start 不打）。
 */
import { describe, expect, it } from 'vitest'
import { CircuitBreakerCoordinator } from '../../src/resources/coordinator'

function makeFakeRegistry() {
  return {
    get: () => undefined,
    async interrupt() {},
    async close() {},
  } as any
}

describe('CircuitBreakerCoordinator', () => {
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
})
