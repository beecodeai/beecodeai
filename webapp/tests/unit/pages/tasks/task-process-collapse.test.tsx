import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'

const virtuoso = vi.hoisted(() => ({ scrollToIndex: vi.fn() }))

vi.mock('react-virtuoso', async () => {
  const { forwardRef, useImperativeHandle } = await import('react')
  const MockVirtuoso = forwardRef<
    unknown,
    { data?: unknown[]; itemContent?: (index: number, item: unknown) => React.ReactNode }
  >(({ data = [], itemContent }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: virtuoso.scrollToIndex }))
    return (
      <div data-testid="virtuoso">
        {data.map((item, index) => (
          <div key={(item as { id: number }).id}>{itemContent?.(index, item)}</div>
        ))}
      </div>
    )
  })
  return { Virtuoso: MockVirtuoso }
})
vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/tasks/agent-button-row', () => ({ AgentButtonRow: () => null }))
vi.mock('@/components/tasks/task-detail-header', () => ({ TaskDetailHeader: () => null }))
vi.mock('@/components/tasks/task-input-bar', () => ({
  TaskInputBar: () => <input aria-label="评论输入" />,
}))
vi.mock('@/lib/performance-profiler', () => ({
  PerformanceProfiler: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/pages/tasks/use-task-detail-actions', () => ({
  useTaskDetailActions: () => ({
    handleSend: vi.fn(),
    handleRetry: vi.fn(),
    handleClose: vi.fn(),
    handleReopen: vi.fn(),
    handleAgentClick: vi.fn(),
    handleMentionClick: vi.fn(),
    handleTrigger: vi.fn(),
    handleAutoFollowUpChange: vi.fn(),
    memorySheetId: null,
    closeMemorySheet: vi.fn(),
    autoFollowUpPending: false,
    triggering: false,
    closing: false,
    reopening: false,
  }),
}))

const taskStore = {
  taskById: {} as Record<string, TaskConfig>,
  eventLogs: {} as Record<string, TaskEvent[]>,
  pullRequestStates: {},
  sending: false,
  loadTask: vi.fn(),
  markAsRead: vi.fn(),
  setOpenDetailTaskId: vi.fn(),
}
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector?: (state: typeof taskStore) => unknown) =>
    selector ? selector(taskStore) : taskStore,
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({ fetchSessions: vi.fn(), sessionIdsByTask: {}, loadedTaskIds: {} }),
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: () => ({
    agents: [
      { id: 7, name: '产品架构师' },
      { id: 8, name: 'CEO百万' },
    ],
    fetchAgents: vi.fn(),
  }),
}))
vi.mock('@/services/agent-client', () => ({ getClient: () => null }))

import { TaskDetail } from '@/pages/tasks/detail'

function createTask(id: number): TaskConfig {
  return {
    id,
    repoId: 'repo-1',
    title: String(id),
    description: '',
    status: 'open',
    agentIds: [7, 8],
    pausedAgentIds: [],
    executorAgentId: 8,
    reviewerAgentId: 7,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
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
  }
}

let nextId = 0
function processComment(taskId: number, content: string): TaskEvent {
  nextId += 1
  return {
    id: nextId,
    taskId,
    type: 'comment',
    authorId: 7,
    authorType: 'agent',
    authorTaskId: 1,
    createdAt: nextId,
    content,
  }
}

function renderTask(entry: string, focusTargetId?: number) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      {focusTargetId === undefined ? null : <FocusLink eventId={focusTargetId} />}
      <Routes>
        <Route path="/home/tasks/:id" element={<TaskDetail />} />
      </Routes>
    </MemoryRouter>,
  )
}

/** 同任务内跳转：模拟从搜索/附件链接点「定位到这条事件」。 */
function FocusLink({ eventId }: { eventId: number }) {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(`/home/tasks/101?focus=event:${eventId}`)}>
      定位到这条
    </button>
  )
}

describe('最后一条过程消息的收起与展开', () => {
  beforeEach(() => {
    nextId = 0
    virtuoso.scrollToIndex.mockReset()
  })
  afterEach(() => cleanup())

  it('收起后点这一行能重新展开', async () => {
    // 两条过程消息：最后一条默认完整展开，前面的两行。
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条过程消息')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101')
    // 最后一条默认展开：气泡内是「收起」；前面那条是两行。
    expect(await screen.findByRole('button', { name: '收起' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    // 收起后两条都是两行。
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
    // 点回被收起的那条（最后一条），应该重新展开——这里正是修复前的缺陷点。
    fireEvent.click(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })[1]!)
    expect(await screen.findByRole('button', { name: '收起' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(1)
  })

  it('收起后从 focus 定位能重新展开', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条过程消息')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101', last.id)
    fireEvent.click(await screen.findByRole('button', { name: '收起' }))
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(2)

    // 同任务内定位到这条（同一挂载，收起状态仍在）：定位要先展开。
    fireEvent.click(screen.getByRole('button', { name: '定位到这条' }))
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(1),
    )
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument()
  })
})
