import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentButtonRow } from '@/components/tasks/agent-button-row'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { TaskCard } from '@/components/tasks/task-card'
import { SessionLoadingPage } from '@/pages/tasks/session-detail-page-states'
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
  recurringAgentIds: [1],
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
    useSessionStore.setState({
      sessionById: { 1: session },
      sessionIdsByTask: { 1: [1] },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
      loadedTaskIds: { 1: true },
      loadingTaskIds: {},
      taskErrors: {},
    })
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
          reachability: 'online',
          lastSeenAt: 100,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
  })

  it('renders an idle Task without an unread dot', () => {
    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')
    expect(screen.queryByText(/目标运行/)).not.toBeInTheDocument()
    expect(container.querySelector('[data-testid="task-unread-dot"]')).not.toBeInTheDocument()
  })

  it('uses the blue Task dot only for unread state, including closed Tasks', () => {
    const { container, rerender } = render(
      <TaskCard timeBasis="read" task={task} isUnread={true} onClick={vi.fn()} />,
    )
    expect(container.querySelector('[data-testid="task-unread-dot"]')).toHaveStyle({
      backgroundColor: '#007aff',
    })

    rerender(
      <TaskCard
        timeBasis="read"
        task={{ ...task, status: 'closed' }}
        isUnread={true}
        onClick={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-testid="task-unread-dot"]')).toHaveStyle({
      backgroundColor: '#007aff',
    })
  })

  it.each([
    ['turn_running', 'active', 'running'],
    ['ended', 'ended', 'closed'],
    ['failed', 'active', 'failed'],
  ] as const)(
    'renders the homepage badge from the startup summary: %s',
    (lastStatus, desiredState, expectedState) => {
      useSessionStore.setState({
        sessionById: { 1: { ...session, lastStatus, desiredState } },
        latestSessionIdByTaskAgent: { '1:1': 1 },
        latestSummaryLoadedTaskIds: { 1: true },
      })

      const { container } = render(
        <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
      )

      expect(container.querySelector(`[data-state="${expectedState}"]`)).toHaveTextContent(
        'Agent A',
      )
    },
  )

  it('omits the ordinary Task Agent row when the Task has no current members', () => {
    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={{ ...task, agentIds: [] }}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )

    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(container.querySelector('.task-card-metadata-row')).toBeInTheDocument()
  })

  it('renders the latest closed Session for a paused Task Agent', () => {
    useSessionStore.setState({
      sessionById: {
        1: {
          ...session,
          desiredState: 'ended',
          desiredReason: 'agent_paused',
          lastStatus: 'ended',
          desiredEndedAt: 101,
        },
      },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
    })

    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={{ ...task, agentIds: [], pausedAgentIds: [1] }}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )

    expect(container.querySelector('[data-state="closed"]')).toHaveTextContent('Agent A')
    expect(container.querySelector('.task-card-agent-row')).toBeInTheDocument()
    expect(container.querySelector('[data-testid="task-unread-dot"]')).not.toBeInTheDocument()
  })

  it('omits the Agent row on a closed Task even when a Session snapshot is cached', () => {
    // 已关闭任务不再同步会话摘要；缓存里的快照可能是关闭前的「空闲/运行中」，卡片不能当真。
    useSessionStore.setState({
      sessionById: { 1: { ...session, lastStatus: 'turn_running' } },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
    })

    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={{ ...task, status: 'closed' }}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )

    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(container.querySelector('.agent-status-row')).not.toBeInTheDocument()
    expect(container.querySelector('.task-card-metadata-row')).toBeInTheDocument()
    expect(screen.queryByText('Agent A')).not.toBeInTheDocument()
  })

  it('shows 已关闭 instead of Agent badges on a closed recurring Task', () => {
    useSessionStore.setState({
      sessionById: { 1: { ...session, lastStatus: 'turn_running' } },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
    })

    const { container } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={{ ...task, status: 'closed' }}
        isUnread={false}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )

    expect(container.querySelector('.agent-status-row')).not.toBeInTheDocument()
    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(container.querySelector('.task-card-trigger-row')).toHaveTextContent('已关闭')
    expect(screen.queryByRole('button', { name: '执行' })).not.toBeInTheDocument()
  })

  it('keeps the paused target state on an offline Computer before Runtime absence is observed', () => {
    useSessionStore.setState({
      sessionById: {
        1: {
          ...session,
          desiredState: 'ended',
          desiredReason: 'agent_paused',
          lastStatus: 'idle',
          desiredEndedAt: 101,
        },
      },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
    })
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Computer A',
          reachability: 'offline',
          lastSeenAt: 100,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={{ ...task, agentIds: [], pausedAgentIds: [1] }}
        isUnread={false}
        onClick={vi.fn()}
      />,
    )

    const badge = container.querySelector('[data-state="closed"]')
    expect(badge).toHaveTextContent('Agent A')
    expect(badge).toHaveAttribute('data-reachability', 'offline')
    expect(badge).toHaveAttribute('data-motion', 'none')
  })

  it('omits Session synchronization state before the projection is known', () => {
    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: {},
      loadedTaskIds: {},
      loadingTaskIds: { 1: true },
      taskErrors: {},
    })

    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )

    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(screen.queryByText(/Session (加载中|加载失败|数据异常)/)).not.toBeInTheDocument()
  })

  it('keeps Session request errors out of the Task card', () => {
    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: {},
      loadedTaskIds: {},
      loadingTaskIds: { 1: false },
      taskErrors: { 1: 'network failed' },
    })

    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )

    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(screen.queryByText(/Session (加载中|加载失败|数据异常)/)).not.toBeInTheDocument()
  })

  it('offers a retry when the Session detail list failed to load', () => {
    const onRetry = vi.fn()
    render(<SessionLoadingPage error="network failed" loading={false} onRetry={onRetry} />)

    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    expect(screen.getByText('对话加载失败')).toBeInTheDocument()
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('does not turn a Task/Session projection race into a data error', () => {
    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: { 1: true },
      loadedTaskIds: { 1: true },
      loadingTaskIds: { 1: false },
    })

    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )

    expect(container.querySelector('.task-card-agent-row')).not.toBeInTheDocument()
    expect(screen.queryByText(/Session (加载中|加载失败|数据异常)/)).not.toBeInTheDocument()
  })

  it('renders a known session.created projection before the full summary is loaded', () => {
    useSessionStore.setState({
      sessionById: { 1: session },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: {},
    })

    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )

    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')
    expect(screen.queryByText(/Session (加载中|加载失败|数据异常)/)).not.toBeInTheDocument()
  })

  it('renders RecurringTaskCard and AgentButtonRow from the same projected badge', () => {
    const { container, rerender } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={false}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')

    rerender(<AgentButtonRow taskId={1} onAgentClick={vi.fn()} />)
    expect(container.querySelector('[data-state="idle"]')).toHaveTextContent('Agent A')
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
  })

  it('uses the blue unread dot on recurring Tasks and hides it after reading', () => {
    const { container, rerender } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={true}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-testid="task-unread-dot"]')).toHaveStyle({
      backgroundColor: '#007aff',
    })

    rerender(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={false}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-testid="task-unread-dot"]')).not.toBeInTheDocument()
  })

  it('shows the @ mark instead of the unread dot on recurring Tasks', () => {
    const { container } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={true}
        isMentioned={true}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(container.querySelector('[data-testid="task-mention-mark"]')).toBeInTheDocument()
    expect(container.querySelector('[data-testid="task-unread-dot"]')).not.toBeInTheDocument()
  })

  it('keeps recurring waiting, triggering, and running states distinct', () => {
    const onTrigger = vi.fn()
    const waitingTask = { ...task, agentIds: [] }
    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: { 1: true },
      loadedTaskIds: { 1: true },
      loadingTaskIds: { 1: false },
      taskErrors: {},
    })

    const { rerender } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={waitingTask}
        isUnread={false}
        onTrigger={onTrigger}
        onClickTask={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '执行' }))
    expect(onTrigger).toHaveBeenCalledWith(1)
    expect(screen.queryByText('Agent A')).not.toBeInTheDocument()
    expect(document.querySelector('.task-card-trigger-row')).toHaveTextContent('待触发')
    expect(document.querySelector('.task-card-agent-row')).not.toBeInTheDocument()

    rerender(
      <RecurringTaskCard
        timeBasis="read"
        task={waitingTask}
        isUnread={false}
        onTrigger={onTrigger}
        onClickTask={vi.fn()}
        triggering
      />,
    )
    expect(screen.getByText('触发中')).toBeVisible()
    expect(screen.queryByRole('button', { name: '执行' })).not.toBeInTheDocument()
    expect(screen.queryByText('Agent A')).not.toBeInTheDocument()
    expect(document.querySelector('.task-card-trigger-row')).toBeInTheDocument()

    useSessionStore.setState({
      sessionById: { 1: session },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
      loadedTaskIds: { 1: true },
      loadingTaskIds: { 1: false },
      taskErrors: {},
    })
    rerender(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={false}
        onTrigger={onTrigger}
        onClickTask={vi.fn()}
      />,
    )
    expect(screen.getByText('Agent A')).toBeVisible()
    expect(document.querySelector('.task-card-agent-row')).toBeInTheDocument()
    expect(document.querySelector('.task-card-trigger-row')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '执行' })).not.toBeInTheDocument()
    expect(screen.queryByText('触发中')).not.toBeInTheDocument()
  })

  it('distinguishes an unloaded Agent history row from a loaded empty row', () => {
    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: {},
      loadedTaskIds: {},
      loadingTaskIds: { 1: true },
    })
    const { rerender } = render(<AgentButtonRow taskId={1} onAgentClick={vi.fn()} />)
    expect(screen.getByText('对话加载中')).toBeInTheDocument()

    useSessionStore.setState({
      sessionById: {},
      latestSessionIdByTaskAgent: {},
      latestSummaryLoadedTaskIds: { 1: true },
      loadedTaskIds: { 1: true },
      loadingTaskIds: { 1: false },
    })
    rerender(<AgentButtonRow taskId={1} onAgentClick={vi.fn()} />)
    expect(screen.queryByText('对话加载中')).not.toBeInTheDocument()
  })

  it('marks a Session ended by Computer deletion even when deleted Computers are absent from list', () => {
    useSessionStore.setState({
      sessionById: {
        1: {
          ...session,
          desiredState: 'ended',
          desiredReason: 'computer_deleted',
          lastStatus: 'turn_running',
        },
      },
      latestSessionIdByTaskAgent: { '1:1': 1 },
      latestSummaryLoadedTaskIds: { 1: true },
    })
    useComputerStore.setState({ computers: [] })

    const { container } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )
    const badge = container.querySelector('[data-state="ended"]')
    expect(badge).toHaveTextContent('Agent A')
    expect(badge).not.toHaveTextContent('状态未知')
    expect(badge).toHaveAttribute('data-reachability', 'deleted')
    expect(badge).toHaveAttribute('data-motion', 'none')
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
    const badge = container.querySelector('[data-state="unknown"]')
    expect(badge).toHaveTextContent('Agent A')
    expect(badge).not.toHaveTextContent('状态未知')
    expect(badge).toHaveAttribute('aria-label', expect.stringContaining('Agent A：状态未知'))
    expect(screen.getByText('State task')).toBeInTheDocument()
    expect(screen.queryByText(/目标：/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Computer：/)).not.toBeInTheDocument()
  })
})
