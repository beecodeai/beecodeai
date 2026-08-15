import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { TaskCard } from '@/components/tasks/task-card'
import { useComputerStore } from '@/services/computer-store'
import { useSessionStore } from '@/services/session-store'
import { createInitialTaskConfig } from '@/services/task-state-machine'

const task = {
  ...createInitialTaskConfig(),
  id: 'task-1',
  num: 1,
  repoId: 'repo',
  title: 'State task',
  agentIds: ['agent-a'],
  isRecurring: true,
}

const session = {
  id: 'session-1',
  taskId: 'task-1',
  agentId: 'agent-a',
  computerId: 'computer-a',
  desiredState: 'active' as const,
  desiredReason: 'task_lifecycle' as const,
  lastStatus: 'idle' as const,
  lastStatusAt: 100,
  createdAt: 100,
  updatedAt: 100,
  desiredEndedAt: null,
}

describe('Session state components', () => {
  beforeEach(() => {
    useSessionStore.setState({ sessions: { 'task-1': [session] } })
    useComputerStore.setState({
      computers: [
        {
          id: 'computer-a',
          displayName: 'Computer A',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
  })

  it('renders TaskCard with the projected idle badge and no running dot', () => {
    const { container } = render(
      <TaskCard task={task} isUnread={false} commentPreview={null} onClick={vi.fn()} />,
    )
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('agent-a')
    expect(screen.queryByText(/目标运行/)).not.toBeInTheDocument()
    expect(container.querySelector('[aria-hidden="true"]')).toHaveStyle({
      backgroundColor: '#8e8e93',
    })
  })

  it('renders RecurringTaskCard and AgentButtonRow from the same projected badge', () => {
    const { container, rerender } = render(
      <RecurringTaskCard
        task={task}
        isUnread={false}
        commentPreview={null}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('agent-a')

    rerender(<AgentButtonRow taskId="task-1" onAgentClick={vi.fn()} />)
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('agent-a')
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
  })

  it('marks a Session ended by Computer deletion even when deleted Computers are absent from list', () => {
    useSessionStore.setState({
      sessions: {
        'task-1': [
          {
            ...session,
            desiredState: 'ended',
            desiredReason: 'computer_deleted',
            lastStatus: 'turn_running',
          },
        ],
      },
    })
    useComputerStore.setState({ computers: [] })

    const { container } = render(
      <TaskCard task={task} isUnread={false} commentPreview={null} onClick={vi.fn()} />,
    )
    const badge = container.querySelector('[data-state="closing"]')
    expect(badge).toHaveTextContent('已删除')
    expect(badge).toHaveAttribute('data-reachability', 'deleted')
    expect(badge).toHaveAttribute('data-live', 'false')
  })

  it('keeps SessionDetailHeader compact and places exact state outside the title', () => {
    const { container } = render(
      <MemoryRouter>
        <SessionDetailHeader
          agentId="agent-a"
          desiredState="active"
          desiredReason="task_lifecycle"
          lastStatus="turn_running"
          lastStatusAt={100}
          taskTitle="State task"
          computerId="computer-a"
          reachability="offline"
          contextUsage={null}
        />
      </MemoryRouter>,
    )
    expect(container.querySelector('[data-state="turn-running"]')).toHaveTextContent('agent-a')
    expect(screen.getByText('离线')).toBeInTheDocument()
    expect(screen.getByText('State task')).toBeInTheDocument()
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Computer：/)).not.toBeInTheDocument()
  })
})
