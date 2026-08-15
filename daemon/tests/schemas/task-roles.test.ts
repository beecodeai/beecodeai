import { describe, expect, it } from 'vitest'
import { TaskRowSchema } from '../../src/schemas/wire-outbound/tasks'

const task = {
  id: 'repo_1',
  num: 1,
  repoId: 'repo',
  title: 'roles',
  description: '',
  status: 'open' as const,
  agentIds: ['alpha'],
  pausedAgentIds: [],
  executorAgentId: 'alpha',
  reviewerAgentId: 'alpha',
  lastEventId: null,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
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
      executorAgentId: 'alpha',
      reviewerAgentId: 'alpha',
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
