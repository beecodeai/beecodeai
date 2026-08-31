import { describe, expect, it } from 'vitest'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { agentChangeConflictsWith, agentChangesEqual } from '@/lib/task-agent-changes.js'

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
})
