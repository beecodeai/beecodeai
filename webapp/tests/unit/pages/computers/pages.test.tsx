import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 'computer-1',
  display_name: 'Workstation',
  deleted_at: null,
  created_at: 1,
  updated_at: 2,
}
const resource = {
  isolation: 'cgroup',
  fallback_reason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpu_cores: 4, memory_high_bytes: 1024, memory_max_bytes: 2048 },
  },
  disk: {
    status: 'ok',
    path: '/',
    total_bytes: 1000,
    available_bytes: 600,
    used_bytes: 400,
    warning_percent: 80,
    block_percent: 95,
    used_percent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs', path: '/' },
    subvolumes: { status: 'ok', total: 0, task: 0, nested: 0, expired_closed: 0 },
  },
  thermal: { sensors: [] },
  active_session_count: 0,
  sessions: [],
  heavy_workloads: [],
}
const api = {
  get: vi.fn(),
  status: vi.fn(),
  resource: vi.fn(),
  runtime_info: vi.fn(),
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
    api.status.mockResolvedValue({ online: true })
    api.resource.mockResolvedValue(resource)
    api.runtime_info.mockResolvedValue({ runtime_infos: [] })
  })

  it('lists central Computers without endpoint or fake reachability', () => {
    render(
      <MemoryRouter>
        <ComputersList />
      </MemoryRouter>,
    )
    expect(screen.getByText('Workstation')).toBeInTheDocument()
    expect(screen.getByText('computer-1')).toBeInTheDocument()
    expect(screen.queryByText(/online|offline|endpoint/i)).not.toBeInTheDocument()
  })

  it('loads independent realtime capability sections by computer_id', async () => {
    render(
      <MemoryRouter initialEntries={['/computers/computer-1']}>
        <Routes>
          <Route path="/computers/:computerId" element={<ComputerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('在线')).toBeInTheDocument()
    expect(api.status).toHaveBeenCalledWith({ computer_id: 'computer-1' })
    expect(api.resource).toHaveBeenCalledWith({ computer_id: 'computer-1', include_btrfs: true })
    expect(api.runtime_info).toHaveBeenCalledWith({ computer_id: 'computer-1' })
  })

  it('renders the complete resource snapshot and independent update timestamps', async () => {
    api.resource.mockResolvedValue(resource)
    api.runtime_info.mockResolvedValue({
      runtime_infos: [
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
    api.get.mockResolvedValue({ ...computer, deleted_at: 100 })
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
    expect(api.runtime_info).not.toHaveBeenCalled()
  })

  it('clears a stale realtime value and retries only the failed section', async () => {
    api.resource
      .mockResolvedValueOnce({ ...resource, active_session_count: 3 })
      .mockRejectedValueOnce(new Error('资源不可用'))
      .mockResolvedValueOnce({ ...resource, active_session_count: 1 })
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
