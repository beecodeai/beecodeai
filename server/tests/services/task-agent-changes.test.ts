import { describe, expect, it } from 'vitest'
import { planAgentChanges } from '../../src/services/task-agent-changes'

const emptyTask = {
  agent_ids: [],
  paused_agent_ids: [],
  executor_agent_id: null,
  reviewer_agent_id: null,
}

describe('planAgentChanges', () => {
  it('assigns both roles to the first member', () => {
    const plan = planAgentChanges(emptyTask, [{ action: 'assign_agent', agent_id: 'alpha' }])

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agent_id: 'alpha' },
      { action: 'assign_role', role: 'executor', from_agent_id: null, to_agent_id: 'alpha' },
      { action: 'assign_role', role: 'reviewer', from_agent_id: null, to_agent_id: 'alpha' },
    ])
    expect(plan.task).toEqual({
      agent_ids: ['alpha'],
      paused_agent_ids: [],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'alpha',
    })
  })

  it('gives the reviewer role to the second normally assigned member', () => {
    const plan = planAgentChanges(
      {
        ...emptyTask,
        agent_ids: ['alpha'],
        executor_agent_id: 'alpha',
        reviewer_agent_id: 'alpha',
      },
      [{ action: 'assign_agent', agent_id: 'beta' }],
    )

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agent_id: 'beta' },
      { action: 'assign_role', role: 'reviewer', from_agent_id: 'alpha', to_agent_id: 'beta' },
    ])
    expect(plan.task.reviewer_agent_id).toBe('beta')
  })

  it('requires a same-request role handoff before removing a role holder', () => {
    const task = {
      ...emptyTask,
      agent_ids: ['alpha', 'beta', 'gamma'],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'beta',
    }

    expect(() => planAgentChanges(task, [{ action: 'remove_agent', agent_id: 'alpha' }])).toThrow(
      /RoleHandoffRequired/,
    )

    const plan = planAgentChanges(task, [
      { action: 'remove_agent', agent_id: 'alpha' },
      { action: 'assign_role', role: 'executor', to_agent_id: 'gamma' },
    ])
    expect(plan.changes).toEqual([
      { action: 'assign_role', role: 'executor', from_agent_id: 'alpha', to_agent_id: 'gamma' },
      { action: 'remove_agent', agent_id: 'alpha', from_status: 'active' },
    ])
  })

  it('preserves a paused successor during handoff and removal', () => {
    const task = {
      ...emptyTask,
      agent_ids: ['alpha', 'beta'],
      paused_agent_ids: ['gamma'],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'beta',
    }

    const plan = planAgentChanges(task, [
      { action: 'assign_role', role: 'executor', to_agent_id: 'gamma' },
      { action: 'remove_agent', agent_id: 'alpha' },
    ])

    expect(plan.task).toEqual({
      agent_ids: ['beta'],
      paused_agent_ids: ['gamma'],
      executor_agent_id: 'gamma',
      reviewer_agent_id: 'beta',
    })
  })

  it('emits no event changes for a retry that already reached its target', () => {
    const task = {
      ...emptyTask,
      agent_ids: ['alpha'],
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'alpha',
    }

    const plan = planAgentChanges(task, [{ action: 'assign_agent', agent_id: 'alpha' }])

    expect(plan.changes).toEqual([])
    expect(plan.task).toEqual(task)
  })
})
