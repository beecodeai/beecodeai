import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: vi.fn() }))
vi.mock('../../src/db/agents.js', () => ({ getAgent: vi.fn() }))
vi.mock('../../src/services/agent-session-starter.js', () => ({
  openAgentSessionSlot: vi.fn().mockResolvedValue(undefined),
}))

import { getAgent } from '../../src/db/agents'
import { getTask } from '../../src/db/tasks'
import { openAgentSessionSlot } from '../../src/services/agent-session-starter'
import { TaskSessionCoordinator } from '../../src/services/task-session-coordinator'
import type { SessionRegistry } from '../../src/session/registry'

describe('TaskSessionCoordinator', () => {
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
