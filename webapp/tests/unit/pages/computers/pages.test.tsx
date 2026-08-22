import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 1,
  name: 'Workstation',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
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
    subvolumes: { status: 'ok' as const, total: 0, task: 0, nested: 0, expiredClosed: 0 },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}
const api = {
  get: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
  runtimeInfo: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}
const client = { computer: api, session: { close: vi.fn() } }
vi.mock('@/services/agent-client', () => ({
  getClient: () => client,
  onStatus: (callback: (status: 'connected') => void) => {
    callback('connected')
    return () => undefined
  },
}))

import { ComputerDetail } from '@/pages/computers/detail'
import { ComputersList } from '@/pages/computers/list'
import { ComputerResourcesPage } from '@/pages/computers/resources'
import { ResourcesHome } from '@/pages/computers/resources-home'
import { useComputerStore } from '@/services/computer-store'

function renderAt(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/computers/:computerId" element={<ComputerDetail />} />
        <Route path="/resources" element={<ResourcesHome />} />
        <Route path="/resources/:computerId" element={<ComputerResourcesPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Computer pages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useComputerStore.getState().reset()
    useComputerStore.setState({ computers: [computer] })
    api.get.mockResolvedValue(computer)
    api.resource.mockResolvedValue(resource)
    api.status.mockResolvedValue({ ok: true, computerId: computer.id })
    api.runtimeInfo.mockResolvedValue({ items: [] })
    api.delete.mockResolvedValue({ deleted: true })
  })

  it('opens the create page from the round plus action', async () => {
    render(
      <MemoryRouter initialEntries={['/computers']}>
        <Routes>
          <Route path="/computers" element={<ComputersList />} />
          <Route path="/computers/create" element={<div>Create destination</div>} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: '添加电脑' }))
    expect(await screen.findByText('Create destination')).toBeInTheDocument()
  })

  it('does not request Computer capabilities for a deleted Computer', async () => {
    api.get.mockResolvedValue({ ...computer, deletedAt: 100 })
    useComputerStore.setState({ computers: [] })
    renderAt('/computers/1')
    expect(await screen.findByText('已删除')).toBeInTheDocument()
    expect(api.resource).not.toHaveBeenCalled()
    expect(api.runtimeInfo).not.toHaveBeenCalled()
  })

  it('shows management sections on the detail page and monitoring on the resources page', async () => {
    renderAt('/computers/1')
    expect(await screen.findByText('设置')).toBeInTheDocument()

    renderAt('/resources/1')
    expect(await screen.findByText('资源状态')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新实时资源' })).toBeInTheDocument()
  })

  it('lists computers on the resources home and opens one monitor page', async () => {
    renderAt('/resources')
    const row = await screen.findByRole('button', { name: '查看资源监控 Workstation' })
    fireEvent.click(row)
    expect(await screen.findByText('资源状态')).toBeInTheDocument()
  })

  it('reports deletion as committed only after the Server confirms it', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.delete.mockRejectedValueOnce(new Error('delete failed'))
    renderAt('/computers/1')
    await screen.findByText('运行正常')
    fireEvent.click(screen.getByRole('button', { name: '删除电脑' }))
    expect(await screen.findByText('delete failed')).toBeInTheDocument()
    expect(screen.queryByText('删除已提交')).not.toBeInTheDocument()

    api.delete.mockResolvedValueOnce({ deleted: true })
    fireEvent.click(screen.getByRole('button', { name: '删除电脑' }))
    await waitFor(() => expect(screen.getByText('删除已提交')).toBeInTheDocument())
  })
})
