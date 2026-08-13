import { describe, expect, it, vi } from 'vitest'
import { SessionModule } from '@/lib/sdk/modules/session.js'

describe('SessionModule central Session contract', () => {
  it('lists central Sessions with independent desired and last-known filters', async () => {
    const post = vi.fn().mockResolvedValue([])
    const session = new SessionModule({ post } as never)

    await session.list({
      task_id: 'task-1',
      computer_id: 'computer-a',
      desired_state: 'active',
      last_status: 'idle',
    })

    expect(post).toHaveBeenCalledWith('session/list', {
      task_id: 'task-1',
      computer_id: 'computer-a',
      desired_state: 'active',
      last_status: 'idle',
    })
  })

  it('gets and mutates a Session by canonical session_id', async () => {
    const row = {
      id: 'session-1',
      task_id: 'task-1',
      agent_id: 'agent-1',
      computer_id: 'computer-1',
      desired_state: 'active',
      desired_reason: null,
      last_status: null,
      last_status_at: null,
      created_at: 1,
      updated_at: 1,
      desired_ended_at: null,
    }
    const post = vi.fn().mockResolvedValueOnce(row).mockResolvedValue({ accepted: true })
    const session = new SessionModule({ post } as never)

    await session.get({ session_id: 'session-1' })
    await session.close({ session_id: 'session-1' })
    await session.abandon({ session_id: 'session-1' })
    await session.interrupt({ session_id: 'session-1' })

    expect(post.mock.calls).toEqual([
      ['session/get', { session_id: 'session-1' }],
      ['session/close', { session_id: 'session-1' }],
      ['session/abandon', { session_id: 'session-1' }],
      ['session/interrupt', { session_id: 'session-1' }],
    ])
  })
})

it('rejects malformed central Session list and get responses before they enter stores', async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce([{ id: 'session-1', task_id: 'task-1' }])
    .mockResolvedValueOnce({ id: 'session-1', task_id: 'task-1' })
  const session = new SessionModule({ post } as never)

  await expect(session.list()).rejects.toThrow()
  await expect(session.get({ session_id: 'session-1' })).rejects.toThrow()
})
