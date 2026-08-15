import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  refreshSessionStatus: vi.fn().mockResolvedValue(undefined),
  refreshComputerHealth: vi.fn().mockResolvedValue(undefined),
  statusBySessionId: {
    'session-a': {
      loading: false,
      value: {
        sessionId: 'session-a',
        runtimePresent: true,
        lastStatus: 'idle',
        workdir: '/runtime/a ',
      },
      errorCode: null,
      error: null,
    },
    'session-b': {
      loading: false,
      value: { sessionId: 'session-b', runtimePresent: false, lastStatus: 'ended' },
      errorCode: null,
      error: null,
    },
  },
  healthByComputerId: {
    'computer-a': {
      reachability: 'online',
      resource: {
        sessions: [
          { sessionId: 'other', memory: { currentBytes: 999 }, pids: { current: 9 } },
          { sessionId: 'session-a', memory: { currentBytes: 123 }, pids: { current: 4 } },
        ],
      },
      health: null,
      errorCode: null,
      error: null,
      fetchedAt: 100,
      loading: false,
    },
    'computer-b': {
      reachability: 'online',
      resource: {
        sessions: [{ sessionId: 'session-a', memory: { currentBytes: 777 }, pids: { current: 7 } }],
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
    id: 'session-a',
    taskId: 'task-1',
    computerId: 'computer-a',
    agentId: 'agent-a',
    desiredState: 'active',
    desiredReason: null,
    lastStatus: 'idle',
    lastStatusAt: 1,
  },
  {
    id: 'session-b',
    taskId: 'task-1',
    computerId: 'computer-b',
    agentId: 'agent-b',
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
    workdirFact?: { status: string; value?: string }
    resourceFact?: { status: string; currentBytes?: number; processCount?: number }
    onRetryWorkdir?: () => void
    onRetryResource?: () => void
  }) => (
    <div>
      <span data-testid="workdir-fact">{JSON.stringify(props.workdirFact)}</span>
      <span data-testid="resource-fact">{JSON.stringify(props.resourceFact)}</span>
      <button type="button" onClick={props.onRetryWorkdir}>
        retry workdir
      </button>
      <button type="button" onClick={props.onRetryResource}>
        retry resource
      </button>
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
vi.mock('@/services/agent-client', () => ({ getClient: () => null }))
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (state: unknown) => unknown) =>
    selector({
      tasks: { 'task-1': { id: 'task-1', title: 'Task', status: 'open' } },
      fetchTasks: vi.fn(),
    }),
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessions: { 'task-1': sessions },
      blocks: {},
      loading: false,
      fetchSessions: vi.fn(),
      updateSessionFromApi: vi.fn(),
    }),
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: (selector: (state: unknown) => unknown) =>
    selector({ agents: [], fetchAgents: vi.fn() }),
}))
vi.mock('@/services/provider-store', () => ({
  useProviderStore: (selector: (state: unknown) => unknown) =>
    selector({ providers: [], fetchProviders: vi.fn() }),
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: unknown) => unknown) =>
    selector({
      computers: [
        { id: 'computer-a', displayName: 'A' },
        { id: 'computer-b', displayName: 'B' },
      ],
      fetchComputers: vi.fn(),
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
vi.mock('@/services/provider-manager', () => ({ getProviderModel: vi.fn() }))

import { SessionDetail } from '@/pages/tasks/session-detail'

function Navigation() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/home/tasks/task-1/sessions/session-b')}>
      Session B
    </button>
  )
}

function Subject() {
  return (
    <MemoryRouter initialEntries={['/home/tasks/task-1/sessions/session-a']}>
      <Navigation />
      <Routes>
        <Route path="/home/tasks/:id/sessions/:sessionId" element={<SessionDetail />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('SessionDetail runtime facts', () => {
  beforeEach(() => vi.clearAllMocks())

  it('loads by central IDs, projects exact entries, and retries only the routed Session', async () => {
    render(<Subject />)

    await waitFor(() => {
      expect(mocks.refreshSessionStatus).toHaveBeenCalledWith('session-a')
      expect(mocks.refreshComputerHealth).toHaveBeenCalledWith('computer-a')
    })
    expect(screen.getByTestId('workdir-fact')).toHaveTextContent(
      JSON.stringify({ status: 'available', value: '/runtime/a ' }),
    )
    expect(screen.getByTestId('resource-fact')).toHaveTextContent(
      JSON.stringify({ status: 'available', currentBytes: 123, processCount: 4 }),
    )

    fireEvent.click(screen.getByText('Session B'))
    await waitFor(() => {
      expect(mocks.refreshSessionStatus).toHaveBeenCalledWith('session-b')
      expect(mocks.refreshComputerHealth).toHaveBeenCalledWith('computer-b')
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
    expect(mocks.refreshSessionStatus).toHaveBeenCalledWith('session-b')
    expect(mocks.refreshComputerHealth).toHaveBeenCalledWith('computer-b')
  })
})
