import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 1,
  name: 'Workstation',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

const session = {
  sessionId: 101,
  taskId: 201,
  agentId: 301,
  runtimeType: 'claude',
  taskTitle: 'Resource task',
  agentName: 'Agent',
  isolation: 'cgroup' as const,
  cpu: { cores: 1, quotaCores: 2, throttleRatio: 0.25 },
  memory: { currentBytes: 1024, peakBytes: 2048, maxBytes: 4096, oomKilled: true },
  io: { readBps: 100, writeBps: 200 },
  pids: { current: 3, max: 10 },
  breaker: { state: 'closed' as const, dimension: null, since: null },
  activity: {
    status: 'turn-running' as const,
    runtimeOutputAgeMs: 1200,
    turnAgeMs: 3400,
    idleDeadlineMs: null,
  },
}

const resource = {
  isolation: 'cgroup' as const,
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok' as const, io: 'ok' as const },
    limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
  },
  disk: {
    status: 'ok' as const,
    path: '/',
    totalBytes: 1000,
    availableBytes: 600,
    usedBytes: 400,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs' as const, path: '/' },
    subvolumes: {
      status: 'ok' as const,
      total: 0,
      task: 0,
      nested: 0,
      expiredClosed: 0,
    },
  },
  thermal: { sensors: [] },
  activeSessionCount: 1,
  sessions: [session],
  heavyWorkloads: [],
}

const api = {
  list: vi.fn(),
  get: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
  runtimeInfo: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}
