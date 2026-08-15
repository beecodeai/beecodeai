import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 'computer-1',
  displayName: 'Workstation',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}
const resource = {
  isolation: 'cgroup',
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
  },
  disk: {
    status: 'ok',
    path: '/',
    totalBytes: 1000,
    availableBytes: 600,
    usedBytes: 400,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs', path: '/' },
    subvolumes: { status: 'ok', total: 0, task: 0, nested: 0, expiredClosed: 0 },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}
const api = {
  get: vi.fn(),
  status: vi.fn(),
  resource: vi.fn(),
  runtimeInfo: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}
let useComputerStoreState = { computers: [computer], loading: false, error: null }
const client = { computer: api }
vi.mock('@/services/agent-client', () => ({ getClient: () => client }))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector(useComputerStoreState),
    {
      getState: () => ({
        fetchComputers: vi.fn(),
        createComputer: vi.fn(),
        renameComputer: api.rename,
        deleteComputer: api.delete,
      }),
    },
  ),
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'

describe('Computer pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useComputerStoreState = { computers: [computer], loading: false, error: null }
    api.get.mockResolvedValue(computer)
    api.status.mockResolvedValue({ ok: true, computerId: 'computer-1' })
    api.resource.mockResolvedValue(resource)
    api.runtimeInfo.mockResolvedValue({ items: [] })
  })

  it('lists central Computers with realtime online status', async () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )
    expect(screen.getByText('Workstation')).toBeInTheDocument()
    expect(screen.getByText('computer-1')).toBeInTheDocument()
    expect(await screen.findByText('在线')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledWith({ computerId: 'computer-1' })
  })

  it('does not mislabel an unknown list status failure as offline', async () => {
    api.status.mockRejectedValue(new Error('transport failed'))
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )
    expect(await screen.findByText('状态异常')).toBeInTheDocument()
    expect(screen.queryByText('离线')).not.toBeInTheDocument()
  })

  it('loads independent realtime capability sections by computerId', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('在线')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledWith({ computerId: 'computer-1' })
    expect(api.resource).toHaveBeenCalledWith({ computerId: 'computer-1' })
    expect(api.runtimeInfo).toHaveBeenCalledWith({ computerId: 'computer-1' })
  })

  it('renders the complete resource snapshot and independent update timestamps', async () => {
    api.resource.mockResolvedValue(resource)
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
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText(/运行正常/)).toBeInTheDocument()
    expect(screen.getByText('CPU 4.0 核 · 内存 1 KB/2 KB')).toBeInTheDocument()
    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('v1.2.3')).toBeInTheDocument()
    expect(screen.getAllByText(/更新于/)).toHaveLength(3)
  })

  it('does not request realtime capabilities for a deleted Computer', async () => {
    api.get.mockResolvedValue({ ...computer, deletedAt: 100 })
    const state = { computers: [] as (typeof computer)[], loading: false, error: null }
    useComputerStoreState = state
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('已删除')).toBeInTheDocument()
    expect(api.status).not.toHaveBeenCalled()
    expect(api.resource).not.toHaveBeenCalled()
    expect(api.runtimeInfo).not.toHaveBeenCalled()
  })

  it('clears a stale realtime value and retries only the failed section', async () => {
    api.resource
      .mockResolvedValueOnce({ ...resource, activeSessionCount: 3 })
      .mockRejectedValueOnce(new Error('资源不可用'))
      .mockResolvedValueOnce({ ...resource, activeSessionCount: 1 })
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('活跃会话 3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '刷新实时状态' }))
    expect(await screen.findByText('资源不可用')).toBeInTheDocument()
    expect(screen.queryByText('活跃会话 3')).not.toBeInTheDocument()
    const statusCalls = api.status.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '重试实时资源' }))
    expect(await screen.findByText('活跃会话 1')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledTimes(statusCalls)
  })

  it('shows ComputerOffline only as realtime reachability', async () => {
    api.status.mockRejectedValue(Object.assign(new Error('offline'), { code: 'ComputerOffline' }))
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('电脑离线')).toBeInTheDocument()
    expect(screen.getByText('Workstation')).toBeInTheDocument()
    expect(screen.queryByText('已删除')).not.toBeInTheDocument()
  })

  it('reports deletion as committed only after success', async () => {
    api.delete.mockResolvedValue({ deleted: true })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '删除电脑' }))
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('computer-1'))
    expect(await screen.findByText('删除已提交')).toBeInTheDocument()
    confirm.mockRestore()
  })
})

it('provides a visible product entry from the post-connection Computer page', async () => {
  render(
    <MemoryRouter initialEntries={['/computers']}>
      <Routes>
        <Route path="/computers" element={<ComputersList />} />
        <Route path="/home" element={<div>产品首页</div>} />
      </Routes>
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '进入首页' }))
  expect(await screen.findByText('产品首页')).toBeInTheDocument()
})
