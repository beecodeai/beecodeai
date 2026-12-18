import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'

const taskList = vi.hoisted(() => ({
  prepareResize: vi.fn(),
  scrollToIndex: vi.fn(),
  estimates: [] as unknown[],
}))

vi.mock('@/pages/tasks/task-virtual-list', async () => {
  const { forwardRef, useImperativeHandle } = await import('react')
  const MockTaskList = forwardRef<
    unknown,
    {
      data?: unknown[]
      heightEstimates?: unknown[]
      itemContent?: (index: number, item: unknown) => React.ReactNode
    }
  >(({ data = [], heightEstimates, itemContent }, ref) => {
    taskList.estimates.push(heightEstimates)
    useImperativeHandle(ref, () => ({
      prepareResize: taskList.prepareResize,
      scrollToIndex: taskList.scrollToIndex,
    }))
    return (
      <div data-testid="taskList">
        {data.map((item, index) => (
          <div key={(item as { id: number }).id}>{itemContent?.(index, item)}</div>
        ))}
      </div>
    )
  })
  return { TaskVirtualList: MockTaskList }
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
/** 把卡片内容高度顶到 160vh 以上：jsdom 不排版，量不出真实高度。 */
function mockTallScrollHeight() {
  return vi
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockReturnValue(window.innerHeight * 3)
}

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

describe('过程行与最后一条', () => {
  beforeEach(() => {
    nextId = 0
    taskList.scrollToIndex.mockReset()
    taskList.estimates = []
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('最后一条过程消息按完整卡片渲染：短消息没有收起、也没有展开全文', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '就一句话')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101')
    // 前面的过程项是两行。
    const rows = await screen.findAllByRole('button', { name: '展开 产品架构师 的消息' })
    expect(rows).toHaveLength(1)
    // 最后一条是卡片，正文直接可见。
    expect(screen.getByText('就一句话')).toBeInTheDocument()
    // 没超过 160vh：不出现任何收起 / 展开按钮。
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
  })

  it('中间过程项：两行 → 点开全文（有收起）→ 收起回两行', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101')
    fireEvent.click(await screen.findByRole('button', { name: '展开 产品架构师 的消息' }))
    const collapse = await screen.findByRole('button', { name: '收起' })
    expect(collapse).toBeInTheDocument()
    // 整行就是按钮：点击区域覆盖整行，悬停 / 按下反馈也挂在整行上。
    expect(collapse).toHaveClass('w-full')
    expect(collapse).toHaveClass('hover:bg-slate-100')
    expect(collapse).toHaveClass('active:bg-slate-100')
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
    fireEvent.click(collapse)
    // 回两行：行按钮重新出现，收起消失。
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '展开 产品架构师 的消息' })).toBeInTheDocument(),
    )
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
  })

  it('最后一条超过 160vh：停 160vh + 展开全文，展开后收起回 160vh', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '很长的一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }
    mockTallScrollHeight()

    renderTask('/home/tasks/101')
    // 最后一条默认停在 160vh：出现「展开全文」，没有「收起」。
    const expand = await screen.findByRole('button', { name: '展开全文' })
    // 整行一个按钮：占满整行，图标和文字都在按钮内，悬停 / 按下反馈也落在整行。
    expect(expand).toHaveClass('w-full')
    expect(expand).toHaveClass('hover:bg-slate-100')
    expect(expand).toHaveClass('active:bg-slate-100')
    expect(expand).toContainElement(screen.getByText('展开全文'))
    expect(expand.querySelector('svg')).not.toBeNull()
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
    fireEvent.click(expand)
    // 展开后是全文：按钮变成「收起」。
    const collapse = await screen.findByRole('button', { name: '收起' })
    expect(collapse).toHaveClass('w-full')
    expect(collapse).toHaveClass('hover:bg-slate-100')
    expect(collapse).toHaveClass('active:bg-slate-100')
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
    fireEvent.click(collapse)
    // 收起回 160vh：按钮变回「展开全文」。
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '展开全文' })).toBeInTheDocument(),
    )
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
  })

  it('最后一条是我的长评论：和主分支一致，完整显示、没有展开全文', async () => {
    const first = processComment(101, '第一条过程消息')
    nextId += 1
    const last: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'comment',
      authorId: 1,
      authorType: 'user',
      authorTaskId: null,
      createdAt: nextId,
      content: '我自己的长评论',
    }
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }
    mockTallScrollHeight()

    renderTask('/home/tasks/101')
    expect(await screen.findByText('我自己的长评论')).toBeInTheDocument()
    // 用户评论在主分支上不折叠，最后一条也一样。
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
  })

  it('最后一条是带正文的系统事件：同样和主分支一致，不折叠', async () => {
    const first = processComment(101, '第一条过程消息')
    nextId += 1
    const last: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'pull_request_merged',
      authorId: null,
      authorType: 'system',
      authorTaskId: null,
      createdAt: nextId,
      content: '变更已合并：#364',
    }
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }
    mockTallScrollHeight()

    renderTask('/home/tasks/101')
    // 等渲染完成（前一条过程项已经是两行），再断言没有折叠按钮。
    expect(
      await screen.findByRole('button', { name: '展开 产品架构师 的消息' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '收起' })).not.toBeInTheDocument()
  })

  it('收起后把该行顶部固定到视口顶部（align: start）', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101')
    fireEvent.click(await screen.findByRole('button', { name: '展开 产品架构师 的消息' }))
    expect(taskList.prepareResize).toHaveBeenLastCalledWith(0)
    fireEvent.click(await screen.findByRole('button', { name: '收起' }))
    // 收起后定位到这条（index 0），对到视口顶部。
    await waitFor(() => expect(taskList.prepareResize).toHaveBeenLastCalledWith(0, 8))
  })

  it('展开、收起不重建高度预估数组（否则虚拟列表会把滚动位置重置）', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101')
    const row = await screen.findByRole('button', { name: '展开 产品架构师 的消息' })
    const beforeExpand = taskList.estimates.at(-1)
    fireEvent.click(row)
    await screen.findByRole('button', { name: '收起' })
    // 展开后再渲染多次，数组引用保持不变。
    expect(taskList.estimates.at(-1)).toBe(beforeExpand)
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '展开 产品架构师 的消息' })).toBeInTheDocument(),
    )
    expect(taskList.estimates.at(-1)).toBe(beforeExpand)
  })

  it('未审呈报不在最后：折成两行', async () => {
    nextId += 1
    const briefing: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'comment',
      authorId: 7,
      authorType: 'agent',
      authorTaskId: 1,
      createdAt: nextId,
      content: '[@管理员](mention://user/1) 未审呈报',
      briefing: true,
    }
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [briefing, last] }

    renderTask('/home/tasks/101')
    // 最后一条是完整卡片，所以只有未审呈报这一条是两行。
    expect(await screen.findByText('最后一条')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(1)
    // 未审呈报被折起来了：正文不在页面上。
    expect(screen.queryByText('未审呈报')).not.toBeInTheDocument()
  })

  it('已审呈报不在最后：完整卡片', async () => {
    nextId += 1
    const briefing: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'comment',
      authorId: 7,
      authorType: 'agent',
      authorTaskId: 1,
      createdAt: nextId,
      content: '[@管理员](mention://user/1) 已审呈报',
      briefing: true,
    }
    nextId += 1
    const accept: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'reaction',
      authorId: 8,
      authorType: 'agent',
      authorTaskId: 1,
      createdAt: nextId,
      content: '',
      workflowAction: 'accept',
      reactionToEventId: briefing.id,
    }
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [briefing, accept, last] }

    renderTask('/home/tasks/101')
    // 已审呈报是完整卡片：正文可见，两条都是完整卡。
    expect(await screen.findByText('已审呈报')).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(0)
  })

  it('未审呈报作为最后一条：仍完整显示（最后一条优先）', async () => {
    nextId += 1
    const briefing: TaskEvent = {
      id: nextId,
      taskId: 101,
      type: 'comment',
      authorId: 7,
      authorType: 'agent',
      authorTaskId: 1,
      createdAt: nextId,
      content: '[@管理员](mention://user/1) 未审呈报',
      briefing: true,
    }
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [processComment(101, '前面一条'), briefing] }

    renderTask('/home/tasks/101')
    expect(await screen.findByText('未审呈报')).toBeInTheDocument()
    // 前面那条仍是两行。
    expect(screen.getAllByRole('button', { name: '展开 产品架构师 的消息' })).toHaveLength(1)
  })

  it('同任务内定位到折叠的过程消息：先展开', async () => {
    const first = processComment(101, '第一条过程消息')
    const last = processComment(101, '最后一条')
    taskStore.taskById = { 101: createTask(101) }
    taskStore.eventLogs = { 101: [first, last] }

    renderTask('/home/tasks/101', first.id)
    await screen.findByRole('button', { name: '展开 产品架构师 的消息' })
    fireEvent.click(screen.getByRole('button', { name: '定位到这条' }))
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: '展开 产品架构师 的消息' }),
      ).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument()
  })
})
