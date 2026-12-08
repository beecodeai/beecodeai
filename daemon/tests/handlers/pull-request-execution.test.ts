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

function snapshot() {
  return {
    title: 'PR',
    body: 'PR body',
    state: 'open' as const,
    author: null,
    isDraft: false,
    head: { label: 'feature', sha: 'abc123' },
    base: { label: 'main' },
    updatedAt: 10,
    mergeable: true,
    mergeState: 'mergeable' as const,
    mergeConditions: [],
    changeSummary: { status: 'unavailable' as const, reason: 'not computed' },
  }
}

function statusResult() {
  return { state: 'open' as const, base: { label: 'main' } }
}

function mergeResult() {
  return {
    outcome: 'merged' as const,
    cliSucceeded: true,
    cliFailureReason: null,
    diagnostic: null,
    snapshot: snapshot(),
  }
}

function operations() {
  return {
    view: vi.fn(async () => snapshot()),
    status: vi.fn(async () => statusResult()),
    merge: vi.fn(async () => mergeResult()),
    create: vi.fn(async () => ({ canonicalUrl: 'https://github.com/acme/repo/pull/9' })),
    list: vi.fn(async () => ({ items: [], hasMore: false })),
    viewGlobal: vi.fn(async () => snapshot()),
    statusGlobal: vi.fn(async () => statusResult()),
    mergeGlobal: vi.fn(async () => mergeResult()),
  }
}

describe('daemon pull request execution handlers', () => {
  it.each(['view', 'status', 'merge'] as const)(
    'accepts canonical sessionId and resolved ref for %s',
    async (name) => {
      const ops = operations()
      const handler = createPullRequestExecutionHandlers(ops)[name]

      const expected =
        name === 'merge' ? mergeResult() : name === 'status' ? statusResult() : snapshot()
      await expect(handler(ctx, { sessionId: 434159, ref })).resolves.toEqual(expected)
      expect(ops[name]).toHaveBeenCalledWith(434159, ref)

      for (const invalid of [
        { sessionId: '', ref },
        { sessionId: 0, ref },
        { sessionId: 434159, ref: { ...ref, canonicalUrl: 'not-a-url' } },
        { sessionId: 434159, ref: { ...ref, platform: 'bitbucket' } },
        { sessionId: 434159, ref: { ...ref, number: 0 } },
        { sessionId: 434159, url: 'https://github.com/acme/repo/pull/7' },
      ]) {
        await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
      }
    },
  )

  it('ignores unknown inbound fields and routes requests without sessionId to global handlers', async () => {
    const ops = operations()
    const handlers = createPullRequestExecutionHandlers(ops)
    await expect(handlers.view(ctx, { ref, taskId: 1017 } as never)).resolves.toEqual(snapshot())
    await expect(handlers.status(ctx, { ref })).resolves.toEqual(statusResult())
    await expect(handlers.merge(ctx, { ref })).resolves.toEqual(mergeResult())
    expect(ops.viewGlobal).toHaveBeenCalledWith(ref)
    expect(ops.statusGlobal).toHaveBeenCalledWith(ref)
    expect(ops.mergeGlobal).toHaveBeenCalledWith(ref)
  })

  it('forwards an explicit create target and rejects a target without head/base', async () => {
    const ops = operations()
    const handler = createPullRequestExecutionHandlers(ops).create

    await expect(
      handler(ctx, {
        sessionId: 434159,
        title: 'T',
        head: 'feature',
        base: 'main',
        draft: false,
        target: { host: 'github.com', repositoryPath: 'acme/other' },
      }),
    ).resolves.toEqual({ canonicalUrl: 'https://github.com/acme/repo/pull/9' })
    expect(ops.create).toHaveBeenCalledWith(434159, {
      title: 'T',
      head: 'feature',
      base: 'main',
      draft: false,
      target: { host: 'github.com', repositoryPath: 'acme/other' },
    })

    for (const invalid of [
      {
        sessionId: 434159,
        title: 'T',
        base: 'main',
        draft: false,
        target: { host: 'github.com', repositoryPath: 'acme/other' },
      },
      {
        sessionId: 434159,
        title: 'T',
        head: 'feature',
        draft: false,
        target: { host: 'github.com', repositoryPath: 'acme/other' },
      },
      {
        sessionId: 434159,
        title: 'T',
        head: 'feature',
        base: 'main',
        draft: false,
        target: { host: '', repositoryPath: 'acme/other' },
      },
    ]) {
      await expect(handler(ctx, invalid)).rejects.toMatchObject({ code: 'InvalidParams' })
    }
  })

  it('accepts a list request, ignores unknown fields, and forwards the normalized input', async () => {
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
        taskId: 1,
      } as never),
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
