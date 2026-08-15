import { describe, expect, it, vi } from 'vitest'
import { createPullRequestExecutionHandlers } from '../../src/handlers/pull-request-execution'

const ctx = { requestId: 'request-1' }

function operations() {
  return {
    view: vi.fn(async () => ({ title: 'PR', state: 'open' })),
    merge: vi.fn(async () => ({ outcome: 'merged' as const })),
  }
}

describe('daemon pull request execution handlers', () => {
  it.each(['view', 'merge'] as const)(
    'accepts only canonical sessionId and url for %s',
    async (name) => {
      const ops = operations()
      const handler = createPullRequestExecutionHandlers(ops)[name]

      await expect(
        handler(ctx, { sessionId: 'session-1', url: 'https://github.com/acme/repo/pull/7' }),
      ).resolves.toEqual(name === 'view' ? { title: 'PR', state: 'open' } : { outcome: 'merged' })
      expect(ops[name]).toHaveBeenCalledWith('session-1', 'https://github.com/acme/repo/pull/7')

      for (const invalid of [
        { sessionId: '', url: 'https://github.com/acme/repo/pull/7' },
        { sessionId: 'task/session', url: 'https://github.com/acme/repo/pull/7' },
        { sessionId: 'session-1', url: 'not-a-url' },
        { sessionId: 'session-1', url: 'https://github.com/acme/repo/pull/7', taskId: 'task-1' },
      ]) {
        await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
      }
    },
  )
})
