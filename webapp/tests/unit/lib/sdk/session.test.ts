import { describe, expect, it, vi } from 'vitest'
import { SessionModule } from '@/lib/sdk/modules/session.js'

describe('SessionModule central Session contract', () => {
  it('lists central Sessions with independent desired and last-known filters', async () => {
    const post = vi.fn().mockResolvedValue({ items: [] })
    const session = new SessionModule({ post } as never)

    await session.list({
      taskId: 101,
      computerId: 31,
      desiredState: 'active',
      lastStatus: 'idle',
    })

    expect(post).toHaveBeenCalledWith('session/list', {
      taskId: 101,
      computerId: 31,
      desiredState: 'active',
      lastStatus: 'idle',
    })
  })

  it('queries transient status with sessionId only and validates the response', async () => {
    const post = vi.fn().mockResolvedValue({
      sessionId: 11,
      runtimePresent: true,
      lastStatus: 'idle',
      workdir: '/tmp/exact cwd',
    })
    const session = new SessionModule({ post } as never)

    await expect(session.status({ sessionId: 11 })).resolves.toMatchObject({
      workdir: '/tmp/exact cwd',
    })
    expect(post).toHaveBeenCalledWith('session/status', { sessionId: 11 })

    post.mockResolvedValueOnce({
      sessionId: 11,
      runtimePresent: true,
      lastStatus: 'idle',
    })
    await expect(session.status({ sessionId: 11 })).rejects.toThrow()
  })

  it('defaults new Session pages to 50 and validates the envelope', async () => {
    const post = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null, hasMore: false, total: 0 })
    const session = new SessionModule({ post } as never)
    await session.listPage({ taskIds: [101], latestPerTaskAgent: true })
    expect(post).toHaveBeenCalledWith('session/list', {
      taskIds: [101],
      latestPerTaskAgent: true,
      limit: 50,
    })
  })

  it('gets and mutates a Session by canonical sessionId', async () => {
    const row = {
      id: 11,
      taskId: 101,
      agentId: 21,
      computerId: 31,
      desiredState: 'active',
      desiredReason: null,
      lastStatus: null,
      lastStatusAt: null,
      createdAt: 1,
      updatedAt: 1,
      desiredEndedAt: null,
    }
    const post = vi.fn().mockResolvedValueOnce(row).mockResolvedValue({ accepted: true })
    const session = new SessionModule({ post } as never)

    await session.get({ sessionId: 11 })
    await session.close({ sessionId: 11 })
    await session.abandon({ sessionId: 11 })
    await session.interrupt({ sessionId: 11 })

    expect(post.mock.calls).toEqual([
      ['session/get', { sessionId: 11 }],
      ['session/close', { sessionId: 11 }],
      ['session/abandon', { sessionId: 11 }],
      ['session/interrupt', { sessionId: 11 }],
    ])
  })
})

it('rejects malformed central Session list and get responses before they enter stores', async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce({ items: [{ id: 11, taskId: 101 }] })
    .mockResolvedValueOnce({ id: 11, taskId: 101 })
  const session = new SessionModule({ post } as never)

  await expect(session.list()).rejects.toThrow()
  await expect(session.get({ sessionId: 11 })).rejects.toThrow()
})
