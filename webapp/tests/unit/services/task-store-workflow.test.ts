import { afterEach, describe, expect, it, vi } from 'vitest'
import { createInitialTaskConfig } from '@/services/task-state-machine.js'

const createComment = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({ comment: { create: createComment } }),
}))

import { useTaskStore } from '@/services/task-store.js'

afterEach(() => {
  createComment.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {}, sending: false })
})

describe('task-store workflow comments', () => {
  it('提交 workflow_action 并用服务端事件投影新阶段', async () => {
    useTaskStore.setState({
      tasks: {
        task1: {
          ...createInitialTaskConfig(),
          id: 'task1',
          repoId: 'repo',
          workflowStage: 'proposed',
          lastEventId: 10,
        },
      },
      eventLogs: { task1: [] },
    })
    createComment.mockResolvedValue({
      id: 11,
      repo_id: 'repo',
      task_id: 'task1',
      author_id: null,
      author_type: 'human',
      content: '方案清晰，同意实施',
      created_at: 1000,
      workflow_action: 'approve-proposal',
      old_stage: 'proposed',
      new_stage: 'developing',
    })

    const result = await useTaskStore.getState().addComment({
      task_id: 'task1',
      author_type: 'human',
      content: '方案清晰，同意实施',
      workflow_action: 'approve-proposal',
    })

    expect(result).toEqual({ ok: true })
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_action: 'approve-proposal' }),
    )
    expect(useTaskStore.getState().tasks.task1?.workflowStage).toBe('developing')
    expect(useTaskStore.getState().eventLogs.task1).toEqual([
      expect.objectContaining({ type: 'workflow_action', workflow_action: 'approve-proposal' }),
    ])
  })

  it('失败时保留原 workflow action 供重试', async () => {
    useTaskStore.setState({
      tasks: {
        task1: {
          ...createInitialTaskConfig(),
          id: 'task1',
          repoId: 'repo',
          workflowStage: 'acceptance',
        },
      },
      eventLogs: { task1: [] },
    })
    createComment.mockRejectedValue(new Error('流程已变化'))

    const result = await useTaskStore.getState().addComment({
      task_id: 'task1',
      author_type: 'human',
      content: '验收通过',
      workflow_action: 'accept',
    })

    expect(result).toEqual({ ok: false, error: '流程已变化' })
    expect(useTaskStore.getState().eventLogs.task1).toEqual([
      expect.objectContaining({
        type: 'workflow_action',
        workflow_action: 'accept',
        optimisticStatus: 'failed',
      }),
    ])
  })
})
