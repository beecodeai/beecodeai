import { describe, expect, it } from 'vitest'
import { toTaskEventResponse } from '../../src/handlers/task-event-query'

describe('task event query role changes', () => {
  it('reads changes_json as the event truth and does not revive legacy arrays', () => {
    const event = toTaskEventResponse(
      {
        id: 3,
        taskId: 'repo_1',
        type: 'agents_updated',
        authorId: null,
        authorType: 'human',
        authorTaskId: null,
        createdAt: 5,
        content: null,
        oldTitle: null,
        newTitle: null,
        agentsAdded: JSON.stringify(['legacy-agent']),
        agentsPaused: null,
        agentsRemoved: null,
        changesJson: JSON.stringify([
          { action: 'assign_agent', agent_id: 'alpha' },
          { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
        ]),
        relatedTaskId: null,
        oldStage: null,
        newStage: null,
      },
      'repo',
    )

    expect(event).toMatchObject({
      type: 'agents_updated',
      changes: [
        { action: 'assign_agent', agent_id: 'alpha' },
        { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
      ],
    })
    expect(event).not.toHaveProperty('added')
  })
})
