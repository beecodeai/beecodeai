import { describe, expect, it, vi } from 'vitest'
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
})
