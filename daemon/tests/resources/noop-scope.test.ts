/**
 * src/resources/noop-scope.ts 单元测试
 */
import { describe, expect, it } from 'vitest'
import { createNoopScope, type FallbackReason } from '../../src/resources/noop-scope'

describe('NoopResourceScope', () => {
  it('returns sessionId from constructor', () => {
    const scope = createNoopScope('test-session', 'non-linux')
    expect(scope.sessionId).toBe('test-session')
  })

  it('attachPid is no-op (does not throw)', async () => {
    const scope = createNoopScope('test', 'non-linux')
    await expect(scope.attachPid(1234)).resolves.toBeUndefined()
  })

  it('kill is no-op (does not throw)', async () => {
    const scope = createNoopScope('test', 'non-linux')
    await expect(scope.kill()).resolves.toBeUndefined()
  })

  it('stats returns all zeros', async () => {
    const scope = createNoopScope('test', 'cgroup-v1')
    const stats = await scope.stats()
    expect(stats).toEqual({
      cpuUsageUsec: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      pidsCurrent: 0,
      ioStats: [],
    })
  })

  it('close is no-op (does not throw)', async () => {
    const scope = createNoopScope('test', 'not-delegated')
    await expect(scope.close()).resolves.toBeUndefined()
  })

  it('records fallback reason', () => {
    const reasons: FallbackReason[] = [
      'non-linux',
      'cgroup-v1',
      'not-delegated',
      'controllers-unavailable',
      'dev-explicit-disable',
    ]
    for (const reason of reasons) {
      const scope = createNoopScope('test', reason)
      expect(scope.fallbackReason).toBe(reason)
    }
  })

  it('all methods work on same instance without side effects', async () => {
    const scope = createNoopScope('test', 'cgroup-v1')
    await scope.attachPid(9999)
    await scope.kill()
    await scope.stats()
    await scope.close()
    // No throws = pass
  })
})
