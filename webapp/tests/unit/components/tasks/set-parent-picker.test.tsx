import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SetParentPicker } from '@/components/tasks/set-parent-picker'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useAgentStore } from '@/services/agent-store'
import { useTaskStore } from '@/services/task-store'

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 3,
    repoId: 1,
    title: 'Child',
    description: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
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
    lastTriggeredAt: null,
    recurringAgentIds: [],
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

describe('SetParentPicker', () => {
  beforeEach(() => {
    useAgentStore.setState({ agents: [], loading: false, error: null })
  })

  it('lists related tasks, greys out closed ones and marks the current parent', () => {
    const child = task({ relatedIds: [1, 2], parentTaskId: 1, parentTitle: 'Parent A' })
    useTaskStore.setState({
      taskById: {
        1: task({ id: 1, title: 'Parent A' }),
        2: task({ id: 2, title: 'Closed B', status: 'closed' }),
      },
      setParent: vi.fn(),
      refreshTaskMetadata: vi.fn(),
    })

    render(<SetParentPicker open onClose={vi.fn()} task={child} />)

    expect(screen.getByText('无')).toBeInTheDocument()
    expect(screen.getByText('已选')).toBeInTheDocument()
    expect(screen.getByText('Parent A').closest('button')).not.toBeDisabled()
    expect(screen.getByText('Closed B').closest('[data-picker-disabled]')).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('calls the store with null to detach the parent', async () => {
    const setParent = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    const child = task({ relatedIds: [1], parentTaskId: 1, parentTitle: 'Parent A' })
    useTaskStore.setState({
      taskById: { 1: task({ id: 1, title: 'Parent A' }) },
      setParent,
      refreshTaskMetadata: vi.fn(),
    })

    render(<SetParentPicker open onClose={onClose} task={child} />)
    fireEvent.click(screen.getByText('无'))

    await waitFor(() => expect(setParent).toHaveBeenCalledWith(3, null))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('shows the empty guidance when the task has no related tasks', () => {
    useTaskStore.setState({
      taskById: {},
      setParent: vi.fn(),
      refreshTaskMetadata: vi.fn(),
    })

    render(<SetParentPicker open onClose={vi.fn()} task={task()} />)

    expect(screen.getByText(/还没有关联任务/)).toBeInTheDocument()
  })

  it('hydrates missing related tasks without touching list indexes', async () => {
    const refreshTaskMetadata = vi.fn().mockResolvedValue(undefined)
    useTaskStore.setState({ taskById: {}, setParent: vi.fn(), refreshTaskMetadata })

    render(<SetParentPicker open onClose={vi.fn()} task={task({ relatedIds: [9] })} />)

    await waitFor(() =>
      expect(refreshTaskMetadata).toHaveBeenCalledWith(9, {
        throwOnError: true,
        updateListIndex: false,
      }),
    )
  })
})
