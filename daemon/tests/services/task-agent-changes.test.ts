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
    const plan = planAgentChanges(emptyTask, [{ action: 'assign_agent', agentId: 655691 }])

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agentId: 655691 },
      { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 655691 },
      { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 655691 },
    ])
    expect(plan.task).toEqual({
      agentIds: [655691],
      pausedAgentIds: [],
      executorAgentId: 655691,
      reviewerAgentId: 655691,
    })
  })

  it('gives the reviewer role to the second normally assigned member', () => {
    const plan = planAgentChanges(
      {
        ...emptyTask,
        agentIds: [655691],
        executorAgentId: 655691,
        reviewerAgentId: 655691,
      },
      [{ action: 'assign_agent', agentId: 245732 }],
    )

    expect(plan.changes).toEqual([
      { action: 'assign_agent', agentId: 245732 },
      { action: 'assign_role', role: 'reviewer', fromAgentId: 655691, toAgentId: 245732 },
    ])
    expect(plan.task.reviewerAgentId).toBe(245732)
  })

  it('keeps the other role holder when the second member receives an explicit role', () => {
    const plan = planAgentChanges(
      {
        ...emptyTask,
        agentIds: [655691],
        executorAgentId: 655691,
        reviewerAgentId: 655691,
      },
      [
        { action: 'assign_agent', agentId: 245732 },
        { action: 'assign_role', role: 'executor', toAgentId: 245732 },
      ],
    )

    expect(plan.task).toEqual({
      agentIds: [655691, 245732],
      pausedAgentIds: [],
      executorAgentId: 245732,
      reviewerAgentId: 655691,
    })
  })

  it('fills an unspecified empty-task role from a different mentioned member', () => {
    const plan = planAgentChanges(emptyTask, [
      { action: 'assign_agent', agentId: 655691 },
      { action: 'assign_agent', agentId: 245732 },
      { action: 'assign_role', role: 'executor', toAgentId: 245732 },
    ])

    expect(plan.task).toEqual({
      agentIds: [655691, 245732],
      pausedAgentIds: [],
      executorAgentId: 245732,
      reviewerAgentId: 655691,
    })
  })

  it('requires a same-request role handoff before removing a role holder', () => {
    const task = {
      ...emptyTask,
      agentIds: [655691, 245732, 578610],
      executorAgentId: 655691,
      reviewerAgentId: 245732,
    }

    expect(() => planAgentChanges(task, [{ action: 'remove_agent', agentId: 655691 }])).toThrow(
      /RoleHandoffRequired/,
    )

    const plan = planAgentChanges(task, [
      { action: 'remove_agent', agentId: 655691 },
      { action: 'assign_role', role: 'executor', toAgentId: 578610 },
    ])
    expect(plan.changes).toEqual([
      { action: 'assign_role', role: 'executor', fromAgentId: 655691, toAgentId: 578610 },
      { action: 'remove_agent', agentId: 655691, fromStatus: 'active' },
    ])
  })

  it('preserves a paused successor during handoff and removal', () => {
    const task = {
      ...emptyTask,
      agentIds: [655691, 245732],
      pausedAgentIds: [578610],
      executorAgentId: 655691,
      reviewerAgentId: 245732,
    }

    const plan = planAgentChanges(task, [
      { action: 'assign_role', role: 'executor', toAgentId: 578610 },
      { action: 'remove_agent', agentId: 655691 },
    ])

    expect(plan.task).toEqual({
      agentIds: [245732],
      pausedAgentIds: [578610],
      executorAgentId: 578610,
      reviewerAgentId: 245732,
    })
  })

  it('emits no event changes for a retry that already reached its target', () => {
    const task = {
      ...emptyTask,
      agentIds: [655691],
      executorAgentId: 655691,
      reviewerAgentId: 655691,
    }

    const plan = planAgentChanges(task, [{ action: 'assign_agent', agentId: 655691 }])

    expect(plan.changes).toEqual([])
    expect(plan.task).toEqual(task)
  })
})
