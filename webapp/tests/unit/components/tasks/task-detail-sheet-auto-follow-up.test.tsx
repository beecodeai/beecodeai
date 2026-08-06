import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { TaskDetailSheet } from '@/components/tasks/task-detail-sheet'
import type { TaskConfig } from '@/lib/schemas/task-events'

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 'task-1',
    num: 1,
    repoId: 'repo-1',
    title: 'Task',
    description: '',
    status: 'open',
    agentIds: ['alpha'],
    pausedAgentIds: [],
    executorAgentId: 'alpha',
    reviewerAgentId: 'alpha',
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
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
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

function renderSheet(taskConfig: TaskConfig, onAutoFollowUpChange = vi.fn()) {
  render(
    <MemoryRouter>
      <TaskDetailSheet
        task={taskConfig}
        eventLogs={[]}
        open
        onClose={vi.fn()}
        onMoveToPending={vi.fn()}
        onAutoFollowUpChange={onAutoFollowUpChange}
      />
    </MemoryRouter>,
  )
  return onAutoFollowUpChange
}

describe('TaskDetailSheet auto follow-up', () => {
  it('shows the fixed interval and lets Boss toggle the switch', async () => {
    const onChange = renderSheet(task())

    expect(screen.getByText('自动跟进')).toBeInTheDocument()
    expect(screen.getByText('开启后：15 分钟无 Agent 回复时自动跟进')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: '自动跟进' }))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith(true))
  })

  it('shows why an enabled follow-up is paused', () => {
    renderSheet(task({ autoFollowUpEnabled: true, workflowStage: 'done' }))

    expect(screen.getByText('已暂停：任务已完成')).toBeInTheDocument()
  })
})
