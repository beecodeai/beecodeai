import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { TaskCard } from '@/components/tasks/task-card'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { createInitialTaskConfig } from '@/services/task-state-machine'

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return { ...createInitialTaskConfig(), id: 10, repoId: 1, title: '子任务', ...overrides }
}

describe('TaskCard parent marker', () => {
  it('shows the arrow marker only for a child Task', () => {
    const { container, rerender } = render(
      <TaskCard
        timeBasis="read"
        task={task({ parentTaskId: 5 })}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )
    expect(container.querySelector('.lucide-corner-down-right')).not.toBeNull()

    rerender(<TaskCard timeBasis="read" task={task()} isUnread={false} onClick={vi.fn()} />)
    expect(container.querySelector('.lucide-corner-down-right')).toBeNull()
  })

  it('owner 为空时显示「未指派」，不用创建人顶替', () => {
    const { rerender } = render(
      <TaskCard
        timeBasis="read"
        task={task({ ownerUserId: null, createdByUserId: 7 })}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )
    expect(screen.getByText('未指派')).toBeInTheDocument()

    rerender(
      <TaskCard
        timeBasis="read"
        task={task({ ownerUserId: 7, createdByUserId: 7 })}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )
    expect(screen.queryByText('未指派')).not.toBeInTheDocument()
  })
})

describe('TaskDetailHeader parent marker', () => {
  it('shows an accessible arrow marker for a child Task only', () => {
    const { rerender } = render(
      <MemoryRouter>
        <TaskDetailHeader task={task({ parentTaskId: 5 })} />
      </MemoryRouter>,
    )
    expect(screen.getByLabelText('子任务')).toBeInTheDocument()

    rerender(
      <MemoryRouter>
        <TaskDetailHeader task={task()} />
      </MemoryRouter>,
    )
    expect(screen.queryByLabelText('子任务')).not.toBeInTheDocument()
  })
})
