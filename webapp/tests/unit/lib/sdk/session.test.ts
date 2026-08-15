import { describe, expect, it, vi } from 'vitest'
import { SessionModule } from '@/lib/sdk/modules/session.js'

describe('SessionModule central Session contract', () => {
  it('lists central Sessions with independent desired and last-known filters', async () => {
    const post = vi.fn().mockResolvedValue({ items: [] })
    const session = new SessionModule({ post } as never)

    await session.list({
      taskId: 'task-1',
      computerId: 'computer-a',
      desiredState: 'active',
      lastStatus: 'idle',
    })

    expect(post).toHaveBeenCalledWith('session/list', {
      taskId: 'task-1',
      computerId: 'computer-a',
      desiredState: 'active',
      lastStatus: 'idle',
    })
  })

  it('queries transient status with sessionId only and validates the response', async () => {
    const post = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      runtimePresent: true,
      lastStatus: 'idle',
      workdir: '/tmp/exact cwd',
    })
    const session = new SessionModule({ post } as never)

    await expect(session.status({ sessionId: 'session-1' })).resolves.toMatchObject({
      workdir: '/tmp/exact cwd',
    })
    expect(post).toHaveBeenCalledWith('session/status', { sessionId: 'session-1' })

    post.mockResolvedValueOnce({
      sessionId: 'session-1',
      runtimePresent: true,
      lastStatus: 'idle',
    })
    await expect(session.status({ sessionId: 'session-1' })).rejects.toThrow()
  })

  it('gets and mutates a Session by canonical sessionId', async () => {
    const row = {
      id: 'session-1',
      taskId: 'task-1',
      agentId: 'agent-1',
      computerId: 'computer-1',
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

    await session.get({ sessionId: 'session-1' })
    await session.close({ sessionId: 'session-1' })
    await session.abandon({ sessionId: 'session-1' })
    await session.interrupt({ sessionId: 'session-1' })

    expect(post.mock.calls).toEqual([
      ['session/get', { sessionId: 'session-1' }],
      ['session/close', { sessionId: 'session-1' }],
      ['session/abandon', { sessionId: 'session-1' }],
      ['session/interrupt', { sessionId: 'session-1' }],
    ])
  })
})

it('rejects malformed central Session list and get responses before they enter stores', async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce({ items: [{ id: 'session-1', taskId: 'task-1' }] })
    .mockResolvedValueOnce({ id: 'session-1', taskId: 'task-1' })
  const session = new SessionModule({ post } as never)

  await expect(session.list()).rejects.toThrow()
  await expect(session.get({ sessionId: 'session-1' })).rejects.toThrow()
})
