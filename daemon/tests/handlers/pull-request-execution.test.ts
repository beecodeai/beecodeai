import { describe, expect, it, vi } from 'vitest'
import { createPullRequestExecutionHandlers } from '../../src/handlers/pull-request-execution'

const ctx = { requestId: 'request-1' }

function operations() {
  return {
    view: vi.fn(async () => ({ title: 'PR', state: 'open' })),
    merge: vi.fn(async () => ({ outcome: 'merged' as const })),
    viewGlobal: vi.fn(async () => ({ title: 'PR', state: 'open' })),
    mergeGlobal: vi.fn(async () => ({ outcome: 'merged' as const })),
  }
}

describe('daemon pull request execution handlers', () => {
  it.each(['view', 'merge'] as const)(
    'accepts only canonical sessionId and url for %s',
    async (name) => {
      const ops = operations()
      const handler = createPullRequestExecutionHandlers(ops)[name]

      await expect(
        handler(ctx, { sessionId: 434159, url: 'https://github.com/acme/repo/pull/7' }),
      ).resolves.toEqual(name === 'view' ? { title: 'PR', state: 'open' } : { outcome: 'merged' })
      expect(ops[name]).toHaveBeenCalledWith(434159, 'https://github.com/acme/repo/pull/7')

      for (const invalid of [
        { sessionId: '', url: 'https://github.com/acme/repo/pull/7' },
        { sessionId: 0, url: 'https://github.com/acme/repo/pull/7' },
        { sessionId: 434159, url: 'not-a-url' },
        { sessionId: 434159, url: 'https://github.com/acme/repo/pull/7', taskId: 1017 },
      ]) {
        await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
      }
    },
  )

  it('routes requests without sessionId to global handlers', async () => {
    const ops = operations()
    const handlers = createPullRequestExecutionHandlers(ops)
    await expect(
      handlers.view(ctx, { url: 'https://github.com/acme/repo/pull/7' }),
    ).resolves.toEqual({
      title: 'PR',
      state: 'open',
    })
    await expect(
      handlers.merge(ctx, { url: 'https://github.com/acme/repo/pull/7' }),
    ).resolves.toEqual({
      outcome: 'merged',
    })
    expect(ops.viewGlobal).toHaveBeenCalledWith('https://github.com/acme/repo/pull/7')
    expect(ops.mergeGlobal).toHaveBeenCalledWith('https://github.com/acme/repo/pull/7')
  })
})
