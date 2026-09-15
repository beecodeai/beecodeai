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
  autoFollowUpEnabled: true,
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
  it('在任务编号右侧显示阶段、特权和自动跟进标记', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} repoName="BeeCodeAI" onTogglePinned={vi.fn()} />
      </MemoryRouter>,
    )

    expect(screen.getByText('BeeCodeAI#101')).toBeInTheDocument()
    expect(screen.getByText('验收')).toBeInTheDocument()
    expect(screen.getByLabelText('特权模式已开启')).toBeVisible()
    expect(screen.getByLabelText('自动跟进已开启')).toBeVisible()
  })

  it('在特权和自动跟进关闭时不显示对应标记', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader
          task={{ ...TASK, privilegedMode: false, autoFollowUpEnabled: false }}
          onTogglePinned={vi.fn()}
        />
      </MemoryRouter>,
    )

    expect(screen.queryByLabelText('特权模式已开启')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('自动跟进已开启')).not.toBeInTheDocument()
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

  it.each([
    ['holding', '长按关闭任务 · 2 个智能体', [1, 2]],
    ['submitting', '正在关闭任务 · 2 个智能体', []],
  ] as const)(
    'uses the same single-line close feedback layout for %s',
    (state, label, agentIds) => {
      render(
        <MemoryRouter>
          <TaskDetailHeader
            task={{ ...TASK, agentIds: [...agentIds] }}
            onTogglePinned={vi.fn()}
            closeHoldState={state}
            closeAgentCount={2}
          />
        </MemoryRouter>,
      )

      const feedback = screen.getByRole('status', { name: label })
      expect(feedback).toHaveAttribute('data-close-feedback-layout', 'compact')
      expect(feedback).toHaveTextContent(label)
      expect(screen.getByLabelText('关闭任务进度')).toBeInTheDocument()
      if (state === 'holding') {
        expect(screen.getByLabelText('关闭任务进度').querySelectorAll('circle')[1]).toHaveClass(
          'close-task-progress-ring',
        )
      }
      expect(screen.queryByText('五阶段流程')).not.toBeInTheDocument()
    },
  )

  it('keeps the title slot height stable while close feedback is shown', () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} onTogglePinned={vi.fn()} />
      </MemoryRouter>,
    )
    const idleSlot = container.querySelector('[data-task-title-slot="true"]')
    expect(idleSlot).toHaveClass('h-[42px]')

    rerender(
      <MemoryRouter>
        <TaskDetailHeader
          task={{ ...TASK, agentIds: [1, 2] }}
          onTogglePinned={vi.fn()}
          closeHoldState="holding"
          closeAgentCount={2}
        />
      </MemoryRouter>,
    )
    expect(container.querySelector('[data-task-title-slot="true"]')).toHaveClass('h-[42px]')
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
