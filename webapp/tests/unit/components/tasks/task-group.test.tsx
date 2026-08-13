import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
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
    lastEventId: null,
    parentId: null,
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
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        commentPreviews={() => null}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('进行中')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it('shows task titles when expanded by default', () => {
    render(
      <TaskGroup
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        commentPreviews={() => null}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('Task 1')).toBeVisible()
    expect(screen.getByText('Task 2')).toBeVisible()
  })

  it('hides task titles after clicking header', () => {
    render(
      <TaskGroup
        title="进行中"
        count={2}
        tasks={[makeTask('i1', 'Task 1'), makeTask('i2', 'Task 2')]}
        defaultOpen
        isUnread={() => false}
        commentPreviews={() => null}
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
          title="进行中"
          count={1}
          tasks={[makeTask('task-qa', 'BPR 5 APK 验收')]}
          defaultOpen
          isUnread={() => false}
          commentPreviews={() => null}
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

  it('shows collapsed header when count is zero', () => {
    render(
      <TaskGroup
        title="已关闭"
        count={0}
        tasks={[]}
        defaultOpen={false}
        isUnread={() => false}
        commentPreviews={() => null}
        onClickTask={() => {}}
      />,
    )

    expect(screen.getByText('已关闭')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()
  })
})
