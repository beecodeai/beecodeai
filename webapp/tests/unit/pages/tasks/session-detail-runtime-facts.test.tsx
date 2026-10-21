import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runtimeInfo: vi.fn().mockResolvedValue({
    runtime: 'claude',
    context: { status: 'unavailable', reason: 'no_data', message: '暂无' },
    model: { status: 'unavailable', reason: 'no_data', message: '暂无' },
    reasoningEffort: { status: 'unavailable', reason: 'no_data', message: '暂无' },
  }),
  gitStatus: vi.fn().mockResolvedValue({ status: 'not_git' }),
  refreshSessionStatus: vi.fn().mockResolvedValue(undefined),
  refreshComputerHealth: vi.fn().mockResolvedValue(undefined),
  statusBySessionId: {
    1: {
      loading: false,
      value: {
        sessionId: 1,
        runtimePresent: true,
        lastStatus: 'idle',
        workdir: '/runtime/a ',
      },
      errorCode: null,
      error: null,
    },
    2: {
      loading: false,
      value: { sessionId: 2, runtimePresent: false, lastStatus: 'ended' },
      errorCode: null,
      error: null,
    },
  },
  healthByComputerId: {
    11: {
      reachability: 'online',
      resource: {
        sessions: [
          { sessionId: 999, memory: { currentBytes: 999 }, pids: { current: 9 } },
          { sessionId: 1, memory: { currentBytes: 123 }, pids: { current: 4 } },
        ],
      },
      health: null,
      errorCode: null,
      error: null,
      fetchedAt: 100,
      loading: false,
    },
    12: {
      reachability: 'online',
      resource: {
        sessions: [{ sessionId: 1, memory: { currentBytes: 777 }, pids: { current: 7 } }],
      },
      health: null,
      errorCode: null,
      error: null,
      fetchedAt: 200,
      loading: false,
    },
  },
}))

const sessions = [
  {
    id: 1,
    taskId: 101,
    computerId: 11,
    agentId: 21,
    desiredState: 'active',
    desiredReason: null,
    lastStatus: 'idle',
    lastStatusAt: 1,
  },
  {
    id: 2,
    taskId: 101,
    computerId: 12,
    agentId: 22,
    desiredState: 'ended',
    desiredReason: 'close',
    lastStatus: 'ended',
    lastStatusAt: 2,
  },
]

vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/chat/chat-message-list', () => ({ ChatMessageList: () => null }))
vi.mock('@/components/tasks/session-detail-header', () => ({
  SessionDetailHeader: ({ onClick }: { onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      打开详情
    </button>
  ),
}))
vi.mock('@/components/chat/session-info-sheet', () => ({
  SessionInfoSheet: (props: {
    open: boolean
    onClose: () => void
    workdirFact?: { status: string; value?: string }
    resourceFact?: { status: string; currentBytes?: number; processCount?: number }
    onRetryWorkdir?: () => void
    onRetryResource?: () => void
  }) => (
    <div data-testid="sheet" data-open={String(props.open)}>
      <span data-testid="workdir-fact">{JSON.stringify(props.workdirFact)}</span>
      <span data-testid="resource-fact">{JSON.stringify(props.resourceFact)}</span>
      <button type="button" onClick={props.onRetryWorkdir}>
        retry workdir
      </button>
      <button type="button" onClick={props.onRetryResource}>
        retry resource
      </button>
      {props.open && (
        <button type="button" onClick={props.onClose}>
          关闭详情
        </button>
      )}
    </div>
  ),
}))
vi.mock('@/pages/tasks/session-confirm-dialogs', () => ({ SessionConfirmDialogs: () => null }))
vi.mock('@/pages/tasks/use-session-subscription', () => ({
  useSessionSubscription: () => ({
    sessionFailed: false,
    loadPhase: 'ready',
    loadTiming: null,
    messagesError: null,
    relayState: 'idle',
    retryLoad: vi.fn(),
  }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ session: { runtimeInfo: mocks.runtimeInfo, gitStatus: mocks.gitStatus } }),
}))
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (state: unknown) => unknown) =>
    selector({
      taskById: {
        101: { id: 101, title: 'Task', status: 'open' },
        102: { id: 102, title: 'Empty task', status: 'open' },
      },
      refreshTaskMetadata: vi.fn(),
    }),
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessionById: Object.fromEntries(sessions.map((session) => [session.id, session])),
      sessionIdsByTask: { 101: sessions.map((session) => session.id), 102: [] },
      blocks: {},
      compactionCounts: {},
      loadedTaskIds: { 101: true, 102: true },
      loadingTaskIds: {},
      taskErrors: {},
      fetchSessions: vi.fn(),
      updateSessionFromApi: vi.fn(),
    }),
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: (selector: (state: unknown) => unknown) =>
    selector({ agents: [], fetchAgents: vi.fn() }),
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: unknown) => unknown) =>
    selector({
      computers: [
        { id: 11, name: 'A', reachability: 'online', deletedAt: null },
        { id: 12, name: 'B', reachability: 'online', deletedAt: null },
      ],
      fetchComputers: vi.fn(),
      refreshComputer: vi.fn(),
      healthByComputerId: mocks.healthByComputerId,
      refreshComputerHealth: mocks.refreshComputerHealth,
    }),
}))
vi.mock('@/services/session-status-store', () => ({
  useSessionStatusStore: (selector: (state: unknown) => unknown) =>
    selector({
      statusBySessionId: mocks.statusBySessionId,
      refreshSessionStatus: mocks.refreshSessionStatus,
    }),
}))

