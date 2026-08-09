import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'

const virtuoso = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  mountCount: 0,
}))

vi.mock('react-virtuoso', async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import('react')
  const MockVirtuoso = forwardRef<
    unknown,
    { data?: unknown[]; itemContent?: (index: number, item: unknown) => React.ReactNode }
  >(({ data = [], itemContent }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: virtuoso.scrollToIndex }))
    useEffect(() => {
      virtuoso.mountCount += 1
    }, [])
    return (
      <div data-testid="virtuoso">
        {data.map((item, index) => (
          <div key={(item as { id: string | number }).id}>{itemContent?.(index, item)}</div>
        ))}
      </div>
    )
  })
  return { Virtuoso: MockVirtuoso }
})

vi.mock('@/components/markdown/markdown-renderer.js', () => ({
  MarkdownRenderer: ({
    onPreviewRequest,
  }: {
    onPreviewRequest?: (target: { kind: 'image'; url: string; alt: string }) => void
  }) => (
    <button
      type="button"
      onClick={() =>
        onPreviewRequest?.({ kind: 'image', url: 'http://example.com/preview.png', alt: '预览图' })
      }
    >
      打开预览
    </button>
  ),
}))
vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/tasks/agent-button-row', () => ({
  AgentButtonRow: () => <div data-testid="agent-row">agents</div>,
}))
vi.mock('@/components/tasks/task-detail-header', () => ({
  TaskDetailHeader: () => <div data-testid="task-header">header</div>,
}))
vi.mock('@/components/tasks/task-detail-sheet', () => ({ TaskDetailSheet: () => null }))
vi.mock('@/components/tasks/task-input-bar', () => ({
  TaskInputBar: () => <input data-testid="task-input" aria-label="评论输入" />,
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
    handleMoveToPending: vi.fn(),
    handlePauseAgent: vi.fn(),
    handleResumeAgent: vi.fn(),
    handleAgentClick: vi.fn(),
    handleMentionClick: vi.fn(),
    handleTrigger: vi.fn(),
    triggering: false,
    closing: false,
    reopening: false,
  }),
}))

const taskStore = {
  tasks: {} as Record<string, TaskConfig>,
  eventLogs: {} as Record<string, TaskEvent[]>,
  sending: false,
  loadTask: vi.fn(),
  markAsRead: vi.fn(),
}

vi.mock('@/services/task-store', () => ({ useTaskStore: () => taskStore }))
vi.mock('@/services/session-store', () => ({
  useSessionStore: () => ({ fetchSessions: vi.fn(), sessions: {} }),
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: () => ({ agents: [], fetchAgents: vi.fn() }),
}))

import { TaskDetail } from '@/pages/tasks/detail'

function createTask(id: string, description = ''): TaskConfig {
  return {
    id,
    num: 1,
    repoId: 'repo-1',
    title: id,
    description,
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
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
  }
}

function createComment(taskId: string, id: number): TaskEvent {
  return {
    id,
    task_id: taskId,
    type: 'comment',
    author_id: 'boss',
    author_type: 'human',
    created_at: id,
    content: `comment ${id}`,
  }
}

function createWorkflowActionWithImage(taskId: string, id: number): TaskEvent {
  return {
    id,
    task_id: taskId,
    type: 'workflow_action',
    workflow_action: 'request-review',
    old_stage: 'developing',
    new_stage: 'reviewing',
    author_id: 'example',
    author_type: 'agent',
    created_at: id,
    content: '![成果截图](http://example.com/preview.png)',
  }
}

function TaskNavigation() {
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => navigate('/home/tasks/a')}>
        A
      </button>
      <button type="button" onClick={() => navigate('/home/tasks/b')}>
        B
      </button>
    </>
  )
}

