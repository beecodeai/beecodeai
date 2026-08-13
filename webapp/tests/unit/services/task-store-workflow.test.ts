import { afterEach, describe, expect, it, vi } from 'vitest'
import { createInitialTaskConfig } from '@/services/task-state-machine.js'

const createComment = vi.fn()
const taskGet = vi.fn()
const getEvents = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({ comment: { create: createComment }, task: { get: taskGet, getEvents } }),
}))

import { useTaskStore } from '@/services/task-store.js'

afterEach(() => {
  createComment.mockReset()
  taskGet.mockReset()
  getEvents.mockReset()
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
      repoId: 'repo',
      taskId: 'task1',
      authorId: null,
      authorType: 'human',
      content: '方案清晰，同意实施',
      createdAt: 1000,
      workflow_action: 'approve-proposal',
      old_stage: 'proposed',
      new_stage: 'developing',
    })

    const result = await useTaskStore.getState().addComment({
      taskId: 'task1',
      authorType: 'human',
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
      taskId: 'task1',
      authorType: 'human',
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

it('OutcomeUnknown removes the optimistic body, reloads central facts, and never replays mutation', async () => {
  taskGet.mockResolvedValue({
    id: 'task1',
    num: 1,
    repoId: 'repo',
    title: 'Task',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 11,
    createdAt: 1,
    updatedAt: 2,
    closedAt: null,
  })
  getEvents.mockResolvedValue([
    {
      id: 11,
      taskId: 'task1',
      type: 'comment',
      authorId: 'boss',
      authorType: 'human',
      createdAt: 2,
      content: 'committed',
    },
  ])
  createComment.mockRejectedValue(
    Object.assign(new Error('timeout'), { name: 'SdkError', code: 'OutcomeUnknown', status: 408 }),
  )
  useTaskStore.setState({
    tasks: { task1: { ...createInitialTaskConfig(), id: 'task1', repoId: 'repo' } },
    eventLogs: { task1: [] },
  })

  const result = await useTaskStore
    .getState()
    .addComment({ taskId: 'task1', authorType: 'human', content: 'committed' })
  expect(result).toEqual({ ok: false, error: '操作结果未知；已读取中心状态，未自动重试' })
  expect(createComment).toHaveBeenCalledTimes(1)
  expect(taskGet).toHaveBeenCalledTimes(1)
  expect(getEvents).toHaveBeenCalledWith({ taskId: 'task1', afterEventId: 0 })
  expect(useTaskStore.getState().eventLogs.task1).toEqual([expect.objectContaining({ id: 11 })])
})
