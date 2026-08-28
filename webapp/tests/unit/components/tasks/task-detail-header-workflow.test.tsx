import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'

const TASK: TaskConfig = {
  id: 101,
  repoId: 1,
  title: '五阶段流程',
  description: '',
  status: 'open',
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'acceptance',
  privilegedMode: true,
  lastEventId: 1,
  parentId: null,
  relatedIds: [],
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
  isPinned: false,
  recurrenceRule: null,
  dtstart: null,
  nextRunAt: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
}

describe('TaskDetailHeader workflow badge', () => {
  it('在任务编号右侧显示 Workflow 阶段和小型特权标识，不显示 legacy Stage', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} repoName="BeeCodeAI" onTogglePinned={vi.fn()} />
      </MemoryRouter>,
    )

    expect(screen.getByText('BeeCodeAI#101')).toBeInTheDocument()
    expect(screen.getByText('验收')).toBeInTheDocument()
    expect(screen.getByText('特权')).toBeInTheDocument()
  })

  it('uses the right title-bar action to toggle pinning', () => {
    const onTogglePinned = vi.fn()
    const { rerender } = render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} onTogglePinned={onTogglePinned} />
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: '置顶任务' }))
    expect(onTogglePinned).toHaveBeenCalledOnce()

    rerender(
      <MemoryRouter>
        <TaskDetailHeader task={{ ...TASK, isPinned: true }} onTogglePinned={onTogglePinned} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('button', { name: '取消置顶' })).toBeInTheDocument()
  })
})

it('returns Task detail to the Task list even when history contains another detail entry', async () => {
  render(
    <MemoryRouter initialEntries={['/home/tasks/old', '/home/tasks/task-1']} initialIndex={1}>
      <Routes>
        <Route path="/home" element={<div>Task list reached</div>} />
        <Route
          path="/home/tasks/:id"
          element={<TaskDetailHeader task={TASK} onTogglePinned={vi.fn()} />}
        />
      </Routes>
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '返回任务列表' }))
  expect(await screen.findByText('Task list reached')).toBeInTheDocument()
})
