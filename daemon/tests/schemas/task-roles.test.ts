import { describe, expect, it } from 'vitest'
import { TaskUpdateAgentsParamsSchema } from '../../src/schemas/wire-inbound/task'
import { TaskRowSchema } from '../../src/schemas/wire-outbound/tasks'

const task = {
  id: 'repo_1',
  num: 1,
  repo_id: 'repo',
  title: 'roles',
  description: '',
  status: 'open' as const,
  agent_ids: ['alpha'],
  paused_agent_ids: [],
  executor_agent_id: 'alpha',
  reviewer_agent_id: 'alpha',
  last_event_id: null,
  created_at: 1,
  updated_at: 1,
  closed_at: null,
  is_recurring: false,
  recurrence_rule: null,
  dtstart: null,
  last_triggered_at: null,
  recurring_agent_ids: [],
  next_run_at: null,
  workflow_stage: 'discussing' as const,
  privileged_mode: false,
  credential_ids: [],
  referenced_repo_ids: [],
}

describe('TaskRowSchema roles', () => {
  it('returns both nullable current role snapshots', () => {
    expect(TaskRowSchema.parse(task)).toMatchObject({
      executor_agent_id: 'alpha',
      reviewer_agent_id: 'alpha',
    })
  })

  it('normalizes pre-migration snapshots to explicit null role fields', () => {
    expect(
      TaskRowSchema.parse({
        ...task,
        agent_ids: [],
        executor_agent_id: undefined,
        reviewer_agent_id: undefined,
      }),
    ).toMatchObject({ executor_agent_id: null, reviewer_agent_id: null })
    expect(
      TaskRowSchema.parse({
        ...task,
        agent_ids: [],
        executor_agent_id: null,
        reviewer_agent_id: null,
      }),
    ).toMatchObject({ executor_agent_id: null, reviewer_agent_id: null })
  })
})

describe('TaskUpdateAgentsParamsSchema roles', () => {
  it('accepts an independent assign_role request', () => {
    expect(
      TaskUpdateAgentsParamsSchema.parse({
        id: 'repo_1',
        changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'alpha' }],
        author_id: 'boss',
        author_type: 'human',
      }),
    ).toMatchObject({
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'alpha' }],
    })
  })
})
