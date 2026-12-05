import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useTeamsWithUnreadMentions } from '@/hooks/use-teams-with-unread-mentions'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useTaskStore } from '@/services/task-store'

function makeTask(overrides: Partial<TaskConfig>): TaskConfig {
  return {
    id: 1,
    repoId: 1,
    teamId: 1,
    title: 'Test Task',
    description: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    closedAt: null,
    isRecurring: false,
    pinnedAt: null,
    recurrenceRule: null,
    dtstart: null,
    timezone: 'UTC',
    lastTriggeredAt: null,
    recurringAgentIds: [],
    nextRunAt: null,
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

afterEach(() =>
  useTaskStore.setState({
    taskById: {},
    openTaskIds: [],
    closedPageIds: [],
    lastReadEventId: {},
    lastReadEventAt: {},
  }),
)

describe('useTeamsWithUnreadMentions', () => {
  it('按团队去重：只算 open 列表里、未读 @ 且未关闭的任务', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, teamId: 10, lastMentionEventId: 5 }),
        2: makeTask({ id: 2, teamId: 10, lastMentionEventId: 3 }),
        3: makeTask({ id: 3, teamId: 20, lastMentionEventId: 7 }),
        // 已读到 @ 之后
        4: makeTask({ id: 4, teamId: 30, lastMentionEventId: 9 }),
        // 关闭的任务
        5: makeTask({ id: 5, teamId: 40, status: 'closed', closedAt: 1, lastMentionEventId: 2 }),
        // 不在 open 列表里（例如事件引用的其他任务）
        6: makeTask({ id: 6, teamId: 50, lastMentionEventId: 4 }),
      },
      openTaskIds: [1, 2, 3, 4, 5],
      lastReadEventId: { 2: 3, 4: 9 },
    })

    const { result } = renderHook(() => useTeamsWithUnreadMentions())
    expect([...result.current].sort()).toEqual([10, 20])
  })

  it('已读水位推进后立即重算（打开任务后标记消失）', () => {
    useTaskStore.setState({
      taskById: { 1: makeTask({ id: 1, teamId: 10, lastMentionEventId: 5 }) },
      openTaskIds: [1],
      lastReadEventId: {},
    })

    const { result } = renderHook(() => useTeamsWithUnreadMentions())
    expect([...result.current]).toEqual([10])

    act(() => {
      useTaskStore.setState({ lastReadEventId: { 1: 5 } })
    })
    expect([...result.current]).toEqual([])
  })
})
