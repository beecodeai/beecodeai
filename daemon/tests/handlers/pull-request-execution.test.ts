import { describe, expect, it, vi } from 'vitest'
import { createPullRequestExecutionHandlers } from '../../src/handlers/pull-request-execution'

const ctx = { requestId: 'request-1' }

function operations() {
  return {
    view: vi.fn(async () => ({ title: 'PR', state: 'open' })),
    status: vi.fn(async () => ({ state: 'open', base: { label: 'main' } })),
    merge: vi.fn(async () => ({ outcome: 'merged' as const })),
    viewGlobal: vi.fn(async () => ({ title: 'PR', state: 'open' })),
    statusGlobal: vi.fn(async () => ({ state: 'open', base: { label: 'main' } })),
    mergeGlobal: vi.fn(async () => ({ outcome: 'merged' as const })),
  }
}

describe('daemon pull request execution handlers', () => {
  it.each(['view', 'status', 'merge'] as const)(
    'accepts only canonical sessionId and url for %s',
    async (name) => {
      const ops = operations()
      const handler = createPullRequestExecutionHandlers(ops)[name]

      const expected =
        name === 'merge'
          ? { outcome: 'merged' }
          : name === 'status'
            ? { state: 'open', base: { label: 'main' } }
            : { title: 'PR', state: 'open' }
      await expect(
        handler(ctx, { sessionId: 434159, url: 'https://github.com/acme/repo/pull/7' }),
      ).resolves.toEqual(expected)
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
      handlers.status(ctx, { url: 'https://github.com/acme/repo/pull/7' }),
    ).resolves.toEqual({ state: 'open', base: { label: 'main' } })
    await expect(
      handlers.merge(ctx, { url: 'https://github.com/acme/repo/pull/7' }),
    ).resolves.toEqual({
      outcome: 'merged',
    })
    expect(ops.viewGlobal).toHaveBeenCalledWith('https://github.com/acme/repo/pull/7')
    expect(ops.statusGlobal).toHaveBeenCalledWith('https://github.com/acme/repo/pull/7')
    expect(ops.mergeGlobal).toHaveBeenCalledWith('https://github.com/acme/repo/pull/7')
  })
})