const close = vi.fn()
const client = { computer: api, session: { close } }
let statusCallback: ((status: 'connected' | 'disconnected') => void) | null = null
vi.mock('@/services/agent-client', () => ({
  getClient: () => client,
  onStatus: (callback: typeof statusCallback) => {
    statusCallback = callback
    callback?.('connected')
    return () => {
      statusCallback = null
    }
  },
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { createInitialTaskConfig } from '@/services/task-state-machine'
import { useTaskStore } from '@/services/task-store'

function NavigateToSecondComputer() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/computers/2')}>
      Second computer
    </button>
  )
}

describe('Computer health pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    statusCallback = null
    useComputerStore.getState().reset()
    useRuntimeInfoStore.getState().reset()
    useAgentStore.setState({
      agents: [
        {
          id: 301,
          computerId: 1,
          name: 'Builder Agent',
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
    useRepoStore.setState({
      repos: [
        {
          id: 401,
          name: 'BeeCodeAI',
          repoType: 'git',
          computerId: null,
          gitUrl: null,
          branch: 'main',
          description: '',
          subdirectory: null,
          localPath: null,
          allowInitScript: false,
          initSh: null,
          workdirCacheJson: null,
          initSource: 'database',
          workdirCacheSource: 'database',
          credentialIds: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useTaskStore.setState({
      tasks: {
        201: {
          ...createInitialTaskConfig(),
          id: 201,
          repoId: 401,
          title: 'Resource task',
        },
      },
    })
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.resource.mockResolvedValue(resource)
    api.status.mockResolvedValue({
      ok: true,
      computerId: 1,
      buildId: '20260816051456-6a335a4155d9',
    })
    api.runtimeInfo.mockResolvedValue({
      items: [
        {
          type: 'claude',
          name: 'Claude',
          supportsBuiltinModels: true,
          included: true,
          execution: 'externalProduct',
          registered: true,
          availability: 'available',
          version: '1.2.3',
        },
      ],
    })
    close.mockResolvedValue({ closed: true })
  })

  it('lists reachability, resource health, and the last update from the global store', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )

    expect(await screen.findByText('在线')).toBeInTheDocument()
    expect(screen.getByText('系统运行正常')).toBeInTheDocument()
    expect(screen.getByText(/更新于/)).toBeInTheDocument()
    expect(api.resource).toHaveBeenCalledWith({ computerId: 1 })
    expect(api.status).not.toHaveBeenCalled()
  })

  it('marks the resource snapshot as last-known when the Server connection drops', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )
    await screen.findByText('系统运行正常')

    act(() => statusCallback?.('disconnected'))

    expect(screen.getByText(/上次状态：系统运行正常/)).toBeInTheDocument()
  })

  it('renders the complete Session resource row and navigates to the Session', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
          <Route
            path="/home/tasks/:taskId/sessions/:sessionId"
            element={<div>Session destination</div>}
          />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.getByText('BeeCodeAI#201')).toBeInTheDocument()
    expect(screen.getByText('Builder Agent')).toBeInTheDocument()
    expect(screen.getByText('1.0/2.0 核')).toBeInTheDocument()
    expect(screen.getByText(/IO 读 100 B\/s/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开会话 Resource task' }))
    expect(await screen.findByText('Session destination')).toBeInTheDocument()
  })

  it('shows the target Daemon buildId from computer/status', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Daemon 构建')).toBeInTheDocument()
    expect(screen.getByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledWith({ computerId: 1 })
  })

  it('does not keep showing a stale Daemon build after the Server disconnects', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    act(() => statusCallback?.('disconnected'))
    expect(screen.getByText('不可获取')).toBeInTheDocument()
    expect(screen.queryByText('20260816051456-6a335a4155d9')).not.toBeInTheDocument()
  })

  it('immediately hides the previous Daemon build when navigating to a Computer whose center lookup fails', async () => {
    api.get.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 2) throw new Error('center unavailable')
      return computer
    })

    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <NavigateToSecondComputer />
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Second computer'))
    expect(screen.queryByText('20260816051456-6a335a4155d9')).not.toBeInTheDocument()
    expect(await screen.findByText('不可获取')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledTimes(1)
  })

  it('ignores a stale Daemon build response after navigating to another Computer', async () => {
    const resolvers = new Map<
      number,
      (value: { ok: true; computerId: number; buildId: string }) => void
    >()
    api.get.mockImplementation(async ({ id }: { id: number }) => ({
      ...computer,
      id,
      name: id === 1 ? 'Workstation' : 'Second workstation',
    }))
    api.status.mockImplementation(
      ({ computerId }: { computerId: number }) =>
        new Promise((resolve) => {
          resolvers.set(computerId, resolve)
        }),
    )

    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <NavigateToSecondComputer />
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(resolvers.has(1)).toBe(true))
    fireEvent.click(screen.getByText('Second computer'))
    await waitFor(() => expect(resolvers.has(2)).toBe(true))

    await act(async () => {
      resolvers.get(2)?.({
        ok: true,
        computerId: 2,
        buildId: '20260816051457-bbbbbbbbbbbb',
      })
    })
    expect(await screen.findByText('20260816051457-bbbbbbbbbbbb')).toBeInTheDocument()

    await act(async () => {
      resolvers.get(1)?.({
        ok: true,
        computerId: 1,
        buildId: '20260816051456-aaaaaaaaaaaa',
      })
    })
    expect(screen.getByText('20260816051457-bbbbbbbbbbbb')).toBeInTheDocument()
    expect(screen.queryByText('20260816051456-aaaaaaaaaaaa')).not.toBeInTheDocument()
  })

  it('marks the Daemon build unavailable instead of borrowing another module identity', async () => {
    api.status.mockRejectedValueOnce(new Error('offline'))
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Daemon 构建')).toBeInTheDocument()
    expect(await screen.findByText('不可获取')).toBeInTheDocument()
  })

  it('closes a Session by sessionId and refreshes the current Computer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('运行中 · 3 秒')
    fireEvent.click(screen.getByTitle('关闭会话并释放资源'))
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 101 }))
    await waitFor(() => expect(api.resource).toHaveBeenCalledTimes(2))
  })

  it('keeps the last resource snapshot visible when manual refresh fails', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('运行中 · 3 秒')
    api.resource.mockRejectedValueOnce(new Error('资源不可用'))
    fireEvent.click(screen.getByRole('button', { name: '刷新实时资源' }))

    expect(await screen.findByText('资源不可用')).toBeInTheDocument()
    expect(screen.getByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.getByText(/上次更新于/)).toBeInTheDocument()
  })
})
