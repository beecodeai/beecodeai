import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInitialTaskConfig } from '@/services/task-state-machine.js'

const createComment = vi.fn()
const taskGet = vi.fn()
const getEventsPage = vi.fn()
const markReadThrough = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    comment: { create: createComment },
    task: { get: taskGet, getEventsPage, markReadThrough },
  }),
}))
vi.mock('@/services/repo-store.js', () => ({
  useRepoStore: { getState: () => ({ repos: [{ id: 'repo' }] }) },
}))

import { useTaskStore } from '@/services/task-store.js'

beforeEach(() => {
  markReadThrough.mockReset()
  markReadThrough.mockImplementation(({ taskId, eventId }: { taskId: number; eventId: number }) =>
    Promise.resolve({ taskId, lastReadEventId: eventId }),
  )
})

afterEach(() => {
  createComment.mockReset()
  taskGet.mockReset()
  getEventsPage.mockReset()
  useTaskStore.setState({
    taskById: {},
    eventLogs: {},
    sending: false,
    lastReadEventId: {},
    lastSyncedEventId: {},
  })
})

describe('task-store workflow comments', () => {
  it('提交 workflow_action 并用服务端事件投影新阶段', async () => {
    useTaskStore.setState({
      taskById: {
        task1: {
          ...createInitialTaskConfig(),
          id: 'task1',
          repoId: 'repo',
          workflowStage: 'discussing',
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
      authorType: 'user',
      content: '方案清晰，同意实施',
      createdAt: 1000,
      workflowAction: 'confirm',
      oldStage: 'discussing',
      newStage: 'developing',
    })

    const result = await useTaskStore.getState().addComment({
      taskId: 'task1',
      authorType: 'user',
      content: '方案清晰，同意实施',
      workflowAction: 'confirm',
    })

    expect(result).toEqual({ ok: true })
    expect(createComment).toHaveBeenCalledWith(
      expect.objectContaining({ workflowAction: 'confirm' }),
    )
    expect(useTaskStore.getState().taskById.task1?.workflowStage).toBe('developing')
    expect(useTaskStore.getState().eventLogs.task1).toEqual([
      expect.objectContaining({ type: 'workflow_action', workflowAction: 'confirm' }),
    ])
    expect(useTaskStore.getState().lastReadEventId.task1).toBe(11)
  })

  it('失败的流程动作不留在时间线（没发生就不能看起来发生了）', async () => {
    useTaskStore.setState({
      taskById: {
        task1: {
          ...createInitialTaskConfig(),
          id: 'task1',
          repoId: 'repo',
          workflowStage: 'acceptance',
        },
      },
      eventLogs: { task1: [] },
      lastReadEventId: { task1: 7 },
    })
    createComment.mockRejectedValue(new Error('流程已变化'))

    const result = await useTaskStore.getState().addComment({
      taskId: 'task1',
      authorType: 'user',
      content: '验收通过',
      workflowAction: 'accept',
    })

    expect(result).toEqual({ ok: false, error: '流程已变化' })
    // 流程动作失败 = 没发生：不留在时间线，避免「看起来已执行、阶段没变」。
    expect(useTaskStore.getState().eventLogs.task1).toEqual([])
    expect(useTaskStore.getState().lastReadEventId.task1).toBe(7)
  })

  it('失败的普通评论保留失败气泡供重试', async () => {
    useTaskStore.setState({
      taskById: { task1: { ...createInitialTaskConfig(), id: 'task1', repoId: 'repo' } },
      eventLogs: { task1: [] },
      lastReadEventId: { task1: 7 },
    })
    createComment.mockRejectedValue(new Error('网络错误'))

    const result = await useTaskStore.getState().addComment({
      taskId: 'task1',
      authorType: 'user',
      content: '这条评论失败了',
    })

    expect(result).toEqual({ ok: false, error: '网络错误' })
    expect(useTaskStore.getState().eventLogs.task1).toEqual([
      expect.objectContaining({ type: 'comment', optimisticStatus: 'failed' }),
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
  getEventsPage.mockResolvedValue({
    items: [
      {
        id: 11,
        taskId: 'task1',
        type: 'comment',
        authorId: 'boss',
        authorType: 'user',
        createdAt: 2,
        content: 'committed',
      },
    ],
    nextAfterEventId: 11,
    hasMore: false,
  })
  createComment.mockRejectedValue(
    Object.assign(new Error('timeout'), { name: 'SdkError', code: 'OutcomeUnknown', status: 408 }),
  )
  useTaskStore.setState({
    taskById: { task1: { ...createInitialTaskConfig(), id: 'task1', repoId: 'repo' } },
    eventLogs: { task1: [] },
  })

  const result = await useTaskStore
    .getState()
    .addComment({ taskId: 'task1', authorType: 'user', content: 'committed' })
  expect(result).toEqual({ ok: false, error: '操作结果未知；已读取中心状态，未自动重试' })
  expect(createComment).toHaveBeenCalledTimes(1)
  expect(taskGet).toHaveBeenCalledTimes(1)
  expect(getEventsPage).toHaveBeenCalledWith({
    taskId: 'task1',
    afterEventId: 0,
    throughEventId: 11,
  })
  expect(useTaskStore.getState().eventLogs.task1).toEqual([expect.objectContaining({ id: 11 })])
})
