/**
 * 成员指令发送的响应处理回归。
 *
 * Boss 验收实错：纯操作发送时 server 写了一条空评论事件（渲染成空白气泡），
 * 且乐观替换把本地水位推到较大的评论 ID 后，loadTask 增量拉取永久跳过
 * 同事务里先写入的 agents_updated——成员变化卡直到 reload 才出现。
 *
 * 合同：纯成员指令响应即打包成员变化事件（无空评论）；带正文的成员指令
 * 响应携带 memberEvent，并先于评论进入时间线。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { useTaskStore } from '@/services/task-store'

const mockClient: { value: { comment: { create: ReturnType<typeof vi.fn> } } | undefined } = {
  value: undefined,
}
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
        parentId: null,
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
  })
}

describe('comment create agent-ops response handling', () => {
  beforeEach(() => {
    useTaskStore.setState({ eventLogs: { 101: [] }, taskById: {}, sending: false })
  })

  it('纯成员指令：响应即成员变化事件，时间线只有成员卡、没有空评论', async () => {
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
      type: 'agents_updated',
      changes: [
        { action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', fromAgentId: 2, toAgentId: 1 },
      ],
    })
    mockClient.value = { comment: { create } }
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
    expect(logs.at(-1)).toMatchObject({ type: 'agents_updated' })
    expect(logs.some((event) => event.type === 'comment' && !(event.content ?? '').trim())).toBe(
      false,
    )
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
    mockClient.value = { comment: { create } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })

    expect(result).toEqual({ ok: true })
    expect(useTaskStore.getState().eventLogs[101].map((event) => event.id)).toEqual([9])
  })

  it('文字+成员指令：memberEvent 先于评论落日志，两个事件都保留', async () => {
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
      id: 11,
      repoId: 21,
      taskId: 101,
      authorId: null,
      authorType: 'human',
      content: '交接说明',
      createdAt: 11,
      memberEvent: {
        id: 10,
        taskId: 101,
        type: 'agents_updated',
        authorId: null,
        authorType: 'human',
        createdAt: 10,
        changes: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
      },
    })
    mockClient.value = { comment: { create } }
    const { createOptimisticActions } = await import('@/services/task-store-optimistic')
    const actions = createOptimisticActions(useTaskStore.setState, useTaskStore.getState as never)

    const result = await actions.addComment({
      taskId: 101,
      content: '交接说明',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })

    expect(result).toEqual({ ok: true })
    const logs = useTaskStore.getState().eventLogs[101]
    // 本地最大 ID 为 11（评论响应），前序成员事件 10 必须也在日志中
    expect(logs.map((event) => event.id)).toEqual([9, 10, 11])
    expect(logs.find((event) => event.id === 10)).toMatchObject({ type: 'agents_updated' })
    expect(logs.find((event) => event.id === 11)).toMatchObject({
      type: 'comment',
      content: '交接说明',
    })
  })
})
