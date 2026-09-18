/**
 * 成员指令发送的响应处理回归。
 *
 * 合同：评论、流程动作与 applied agent changes 共用一条 canonical 事件；
 * requested changes 只存在于负 ID 乐观事件的 pendingAgentChanges 字段。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { useTaskStore } from '@/services/task-store'

const markReadThrough = vi.fn()
const mockClient: {
  value:
    | {
        comment: { create: ReturnType<typeof vi.fn> }
        task: { markReadThrough: ReturnType<typeof vi.fn> }
      }
    | undefined
} = { value: undefined }
vi.mock('@/services/agent-client', () => ({ getClient: () => mockClient.value }))

vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => ({ repos: [] }) } }))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: { getState: () => ({ agents: [] }) },
}))

function seedLogs(events: TaskEvent[]) {
  // applyEvent 需要 taskById 中存在任务才能推进事件日志
  useTaskStore.setState({
    eventLogs: { 101: events },
    taskById: {
      101: {
        id: 101,
        repoId: 21,
        title: 'T',
        description: '',
        status: 'open',
        agentIds: [1, 2],
        pausedAgentIds: [],
        executorAgentId: 1,
        reviewerAgentId: 2,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: events.at(-1)?.id ?? null,
        parentTaskId: null,
        parentTitle: null,
        relatedIds: [],
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
        isRecurring: false,
        recurrenceRule: null,
        dtstart: null,
        nextRunAt: null,
        lastTriggeredAt: null,
        recurringAgentIds: [],
      },
    },
    sending: false,
    lastReadEventId: { 101: 8 },
  })
}

describe('comment create agent-ops response handling', () => {
  beforeEach(() => {
    markReadThrough.mockReset()
    markReadThrough.mockImplementation(({ taskId, eventId }: { taskId: number; eventId: number }) =>
      Promise.resolve({ taskId, lastReadEventId: eventId }),
    )
    useTaskStore.setState({
      eventLogs: { 101: [] },
      taskById: {},
      sending: false,
      lastReadEventId: {},
    })
  })

  it('纯成员指令：以一条空正文 comment 承载 applied changes', async () => {
    seedLogs([
      {
        id: 9,
        taskId: 101,
        type: 'comment',
        authorId: null,
        authorType: 'human',
        createdAt: 9,
        content: '前一条',
      },
    ])
    const create = vi.fn().mockResolvedValue({
      id: 10,
      repoId: 21,
      taskId: 101,
      authorId: null,
      authorType: 'human',
      content: '',
      createdAt: 10,
      agentChanges: [
        { action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', fromAgentId: 2, toAgentId: 1 },
      ],
    })
    mockClient.value = { comment: { create }, task: { markReadThrough } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })

    expect(result).toEqual({ ok: true })
    const logs = useTaskStore.getState().eventLogs[101]
    expect(logs.map((event) => event.id)).toEqual([9, 10])
    expect(logs.at(-1)).toMatchObject({
      type: 'comment',
      content: '',
      agentChanges: [
        { action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', fromAgentId: 2, toAgentId: 1 },
      ],
    })
    expect(useTaskStore.getState().taskById[101]).toMatchObject({
      executorAgentId: 2,
      reviewerAgentId: 1,
      lastEventId: 10,
    })
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)

    useTaskStore.getState().applyEvent({
      id: 11,
      taskId: 101,
      type: 'comment',
      authorId: 1,
      authorType: 'agent',
      createdAt: 11,
      content: '后续新回复',
    })
    expect(useTaskStore.getState().isUnread(101)).toBe(true)
  })

  it('纯成员指令无变化：响应为空对象时时间线保持不变', async () => {
    seedLogs([
      {
        id: 9,
        taskId: 101,
        type: 'comment',
        authorId: null,
        authorType: 'human',
        createdAt: 9,
        content: '前一条',
      },
    ])
    const create = vi.fn().mockResolvedValue({})
    mockClient.value = { comment: { create }, task: { markReadThrough } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })

    expect(result).toEqual({ ok: true })
    expect(useTaskStore.getState().eventLogs[101].map((event) => event.id)).toEqual([9])
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(8)
  })

  it('文字+成员指令：一条 comment 同时推进正文与成员投影', async () => {
    seedLogs([
      {
        id: 9,
        taskId: 101,
        type: 'comment',
        authorId: null,
        authorType: 'human',
        createdAt: 9,
        content: '到 9 为止',
      },
    ])
    const create = vi.fn().mockResolvedValue({
      id: 10,
      repoId: 21,
      taskId: 101,
      authorId: null,
      authorType: 'human',
      content: '交接说明',
      createdAt: 10,
      agentChanges: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
    })
    mockClient.value = { comment: { create }, task: { markReadThrough } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '交接说明',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })

    expect(result).toEqual({ ok: true })
    const logs = useTaskStore.getState().eventLogs[101]
    expect(logs.map((event) => event.id)).toEqual([9, 10])
    expect(logs.at(-1)).toMatchObject({
      type: 'comment',
      content: '交接说明',
      agentChanges: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
    })
    expect(useTaskStore.getState().taskById[101]).toMatchObject({
      executorAgentId: 2,
      lastEventId: 10,
    })
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
  })

  it('流程动作+成员指令：同一 workflow event 推进阶段与成员投影', async () => {
    seedLogs([
      {
        id: 9,
        taskId: 101,
        type: 'comment',
        authorId: null,
        authorType: 'human',
        createdAt: 9,
        content: '前一条',
      },
    ])
    const create = vi.fn().mockResolvedValue({
      id: 10,
      taskId: 101,
      authorId: null,
      authorType: 'human',
      content: '提交审查并交接',
      createdAt: 10,
      workflowAction: 'request-review',
      oldStage: 'developing',
      newStage: 'reviewing',
      agentChanges: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
    })
    mockClient.value = { comment: { create }, task: { markReadThrough } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '提交审查并交接',
      workflowAction: 'request-review',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })

    expect(result).toEqual({ ok: true })
    expect(useTaskStore.getState().eventLogs[101].at(-1)).toMatchObject({
      type: 'workflow_action',
      workflowAction: 'request-review',
      agentChanges: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
    })
    expect(useTaskStore.getState().taskById[101]).toMatchObject({
      workflowStage: 'reviewing',
      executorAgentId: 2,
      lastEventId: 10,
    })
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
  })

  it('发送成功只读到本条评论，不覆盖更高的已读水位', async () => {
    seedLogs([])
    useTaskStore.setState({ lastReadEventId: { 101: 12 } })
    const create = vi.fn().mockResolvedValue({
      id: 10,
      repoId: 21,
      taskId: 101,
      authorId: null,
      authorType: 'human',
      content: '较早完成的请求',
      createdAt: 10,
    })
    mockClient.value = { comment: { create }, task: { markReadThrough } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    await actions.addComment({ taskId: 101, content: '较早完成的请求' })

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(12)
  })
})
