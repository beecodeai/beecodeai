import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'

const virtuoso = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  mountCount: 0,
}))

vi.mock('react-virtuoso', async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import('react')
  const MockVirtuoso = forwardRef<unknown, { data?: unknown[] }>(({ data = [] }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: virtuoso.scrollToIndex }))
    useEffect(() => {
      virtuoso.mountCount += 1
    }, [])
    return <div data-testid="virtuoso">{data.length}</div>
  })
  return { Virtuoso: MockVirtuoso }
})

vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/tasks/agent-button-row', () => ({ AgentButtonRow: () => null }))
vi.mock('@/components/tasks/task-detail-header', () => ({ TaskDetailHeader: () => null }))
vi.mock('@/components/tasks/task-detail-sheet', () => ({ TaskDetailSheet: () => null }))
vi.mock('@/components/tasks/task-input-bar', () => ({ TaskInputBar: () => null }))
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
vi.mock('@/services/stage-store', () => ({
  useStageStore: () => ({ stages: [], fetchStages: vi.fn() }),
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
    stage: null,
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
