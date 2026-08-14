import { describe, expect, it } from 'vitest'
import { planAgentChanges } from '../../src/services/task-agent-changes'

const emptyTask = {
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
}

describe('planAgentChanges', () => {
  it('assigns both roles to the first member', () => {
    const plan = planAgentChanges(emptyTask, [{ action: 'assign_agent', agentId: 'alpha' }])

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agentId: 'alpha' },
      { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'alpha' },
      { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'alpha' },
    ])
    expect(plan.task).toEqual({
      agentIds: ['alpha'],
      pausedAgentIds: [],
      executorAgentId: 'alpha',
      reviewerAgentId: 'alpha',
    })
  })

  it('gives the reviewer role to the second normally assigned member', () => {
    const plan = planAgentChanges(
      {
        ...emptyTask,
        agentIds: ['alpha'],
        executorAgentId: 'alpha',
        reviewerAgentId: 'alpha',
      },
      [{ action: 'assign_agent', agentId: 'beta' }],
    )

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agentId: 'beta' },
      { action: 'assign_role', role: 'reviewer', fromAgentId: 'alpha', toAgentId: 'beta' },
    ])
    expect(plan.task.reviewerAgentId).toBe('beta')
  })

  it('requires a same-request role handoff before removing a role holder', () => {
    const task = {
      ...emptyTask,
      agentIds: ['alpha', 'beta', 'gamma'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }

    expect(() => planAgentChanges(task, [{ action: 'remove_agent', agentId: 'alpha' }])).toThrow(
      /RoleHandoffRequired/,
    )

    const plan = planAgentChanges(task, [
      { action: 'remove_agent', agentId: 'alpha' },
      { action: 'assign_role', role: 'executor', toAgentId: 'gamma' },
    ])
    expect(plan.changes).toEqual([
      { action: 'assign_role', role: 'executor', fromAgentId: 'alpha', toAgentId: 'gamma' },
      { action: 'remove_agent', agentId: 'alpha', fromStatus: 'active' },
    ])
  })

  it('preserves a paused successor during handoff and removal', () => {
    const task = {
      ...emptyTask,
      agentIds: ['alpha', 'beta'],
      pausedAgentIds: ['gamma'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }

    const plan = planAgentChanges(task, [
      { action: 'assign_role', role: 'executor', toAgentId: 'gamma' },
      { action: 'remove_agent', agentId: 'alpha' },
    ])

    expect(plan.task).toEqual({
      agentIds: ['beta'],
      pausedAgentIds: ['gamma'],
      executorAgentId: 'gamma',
      reviewerAgentId: 'beta',
    })
  })

  it('emits no event changes for a retry that already reached its target', () => {
    const task = {
      ...emptyTask,
      agentIds: ['alpha'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'alpha',
    }

    const plan = planAgentChanges(task, [{ action: 'assign_agent', agentId: 'alpha' }])

    expect(plan.changes).toEqual([])
    expect(plan.task).toEqual(task)
  })
})
