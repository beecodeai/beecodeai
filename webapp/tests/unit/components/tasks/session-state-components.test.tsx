import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { TaskCard } from '@/components/tasks/task-card'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useSessionStore } from '@/services/session-store'
import { createInitialTaskConfig } from '@/services/task-state-machine'

const task = {
  ...createInitialTaskConfig(),
  id: 1,
  repoId: 1,
  title: 'State task',
  agentIds: [1],
  isRecurring: true,
}

const session = {
  id: 1,
  taskId: 1,
  agentId: 1,
  computerId: 1,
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
    useSessionStore.setState({ sessions: { 1: [session] } })
    useAgentStore.setState({
      agents: [
        {
          id: 1,
          computerId: 1,
          name: 'Agent A',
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
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Computer A',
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
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')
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
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')

    rerender(<AgentButtonRow taskId={1} onAgentClick={vi.fn()} />)
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
  })

  it('marks a Session ended by Computer deletion even when deleted Computers are absent from list', () => {
    useSessionStore.setState({
      sessions: {
        1: [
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
          agentId={1}
          agentName="Agent A"
          desiredState="active"
          desiredReason="task_lifecycle"
          lastStatus="turn_running"
          lastStatusAt={100}
          taskTitle="State task"
          computerId={1}
          reachability="offline"
          contextUsage={null}
        />
      </MemoryRouter>,
    )
    expect(container.querySelector('[data-state="turn-running"]')).toHaveTextContent('Agent A')
    expect(screen.getByText('离线')).toBeInTheDocument()
    expect(screen.getByText('State task')).toBeInTheDocument()
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Computer：/)).not.toBeInTheDocument()
  })
})
