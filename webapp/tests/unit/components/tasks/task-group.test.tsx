import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskGroup } from '@/components/tasks/task-group.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useAgentStore } from '@/services/agent-store'

function makeTask(id: string, title: string): TaskConfig {
  return {
    id,
    num: 1,
    repoId: 'repo-a',
    title,
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    workflowStage: 'discussing',
    privilegedMode: false,
    autoFollowUpEnabled: false,
    lastEventId: null,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    closedAt: null,
  }
}

describe('TaskGroup', () => {
  beforeEach(() => {
    useAgentStore.setState({ agents: [] })
  })

  it('renders group title and count', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('进行中')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it('shows task titles when expanded by default', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('Task 1')).toBeVisible()
    expect(screen.getByText('Task 2')).toBeVisible()
  })

  it('hides task titles after clicking header', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
      />,
    )

    const header = screen.getByRole('button', { name: /进行中/i })
    fireEvent.click(header)

    expect(screen.queryByText('Task 1')).not.toBeInTheDocument()
    expect(screen.queryByText('Task 2')).not.toBeInTheDocument()
  })

  it('exposes a stable named Task entry and navigates to Task detail', async () => {
    function TaskGroupRoute() {
      const navigate = useNavigate()
      return (
        <TaskGroup
          timeBasis="read"
          title="进行中"
          count={1}
          tasks={[makeTask('task-qa', 'BPR 5 APK 验收')]}
          defaultOpen
          isUnread={() => false}
          onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
        />
      )
    }

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={<TaskGroupRoute />} />
          <Route path="/home/tasks/:id" element={<div>Task 详情</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '打开任务 BPR 5 APK 验收' }))
    expect(await screen.findByText('Task 详情')).toBeInTheDocument()
  })

  it('does not render a misleading count when count is not provided', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        tasks={[]}
        defaultOpen={false}
        isUnread={() => false}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('已关闭')).toBeInTheDocument()
    expect(screen.queryByText('0')).not.toBeInTheDocument()
  })

  it('shows an error row even when some tasks are already loaded (pagination failure)', () => {
    const onRetry = vi.fn()
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        count={2}
        tasks={[makeTask('c1', 'Closed 1')]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
        error="boom"
        onRetry={onRetry}
      />,
    )

    expect(screen.getByText('Closed 1')).toBeVisible()
    expect(screen.getByText(/加载失败：boom/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('calls onOpen when an initially-collapsed group is expanded (lazy load trigger)', () => {
    const onOpen = vi.fn()
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        count={0}
        tasks={[]}
        defaultOpen={false}
        isUnread={() => false}
        onClickTask={() => {}}
        onOpen={onOpen}
      />,
    )

    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /已关闭/i }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('shows a loading row while the lazy group is loading', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        count={0}
        tasks={[]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
        loading
      />,
    )

    expect(screen.getByText('加载中…')).toBeInTheDocument()
  })

  it('shows an error row with retry when the lazy load fails', () => {
    const onRetry = vi.fn()
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        count={0}
        tasks={[]}
        defaultOpen
        isUnread={() => false}
        onClickTask={() => {}}
        error="boom"
        onRetry={onRetry}
      />,
    )

    expect(screen.getByText(/加载失败：boom/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('shows collapsed header when count is zero', () => {
    render(
      <TaskGroup
        timeBasis="read"
        title="已关闭"
        count={0}
        tasks={[]}
        defaultOpen={false}
        isUnread={() => false}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('已关闭')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()
  })
})
