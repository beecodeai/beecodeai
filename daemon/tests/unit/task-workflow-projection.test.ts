import { describe, expect, it } from 'vitest'
import { applyEventToTask } from '../../src/handlers/task-event-projection'
import type { TaskEvent } from '../../src/schemas/task-events'

describe('workflow action projection', () => {
  it('updates the Workflow stage', () => {
    const event: TaskEvent = {
      id: 42,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'request-review',
      author_id: 'exec',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 1234,
      old_stage: 'developing',
      new_stage: 'reviewing',
      content: '成果与验证',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '["exec"]',
        workflowStage: null,
      }),
    ).toMatchObject({
      workflowStage: 'reviewing',
      updatedAt: 1234,
      lastEventId: 42,
    })
  })

  it('projects resource mentions from workflow comments', () => {
    const event: TaskEvent = {
      id: 43,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'propose',
      author_id: 'review',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 1235,
      old_stage: 'discussing',
      new_stage: 'proposed',
      content: '[仓库](mention://repo/other)',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '["review"]',
        referencedRepoIds: '[]',
      }),
    ).toMatchObject({
      workflowStage: 'proposed',
      referencedRepoIds: '["other"]',
    })
  })

  it('treats an Agent workflow comment as auto-follow-up progress', () => {
    const event: TaskEvent = {
      id: 44,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'request-review',
      author_id: 'exec',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 2_000,
      old_stage: 'developing',
      new_stage: 'reviewing',
      content: '成果与验证',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '["exec"]',
        workflowStage: 'developing',
        executorAgentId: 'exec',
        autoFollowUpEnabled: 1,
        autoFollowUpLastActivityAt: 1_000,
        status: 'open',
      }),
    ).toMatchObject({
      workflowStage: 'reviewing',
      autoFollowUpLastActivityAt: 2_000,
    })
  })

  it('keeps recurring rediscuss explicit so null still means developing', () => {
    const event: TaskEvent = {
      id: 45,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'rediscuss',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: 1236,
      old_stage: 'done',
      new_stage: 'discussing',
      content: '重新讨论',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '[]',
        isRecurring: 1,
      }),
    ).toMatchObject({ workflowStage: 'discussing' })
  })

  it('toggles privilege without changing the workflow stage', () => {
    const event: TaskEvent = {
      id: 46,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'enter-privileged',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: 1237,
      old_stage: 'developing',
      new_stage: 'developing',
      content: '处理特殊 Git 状态',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '["exec"]',
        workflowStage: 'developing',
        privilegedMode: false,
      }),
    ).toMatchObject({ workflowStage: 'developing', privilegedMode: true })
  })

  it('automatically clears privilege when the workflow reaches done', () => {
    const event: TaskEvent = {
      id: 47,
      task_id: 'repo_1',
      type: 'workflow_action',
      workflow_action: 'accept',
      author_id: null,
      author_type: 'human',
      author_task_id: null,
      created_at: 1238,
      old_stage: 'acceptance',
      new_stage: 'done',
      content: '验收完成',
    }

    expect(
      applyEventToTask(event, {
        id: 'repo_1',
        agentIds: '["exec"]',
        workflowStage: 'acceptance',
        privilegedMode: true,
      }),
    ).toMatchObject({ workflowStage: 'done', privilegedMode: false })
  })
})
