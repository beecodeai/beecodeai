import { describe, expect, it } from 'vitest'
import {
  applyEventToTask,
  type TaskProjectionState,
} from '../../src/handlers/task-event-projection'
import type { TaskEvent } from '../../src/schemas/task-events'

function state(overrides: Partial<TaskProjectionState> = {}): TaskProjectionState {
  return {
    id: 'repo_1',
    status: 'open',
    workflowStage: 'developing',
    agentIds: JSON.stringify(['executor', 'reviewer']),
    pausedAgentIds: '[]',
    executorAgentId: 'executor',
    reviewerAgentId: 'reviewer',
    autoFollowUpEnabled: 1,
    autoFollowUpLastActivityAt: 100,
    ...overrides,
  }
}

function event(overrides: Partial<TaskEvent>): TaskEvent {
  return {
    id: 1,
    task_id: 'repo_1',
    type: 'comment',
    author_id: 'agent-x',
    author_type: 'agent',
    author_task_id: 'other-task',
    created_at: 200,
    content: 'progress',
    ...overrides,
  } as TaskEvent
}

describe('auto follow-up task projection', () => {
  it('re-arms on any Agent comment in the task', () => {
    expect(applyEventToTask(event({}), state())).toMatchObject({
      autoFollowUpLastActivityAt: 200,
    })
  })

  it('re-arms on an Agent-authored historical stage comment', () => {
    expect(
      applyEventToTask(
        event({
          type: 'stage_changed',
          old_stage: 'developing',
          new_stage: 'reviewing',
          content: '历史阶段评论',
        }),
        state(),
      ),
    ).toMatchObject({ autoFollowUpLastActivityAt: 200 })
  })

  it('does not re-arm on Boss or system comments', () => {
    expect(applyEventToTask(event({ author_type: 'human' }), state())).not.toHaveProperty(
      'autoFollowUpLastActivityAt',
    )
    expect(applyEventToTask(event({ author_type: 'system' }), state())).not.toHaveProperty(
      'autoFollowUpLastActivityAt',
    )
  })

  it('pauses on close or entering done while preserving the enabled flag', () => {
    expect(applyEventToTask(event({ type: 'task_closed' }), state())).toMatchObject({
      autoFollowUpLastActivityAt: null,
    })
    expect(
      applyEventToTask(
        event({
          type: 'workflow_action',
          workflow_action: 'accept',
          old_stage: 'acceptance',
          new_stage: 'done',
        }),
        state(),
      ),
    ).toMatchObject({ autoFollowUpLastActivityAt: null })
  })

  it('re-arms after leaving done when the executor is active', () => {
    expect(
      applyEventToTask(
        event({
          type: 'workflow_action',
          workflow_action: 'rediscuss',
          old_stage: 'done',
          new_stage: 'discussing',
        }),
        state({ workflowStage: 'done', autoFollowUpLastActivityAt: null }),
      ),
    ).toMatchObject({ autoFollowUpLastActivityAt: 200 })
  })

  it('pauses when the executor is paused and re-arms when it resumes', () => {
    expect(
      applyEventToTask(
        event({
          type: 'agents_updated',
          changes: [
            {
              action: 'pause_agent',
              agent_id: 'executor',
              from_status: 'active',
              to_status: 'paused',
            },
          ],
        }),
        state(),
      ),
    ).toMatchObject({ autoFollowUpLastActivityAt: null })

    expect(
      applyEventToTask(
        event({
          type: 'agents_updated',
          changes: [
            {
              action: 'resume_agent',
              agent_id: 'executor',
              from_status: 'paused',
              to_status: 'active',
            },
          ],
        }),
        state({
          agentIds: JSON.stringify(['reviewer']),
          pausedAgentIds: JSON.stringify(['executor']),
          autoFollowUpLastActivityAt: null,
        }),
      ),
    ).toMatchObject({ autoFollowUpLastActivityAt: 200 })
  })
})
