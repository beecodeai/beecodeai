import { describe, expect, it } from 'vitest'
import { TaskRowSchema } from '../../src/schemas/wire-outbound/tasks'

const task = {
  id: 1001,
  repoId: 681312,
  title: 'roles',
  description: '',
  status: 'open' as const,
  agentIds: [655691],
  pausedAgentIds: [],
  executorAgentId: 655691,
  reviewerAgentId: 655691,
  lastEventId: null,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
  isPinned: false,
  recurrenceRule: null,
  dtstart: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
  nextRunAt: null,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  credentialIds: [],
  referencedRepoIds: [],
}

describe('TaskRowSchema roles', () => {
  it('returns both nullable current role snapshots', () => {
    expect(TaskRowSchema.parse(task)).toMatchObject({
      executorAgentId: 655691,
      reviewerAgentId: 655691,
    })
  })

  it('normalizes pre-migration snapshots to explicit null role fields', () => {
    expect(
      TaskRowSchema.parse({
        ...task,
        agentIds: [],
        executorAgentId: undefined,
        reviewerAgentId: undefined,
      }),
    ).toMatchObject({ executorAgentId: null, reviewerAgentId: null })
    expect(
      TaskRowSchema.parse({
        ...task,
        agentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      }),
    ).toMatchObject({ executorAgentId: null, reviewerAgentId: null })
  })
})
