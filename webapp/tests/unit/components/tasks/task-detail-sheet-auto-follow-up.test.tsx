import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskDetailSheet } from '@/components/tasks/task-detail-sheet'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useAgentStore } from '@/services/agent-store'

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
  afterEach(() => useAgentStore.setState({ agents: [], loading: false, error: null }))

  it('shows the fixed interval and lets Boss toggle the switch', async () => {
    const onChange = renderSheet(task())

    expect(screen.getByText('自动跟进')).toBeInTheDocument()
    expect(screen.getByText('开启后：15 分钟无 Agent 回复时自动跟进')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: '自动跟进' }))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith(true))
  })

  it('disables auto follow-up on a done task and explains why', () => {
    const onChange = renderSheet(task({ workflowStage: 'done' }))
    const switchEl = screen.getByRole('switch', { name: '自动跟进' })

    expect(switchEl).toBeDisabled()
    expect(screen.getByText('任务已完成，自动跟进不可开启')).toBeInTheDocument()
    fireEvent.click(switchEl)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('disables auto follow-up on a closed task and explains why', () => {
    renderSheet(task({ status: 'closed', workflowStage: 'acceptance' }))

    expect(screen.getByRole('switch', { name: '自动跟进' })).toBeDisabled()
    expect(screen.getByText('任务已关闭，自动跟进不可开启')).toBeInTheDocument()
  })

  it('shows the Agent name for a recurring Task default executor', () => {
    useAgentStore.setState({
      agents: [
        {
          id: 7,
          computerId: 1,
          name: '执行 Agent',
          providerId: null,
          builtinModel: '',
          description: '',
          runtimeType: 'claude',
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    renderSheet(task({ isRecurring: true, recurringAgentIds: [7] }))

    expect(screen.getByText('执行 Agent')).toBeInTheDocument()
  })

  it('shows the deleted Agent label for a missing recurring default executor', () => {
    renderSheet(task({ isRecurring: true, recurringAgentIds: [7] }))

    expect(screen.getByText('已删除 Agent')).toBeInTheDocument()
  })
})
