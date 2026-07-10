/**
 * src/resources/scoped-session.ts 单元测试
 */
import { describe, expect, it, vi } from 'vitest'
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
  it('delegates sessionId from inner session', () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)
    expect(wrapped.sessionId).toBe('test-session')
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

  it('calls scope.kill() and scope.close() on messages() finally', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    for await (const _msg of wrapped.messages()) {
      // consume
    }

    expect(scope.killCalls).toBe(1)
    expect(scope.closeCalls).toBe(1)
  })

  it('calls scope.kill() and scope.close() on explicit close()', async () => {
    const inner = createMockSession()
    const scope = createMockScope()
    const wrapped = new ScopedRuntimeSession(inner, scope)

    await wrapped.close()

    expect(inner.closeCalled).toBe(true)
    expect(scope.killCalls).toBe(1)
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

    // scope.kill() and scope.close() should be called exactly once
    expect(scope.killCalls).toBe(1)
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
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Should not throw
    await wrapped.close()

    // Cleanup should still run despite inner.close() failing
    expect(scope.killCalls).toBe(1)
    expect(scope.closeCalls).toBe(1)
    // Warn should be called with session id
    expect(warnSpy).toHaveBeenCalled()
    const warnCall = warnSpy.mock.calls.find((c) => String(c[0]).includes('inner.close() failed'))
    expect(warnCall).toBeDefined()
    expect(String(warnCall?.[0])).toContain('session=test-session')

    warnSpy.mockRestore()
  })
})
