import { describe, expect, it } from 'vitest'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import {
  agentChangeConflictsWith,
  agentChangesEqual,
  toggleMentionedAgentRole,
} from '@/lib/task-agent-changes.js'

const pauseA: TaskAgentChange = { action: 'pause_agent', agentId: 1 }
const resumeA: TaskAgentChange = { action: 'resume_agent', agentId: 1 }
const pauseB: TaskAgentChange = { action: 'pause_agent', agentId: 2 }
const executorA: TaskAgentChange = { action: 'assign_role', role: 'executor', toAgentId: 1 }
const executorB: TaskAgentChange = { action: 'assign_role', role: 'executor', toAgentId: 2 }
const reviewerA: TaskAgentChange = { action: 'assign_role', role: 'reviewer', toAgentId: 1 }

describe('agent change set semantics', () => {
  it('identifies identical changes only as equal', () => {
    expect(agentChangesEqual(pauseA, { ...pauseA })).toBe(true)
    expect(agentChangesEqual(pauseA, resumeA)).toBe(false)
    expect(agentChangesEqual(pauseA, pauseB)).toBe(false)
    expect(agentChangesEqual(executorA, executorB)).toBe(false)
    expect(agentChangesEqual(executorA, reviewerA)).toBe(false)
  })

  it('conflicts on the same member and on the same role', () => {
    expect(agentChangeConflictsWith(resumeA, pauseA)).toBe(true)
    expect(agentChangeConflictsWith(pauseB, pauseA)).toBe(false)
    expect(agentChangeConflictsWith(executorB, executorA)).toBe(true)
    expect(agentChangeConflictsWith(reviewerA, executorA)).toBe(false)
    expect(agentChangeConflictsWith(executorA, pauseA)).toBe(false)
    expect(agentChangeConflictsWith(pauseA, executorA)).toBe(false)
  })

  it('stages and cancels both mentioned nonmember roles independently', () => {
    const staged = toggleMentionedAgentRole([reviewerA], 2, 'executor')
    expect(staged).toEqual([reviewerA, { action: 'assign_role', role: 'executor', toAgentId: 2 }])

    const both = toggleMentionedAgentRole(staged, 2, 'reviewer')
    expect(both).toEqual([
      { action: 'assign_role', role: 'executor', toAgentId: 2 },
      { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
    ])

    expect(toggleMentionedAgentRole(both, 2, 'reviewer')).toEqual([
      { action: 'assign_role', role: 'executor', toAgentId: 2 },
    ])
  })
})
