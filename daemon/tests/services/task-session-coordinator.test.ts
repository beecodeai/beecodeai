import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: vi.fn() }))
vi.mock('../../src/db/agents.js', () => ({ getAgent: vi.fn() }))
vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    listSessions: vi.fn(() => []),
    closeSessionIfNull: vi.fn(() => undefined),
  }
})
vi.mock('../../src/services/agent-session-starter.js', () => ({
  openAgentSessionSlot: vi.fn().mockResolvedValue(undefined),
}))

import { getAgent } from '../../src/db/agents'
import { listSessions } from '../../src/db/sessions'
import { getTask } from '../../src/db/tasks'
import { openAgentSessionSlot } from '../../src/services/agent-session-starter'
import { TaskSessionCoordinator } from '../../src/services/task-session-coordinator'
import type { SessionRegistry } from '../../src/session/registry'

describe('TaskSessionCoordinator', () => {
  it('delivers task_closed before stopping sessions so privilege-off is visible immediately', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'task-1',
      status: 'closed',
      agent_ids: ['agent-1'],
    } as any)
    vi.mocked(listSessions).mockReturnValue([
      { id: 'session-1', task_id: 'task-1', agent_id: 'agent-1', ended_at: null },
    ] as any)
    const enqueue = vi.fn()
    const close = vi.fn().mockResolvedValue(undefined)
    const registry = {
      get: vi.fn(() => ({ turnQueue: {} })),
      enqueue,
      close,
    } as unknown as SessionRegistry
    const coordinator = new TaskSessionCoordinator(registry)
    const event = {
      id: 1,
      task_id: 'task-1',
      type: 'task_closed' as const,
      author_id: 'boss',
      author_type: 'human' as const,
      author_task_id: null,
      created_at: 1,
    }

    await coordinator.onTaskEventsCommitted([event])

    expect(enqueue).toHaveBeenCalledWith('session-1', event)
    expect(close).toHaveBeenCalledWith('session-1', { closeCause: 'task_lifecycle' })
    expect(enqueue.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0])
  })

  it('can explicitly ensure one agent session is ready', async () => {
    const coordinator = new TaskSessionCoordinator({} as SessionRegistry)
    const wakeAgentSession = vi.fn().mockResolvedValue(undefined)
    ;(coordinator as unknown as { wakeAgentSession: typeof wakeAgentSession }).wakeAgentSession =
      wakeAgentSession

    await coordinator.ensureAgentSessionReady('task-1', 'agent-1')

    expect(wakeAgentSession).toHaveBeenCalledWith('task-1', 'agent-1')
  })

  it('does not open a runtime session for an external delivery agent', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'task-1',
      status: 'open',
      agent_ids: ['external-reviewer'],
    } as any)
    vi.mocked(getAgent).mockReturnValue({
      id: 'external-reviewer',
      message_delivery_mode: 'external',
    } as any)
    const coordinator = new TaskSessionCoordinator({} as SessionRegistry)

    await coordinator.ensureAgentSessionReady('task-1', 'external-reviewer')

    expect(openAgentSessionSlot).not.toHaveBeenCalled()
  })
})
