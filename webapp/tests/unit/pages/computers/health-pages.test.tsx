import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 'computer-1',
  displayName: 'Workstation',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

const session = {
  sessionId: 'session-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  runtimeType: 'claude',
  taskTitle: 'Resource task',
  agentDisplayName: 'Agent',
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
import { useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

describe('Computer health pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    statusCallback = null
    useComputerStore.getState().reset()
    useRuntimeInfoStore.getState().reset()
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.resource.mockResolvedValue(resource)
    api.status.mockResolvedValue({ ok: true, computerId: 'computer-1' })
    api.runtimeInfo.mockResolvedValue({
      items: [
        {
          type: 'claude',
          name: 'Claude',
          supportsBuiltinModels: true,
          registered: true,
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
    expect(api.resource).toHaveBeenCalledWith({ computerId: 'computer-1' })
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
      <MemoryRouter initialEntries={['/computers/computer-1']}>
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
    expect(screen.getByText('1.0/2.0 核')).toBeInTheDocument()
    expect(screen.getByText(/IO 读 100 B\/s/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开会话 Resource task' }))
    expect(await screen.findByText('Session destination')).toBeInTheDocument()
  })

  it('closes a Session by sessionId and refreshes the current Computer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('运行中 · 3 秒')
    fireEvent.click(screen.getByTitle('关闭会话并释放资源'))
    await waitFor(() => expect(close).toHaveBeenCalledWith({ sessionId: 'session-1' }))
    await waitFor(() => expect(api.resource).toHaveBeenCalledTimes(2))
  })

  it('keeps the last resource snapshot visible when manual refresh fails', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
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