import { SessionDetail } from '@/pages/tasks/session-detail'

function Navigation() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/home/tasks/101/sessions/2')}>
      Session B
    </button>
  )
}

function Subject() {
  return (
    <MemoryRouter initialEntries={['/home/tasks/101/sessions/1']}>
      <Navigation />
      <Routes>
        <Route path="/home/tasks/:id/sessions/:sessionId" element={<SessionDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

function MissingSessionSubject() {
  return (
    <MemoryRouter initialEntries={['/home/tasks/102/sessions/999']}>
      <Routes>
        <Route path="/home/tasks/:id/sessions/:sessionId" element={<SessionDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('SessionDetail runtime facts', () => {
  beforeEach(() => vi.clearAllMocks())

  it('loads runtime facts on entry, refreshes only when opened, and retries only the routed Session', async () => {
    render(<Subject />)

    // 进入会话详情页即读取一次 Runtime 上下文（标题栏环形用量）
    await waitFor(() => {
      expect(mocks.runtimeInfo).toHaveBeenCalledWith({ sessionId: 1 })
    })
    expect(mocks.runtimeInfo).toHaveBeenCalledTimes(1)
    // 其余运行事实仍只在详情 Sheet 打开时读取
    expect(mocks.gitStatus).not.toHaveBeenCalled()
    expect(mocks.refreshSessionStatus).not.toHaveBeenCalled()
    expect(mocks.refreshComputerHealth).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('打开详情'))
    await waitFor(() => {
      expect(mocks.refreshSessionStatus).toHaveBeenCalledWith(1)
      expect(mocks.refreshComputerHealth).toHaveBeenCalledWith(11)
      expect(mocks.gitStatus).toHaveBeenCalledWith({ sessionId: 1, computerId: 11 })
    })
    expect(mocks.runtimeInfo).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('workdir-fact')).toHaveTextContent(
      JSON.stringify({ status: 'available', value: '/runtime/a ' }),
    )
    expect(screen.getByTestId('resource-fact')).toHaveTextContent(
      JSON.stringify({ status: 'available', currentBytes: 123, processCount: 4 }),
    )

    // 关闭 Sheet 不产生新请求
    fireEvent.click(screen.getByText('关闭详情'))
    expect(mocks.runtimeInfo).toHaveBeenCalledTimes(2)
    expect(mocks.gitStatus).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('打开详情'))
    await waitFor(() => {
      expect(mocks.runtimeInfo).toHaveBeenCalledTimes(3)
      expect(mocks.gitStatus).toHaveBeenCalledTimes(2)
    })

    fireEvent.click(screen.getByText('Session B'))
    expect(screen.getByTestId('sheet')).toHaveAttribute('data-open', 'true')
    await waitFor(() => {
      expect(mocks.refreshSessionStatus).toHaveBeenCalledWith(2)
      expect(mocks.refreshComputerHealth).toHaveBeenCalledWith(12)
      expect(mocks.runtimeInfo).toHaveBeenCalledWith({ sessionId: 2 })
      expect(mocks.gitStatus).toHaveBeenCalledWith({ sessionId: 2, computerId: 12 })
    })
    expect(screen.getByTestId('workdir-fact')).toHaveTextContent(
      JSON.stringify({ status: 'unavailable', reason: 'ended' }),
    )
    expect(screen.getByTestId('resource-fact')).toHaveTextContent(
      JSON.stringify({ status: 'empty' }),
    )

    mocks.refreshSessionStatus.mockClear()
    mocks.refreshComputerHealth.mockClear()
    fireEvent.click(screen.getByText('retry workdir'))
    fireEvent.click(screen.getByText('retry resource'))
    expect(mocks.refreshSessionStatus).toHaveBeenCalledWith(2)
    expect(mocks.refreshComputerHealth).toHaveBeenCalledWith(12)
  })

  it('shows not found after an empty Task Session list has loaded', () => {
    render(<MissingSessionSubject />)

    expect(screen.getByText('对话不存在')).toBeInTheDocument()
  })
})
