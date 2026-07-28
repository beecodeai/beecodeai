/**
 * src/resources/scoped-session.ts 单元测试
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeResourceScope } from '../../src/resources/interface'
import { ScopedRuntimeSession } from '../../src/resources/scoped-session'
import type { IRuntimeSession } from '../../src/runtime/interface'

function createMockScope(): RuntimeResourceScope & { killCalls: number; closeCalls: number } {
  return {
    sessionId: 'test',
    killCalls: 0,
    closeCalls: 0,
    async attachPid(_pid: number) {},
    async kill() {
      this.killCalls++
    },
    async waitUntilEmpty() {
      return true
    },
    async stats() {
      return {
        cpuUsageUsec: 0,
        cpuThrottledUsec: 0,
        cpuNrThrottled: 0,
        memoryCurrent: 0,
        memoryPeak: 0,
        pidsCurrent: 0,
        ioStats: [],
      }
    },
    async close() {
      this.closeCalls++
    },
  }
}

function createMockSession(): IRuntimeSession & { closeCalled: boolean } {
  return {
    sessionId: 'test-session',
    closeCalled: false,
    async *messages() {
      yield {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      } as any
    },
    async interrupt() {},
    async close() {
      this.closeCalled = true
    },
  }
}

describe('ScopedRuntimeSession', () => {
  beforeEach(() => {
    // Set close grace to a small value for fast tests
    process.env.BEECODEAI_SESSION_CLOSE_GRACE_MS = '100'
  })

  afterEach(() => {
    delete process.env.BEECODEAI_SESSION_CLOSE_GRACE_MS
  })

  it('delegates sessionId from inner session', () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)
    expect(wrapped.sessionId).toBe('test-session')
  })

  it('delegates context usage to the inner runtime session', async () => {
    const inner = {
      ...createMockSession(),
      getContextUsage: async () => ({
        status: 'available' as const,
        level: 'full' as const,
        usage: { totalTokens: 100, maxTokens: 200, percentage: 50 },
      }),
    }
    const wrapped = new ScopedRuntimeSession(inner, createMockScope())

    await expect(wrapped.getContextUsage()).resolves.toEqual({
      status: 'available',
      level: 'full',
      usage: { totalTokens: 100, maxTokens: 200, percentage: 50 },
    })
  })

  it('delegates messages to inner session', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    const results: any[] = []
    for await (const msg of wrapped.messages()) {
      results.push(msg)
    }
    expect(results).toHaveLength(1)
    expect(results[0].type).toBe('assistant')
  })

  it('closes a drained scope without hard-killing it on messages() finally', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    for await (const _msg of wrapped.messages()) {
      // consume
    }

    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })

  it('closes a drained scope without hard-killing it on explicit close()', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    await wrapped.close()

    expect(inner.closeCalled).toBe(true)
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })

  it('cleanup is called only once when both messages ends and close is called', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    for await (const _msg of wrapped.messages()) {
      // consumed
    }
    // messages() already triggered cleanup via finally
    await wrapped.close()

    // scope.close() should be called exactly once without a hard kill
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })

  it('inner.close() is called on explicit close()', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    await wrapped.close()
    expect(inner.closeCalled).toBe(true)
  })

  it('close() does not throw and still cleans up when inner.close() throws', async () => {
    const inner = {
      ...createMockSession(),
      async close() {
        throw new Error('simulated close failure')
      },
    }
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    // Should not throw
    await wrapped.close()

    // Cleanup should still run despite inner.close() failing
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })

  it('close() calls cleanup even when inner.close() hangs (timeout)', async () => {
    // Create an inner session whose close never resolves
    let closeResolved = false
    const inner = {
      ...createMockSession(),
      async close() {
        // Never resolves (simulating a hung SDK)
        await new Promise(() => {})
        closeResolved = true
      },
    }
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    // Should resolve within grace period + some buffer
    await wrapped.close()

    // Cleanup should have run despite inner.close() never returning
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
    // inner.close() should NOT have resolved (still hanging)
    expect(closeResolved).toBe(false)
  })

  it('drains the cgroup for three seconds before hard-killing it', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const waitUntilEmpty = vi.spyOn(scope, 'waitUntilEmpty').mockResolvedValue(true)
    const wrapped = new ScopedRuntimeSession(inner, scope)

    await wrapped.close()

    expect(waitUntilEmpty).toHaveBeenCalledWith(3_000)
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })

  it('hard-kills only after the cgroup drain times out', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    vi.spyOn(scope, 'waitUntilEmpty').mockResolvedValue(false)
    const wrapped = new ScopedRuntimeSession(inner, scope)

    await wrapped.close()

    expect(scope.killCalls).toBe(1)
    expect(scope.closeCalls).toBe(1)
  })

  it('reports whether cleanup drained or required a successful hard kill', async () => {
    const drainedScope = createMockScope()
    const drained = new ScopedRuntimeSession(createMockSession(), drainedScope)
    await drained.close()

    const hardKillScope = createMockScope()
    vi.spyOn(hardKillScope, 'waitUntilEmpty').mockResolvedValue(false)
    const hardKilled = new ScopedRuntimeSession(createMockSession(), hardKillScope)
    await hardKilled.close()

    expect(drained.getCleanupOutcome()).toBe('drained')
    expect(hardKilled.getCleanupOutcome()).toBe('hard-kill-succeeded')
  })

  it('reports a failed hard kill instead of reporting it as successful', async () => {
    const scope = createMockScope()
    vi.spyOn(scope, 'waitUntilEmpty').mockResolvedValue(false)
    vi.spyOn(scope, 'kill').mockRejectedValue(new Error('cgroup.kill denied'))
    const wrapped = new ScopedRuntimeSession(createMockSession(), scope)

    await wrapped.close()

    expect(wrapped.getCleanupOutcome()).toBe('hard-kill-failed')
  })

  describe('getContextUsage', () => {
    it('delegates to inner.getContextUsage and passes through available result', async () => {
      const inner = {
        ...createMockSession(),
        async getContextUsage() {
          return {
            status: 'available' as const,
            level: 'full' as const,
            usage: {
              totalTokens: 50000,
              maxTokens: 200000,
              percentage: 25,
              model: 'claude-sonnet-5',
            },
          }
        },
      }
      const scope = createMockScope()
      const wrapped = new ScopedRuntimeSession(inner, scope)

      const result = await wrapped.getContextUsage()
      expect(result.status).toBe('available')
      expect(result.usage?.totalTokens).toBe(50000)
      expect(result.usage?.maxTokens).toBe(200000)
    })

    it('returns unavailable when inner does not implement getContextUsage', async () => {
      const inner = createMockSession() // no getContextUsage
      const scope = createMockScope()
      const wrapped = new ScopedRuntimeSession(inner, scope)

      const result = await wrapped.getContextUsage()
      expect(result.status).toBe('unavailable')
      expect(result.reason).toBe('sdk_not_supported')
    })

    // Note: inner.getContextUsage() throwing is NOT handled here — ScopedRuntimeSession
    // is a transparent proxy; LongLivedSession.getContextUsage() catches errors.
  })

  it('close() proceeds without delay when inner.close() resolves within grace', async () => {
    const inner = {
      ...createMockSession(),
      async close() {
        // Quick resolve
        await Promise.resolve()
      },
    }
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    const start = Date.now()
    await wrapped.close()
    const elapsed = Date.now() - start

    // Should complete quickly, not wait for the full grace period
    expect(elapsed).toBeLessThan(100)
    expect(scope.killCalls).toBe(0)
    expect(scope.closeCalls).toBe(1)
  })
})
