import { describe, expect, it } from 'vitest'
import { handleDaemonResource } from '../../src/handlers/daemon-resource'
import { setResourceMonitor } from '../../src/resources/resource-monitor-singleton'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'resource-strict' }

/** 只实现 handler 用到的两个只读方法的假 monitor */
function fakeMonitor(psiHealth: { memory: string; io: string }) {
  return {
    getPsiHealth: () => ({ ...psiHealth, path: '/fake/sessions' }),
    freezeSnapshot: async () => ({ activeSessionCount: 0, sessions: [] }),
  }
}

describe('daemon/runtime/resource inbound contract', () => {
  it('accepts and ignores future request fields', async () => {
    await expect(handleDaemonResource(ctx, { futureExtension: true })).resolves.toMatchObject({
      activeSessionCount: 0,
    })
  })

  it('maps PSI error/unknown to unavailable instead of pressure levels', async () => {
    // 回归：读取失败/未采样不是压力，不得再误报 critical/warning
    setResourceMonitor(fakeMonitor({ memory: 'error', io: 'unknown' }) as never)
    try {
      const result = await handleDaemonResource(ctx, {})
      expect(result.guard.psi).toEqual({ memory: 'unavailable', io: 'unavailable' })
    } finally {
      setResourceMonitor(null)
    }
  })

  it('passes real sampled PSI pressure levels through unchanged', async () => {
    setResourceMonitor(fakeMonitor({ memory: 'ok', io: 'critical' }) as never)
    try {
      const result = await handleDaemonResource(ctx, {})
      expect(result.guard.psi).toEqual({ memory: 'ok', io: 'critical' })
    } finally {
      setResourceMonitor(null)
    }
  })

  it('reports PSI as unavailable when no monitor is initialized', async () => {
    const result = await handleDaemonResource(ctx, {})
    expect(result.guard.psi).toEqual({ memory: 'unavailable', io: 'unavailable' })
  })

  it('includes systemMemory with valid ranges on linux', async () => {
    const result = await handleDaemonResource(ctx, {})
    if (process.platform === 'linux') {
      expect(result.systemMemory).toBeDefined()
      expect(result.systemMemory?.totalBytes).toBeGreaterThan(0)
      expect(result.systemMemory?.usedPercent).toBeGreaterThanOrEqual(0)
      expect(result.systemMemory?.usedPercent).toBeLessThanOrEqual(100)
    }
  })
})