function TaskDetailRoute() {
  return (
    <MemoryRouter initialEntries={['/home/tasks/a']}>
      <TaskNavigation />
      <Routes>
        <Route path="/home/tasks/:id" element={<TaskDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('TaskDetail initial scroll', () => {
  beforeEach(() => {
    virtuoso.scrollToIndex.mockReset()
    virtuoso.mountCount = 0
    taskStore.tasks = {}
    taskStore.eventLogs = {}
    taskStore.loadTask.mockReset()
    taskStore.markAsRead.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it('positions the reused detail view at the end on every A → B → A visit', async () => {
    taskStore.tasks = { a: createTask('a'), b: createTask('b') }
    taskStore.eventLogs = {
      a: [createComment('a', 1)],
      b: [createComment('b', 2)],
    }

    render(<TaskDetailRoute />)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1))

    fireEvent.click(document.querySelector('button:nth-of-type(2)')!)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(2))

    fireEvent.click(document.querySelector('button:nth-of-type(1)')!)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(3))

    expect(virtuoso.mountCount).toBe(1)
    expect(virtuoso.scrollToIndex).toHaveBeenLastCalledWith({ index: 'LAST', align: 'end' })
  })

  it('positions A again after visiting a task with no display items', async () => {
    taskStore.tasks = { a: createTask('a'), b: createTask('b') }
    taskStore.eventLogs = {
      a: [createComment('a', 1)],
      b: [],
    }

    render(<TaskDetailRoute />)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1))

    fireEvent.click(document.querySelector('button:nth-of-type(2)')!)
    expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1)

    fireEvent.click(document.querySelector('button:nth-of-type(1)')!)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(2))
  })

  it('waits for the current task event cache instead of a cached description', async () => {
    taskStore.tasks = { a: createTask('a', 'already cached description') }

    const { rerender } = render(<TaskDetailRoute />)
    expect(virtuoso.scrollToIndex).not.toHaveBeenCalled()

    taskStore.eventLogs = { a: [] }
    rerender(<TaskDetailRoute />)

    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1))
  })

  it('shows a preview over the task header, agents, and comments while keeping the input mounted', async () => {
    taskStore.tasks = { a: createTask('a', '![预览图](http://example.com/preview.png)') }
    taskStore.eventLogs = { a: [] }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))

    expect(screen.getByTestId('task-header')).toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: '评论输入' })
    input.focus()
    fireEvent.change(input, { target: { value: '边看边回复' } })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('边看边回复')
    expect(screen.getByRole('img', { name: '预览图' })).toHaveAttribute(
      'src',
      'http://example.com/preview.png',
    )
    const hiddenTaskRegion = screen.getByTestId('task-header').closest('[aria-hidden="true"]')
    expect(hiddenTaskRegion).not.toBeNull()
    expect(hiddenTaskRegion).toContainElement(screen.getByTestId('agent-row'))
    expect(hiddenTaskRegion).not.toContainElement(input)
  })

  it('keeps workflow action image previews inline and the task input interactive', async () => {
    taskStore.tasks = { a: createTask('a') }
    taskStore.eventLogs = { a: [createWorkflowActionWithImage('a', 1)] }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))

    expect(screen.getByLabelText('附件预览')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: '评论输入' })
    input.focus()
    fireEvent.change(input, { target: { value: '边看成果边回复' } })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('边看成果边回复')
  })

  it('discards a preview when navigating to another task and does not restore it on return', async () => {
    taskStore.tasks = {
      a: createTask('a', '![预览图](http://example.com/preview.png)'),
      b: createTask('b'),
    }
    taskStore.eventLogs = { a: [], b: [] }

    render(<TaskDetailRoute />)
    fireEvent.click(await screen.findByRole('button', { name: '打开预览' }))
    expect(screen.getByRole('img', { name: '预览图' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    await waitFor(() =>
      expect(screen.queryByRole('img', { name: '预览图' })).not.toBeInTheDocument(),
    )

    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    expect(screen.queryByRole('img', { name: '预览图' })).not.toBeInTheDocument()
  })

  it('does not reposition the reader when a later event arrives in the same task', async () => {
    taskStore.tasks = { a: createTask('a') }
    taskStore.eventLogs = { a: [createComment('a', 1)] }

    const { rerender } = render(<TaskDetailRoute />)
    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1))

    taskStore.eventLogs = { a: [createComment('a', 1), createComment('a', 2)] }
    rerender(<TaskDetailRoute />)

    await waitFor(() => expect(virtuoso.scrollToIndex).toHaveBeenCalledTimes(1))
  })
})
