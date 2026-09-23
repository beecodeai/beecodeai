import { describe, expect, it, vi } from 'vitest'
import { createPullRequestExecutionHandlers } from '../../src/handlers/pull-request-execution'
import type { ResolvedPullRequestUrl } from '../../src/services/pull-request-adapter-types'

const ctx = { requestId: 'request-1' }
const ref: ResolvedPullRequestUrl = {
  platform: 'github',
  host: 'github.com',
  repositoryPath: 'acme/repo',
  number: 7,
  canonicalUrl: 'https://github.com/acme/repo/pull/7',
}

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
    'accepts only canonical sessionId and resolved ref for %s',
    async (name) => {
      const ops = operations()
      const handler = createPullRequestExecutionHandlers(ops)[name]

      const expected =
        name === 'merge'
          ? { outcome: 'merged' }
          : name === 'status'
            ? { state: 'open', base: { label: 'main' } }
            : { title: 'PR', state: 'open' }
      await expect(handler(ctx, { sessionId: 434159, ref })).resolves.toEqual(expected)
      expect(ops[name]).toHaveBeenCalledWith(434159, ref)

      for (const invalid of [
        { sessionId: '', ref },
        { sessionId: 0, ref },
        { sessionId: 434159, ref: { ...ref, canonicalUrl: 'not-a-url' } },
        { sessionId: 434159, ref: { ...ref, platform: 'bitbucket' } },
        { sessionId: 434159, ref: { ...ref, number: 0 } },
        { sessionId: 434159, ref, taskId: 1017 },
        { sessionId: 434159, url: 'https://github.com/acme/repo/pull/7' },
      ]) {
        await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
      }
    },
  )

  it('routes requests without sessionId to global handlers', async () => {
    const ops = operations()
    const handlers = createPullRequestExecutionHandlers(ops)
    await expect(handlers.view(ctx, { ref })).resolves.toEqual({
      title: 'PR',
      state: 'open',
    })
    await expect(handlers.status(ctx, { ref })).resolves.toEqual({
      state: 'open',
      base: { label: 'main' },
    })
    await expect(handlers.merge(ctx, { ref })).resolves.toEqual({
      outcome: 'merged',
    })
    expect(ops.viewGlobal).toHaveBeenCalledWith(ref)
    expect(ops.statusGlobal).toHaveBeenCalledWith(ref)
    expect(ops.mergeGlobal).toHaveBeenCalledWith(ref)
  })

  it('accepts a strict list request and forwards the normalized input', async () => {
    const ops = {
      ...operations(),
      list: vi.fn(async () => ({ items: [], hasMore: false })),
    }
    const handler = createPullRequestExecutionHandlers(ops).list

    await expect(
      handler(ctx, {
        sessionId: 434159,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        author: 'dev',
        labels: ['bug'],
        createdAfter: '2026-09-01',
        limit: 30,
      }),
    ).resolves.toEqual({ items: [], hasMore: false })
    expect(ops.list).toHaveBeenCalledWith(434159, {
      host: 'github.com',
      repositoryPath: 'acme/repo',
      state: 'open',
      author: 'dev',
      labels: ['bug'],
      createdAfter: '2026-09-01',
      limit: 30,
    })

    for (const invalid of [
      { sessionId: 434159, host: '', repositoryPath: 'acme/repo', state: 'open', limit: 30 },
      {
        sessionId: 434159,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 0,
      },
      {
        sessionId: 434159,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 101,
      },
      {
        sessionId: 434159,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        limit: 30,
        taskId: 1,
      },
      { sessionId: 434159, host: 'github.com', repositoryPath: 'acme/repo', state: 'open' },
      {
        sessionId: 434159,
        host: 'github.com',
        repositoryPath: 'acme/repo',
        state: 'wat',
        limit: 30,
      },
    ]) {
      await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
    }
  })
})
