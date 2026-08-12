import { describe, expect, it } from 'vitest'
import { applyEventToTask } from '../../src/handlers/task-event-projection'

describe('agents_updated changes projection', () => {
  it('projects canonical changes in order, including roles', () => {
    const updated = applyEventToTask(
      {
        id: 9,
        task_id: 'repo_1',
        type: 'agents_updated',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: 10,
        changes: [
          { action: 'assign_agent', agent_id: 'beta' },
          { action: 'assign_role', role: 'executor', from_agent_id: 'alpha', to_agent_id: 'beta' },
          { action: 'pause_agent', agent_id: 'alpha', from_status: 'active', to_status: 'paused' },
        ],
      } as never,
      {
        id: 'repo_1',
        agentIds: JSON.stringify(['alpha']),
        pausedAgentIds: '[]',
        executorAgentId: 'alpha',
        reviewerAgentId: 'alpha',
      } as never,
    )

    expect(updated).toMatchObject({
      agentIds: JSON.stringify(['beta']),
      pausedAgentIds: JSON.stringify(['alpha']),
      executorAgentId: 'beta',
      reviewerAgentId: 'alpha',
    })
  })

  it('rejects a corrupted role handoff instead of silently projecting it', () => {
    expect(() =>
      applyEventToTask(
        {
          id: 9,
          task_id: 'repo_1',
          type: 'agents_updated',
          author_id: null,
          author_type: 'human',
          author_task_id: null,
          created_at: 10,
          changes: [
            {
              action: 'assign_role',
              role: 'executor',
              from_agent_id: 'not-alpha',
              to_agent_id: 'beta',
            },
          ],
        } as never,
        {
          id: 'repo_1',
          agentIds: JSON.stringify(['alpha', 'beta']),
          pausedAgentIds: '[]',
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
        } as never,
      ),
    ).toThrow(/from_agent_id/)
  })

  it('materializes legacy null roles before validating a canonical role change', () => {
    const updated = applyEventToTask(
      {
        id: 9,
        task_id: 'repo_1',
        type: 'agents_updated',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: 10,
        changes: [
          { action: 'assign_agent', agent_id: 'beta' },
          {
            action: 'assign_role',
            role: 'reviewer',
            from_agent_id: 'alpha',
            to_agent_id: 'beta',
          },
        ],
      } as never,
      {
        id: 'repo_1',
        agentIds: JSON.stringify(['alpha']),
        pausedAgentIds: '[]',
        executorAgentId: null,
        reviewerAgentId: null,
      } as never,
    )

    expect(updated).toMatchObject({
      agentIds: JSON.stringify(['alpha', 'beta']),
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    })
  })
})
