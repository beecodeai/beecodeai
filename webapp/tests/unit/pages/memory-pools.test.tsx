import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryPoolCreate } from '@/pages/memory-pools/create'
import { MemoryPoolDetail } from '@/pages/memory-pools/detail'
import { MemoryPoolsList } from '@/pages/memory-pools/list'
import { useAgentStore } from '@/services/agent-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'

const { memoryList, toastSuccess, toastError } = vi.hoisted(() => ({
  memoryList: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list: memoryList } }),
}))
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }))

const source = {
  id: 1,
  name: 'Frontend experience',
  mergedIntoPoolId: null,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 1,
  memoryCount: 65,
}
const target = { ...source, id: 2, name: 'Shared experience' }

beforeEach(() => {
  memoryList.mockResolvedValue({
    effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 0 } },
    items: [],
  })
  useAgentStore.setState({
    agents: [
      {
        id: 7,
        computerId: 1,
        memoryPoolId: 1,
        name: 'Frontend Agent',
        description: '',
        providerId: null,
        runtimeType: 'claude',
        builtinModel: '',
        order: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    fetchAgents: vi.fn().mockResolvedValue(undefined),
  })
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('Memory Pool pages', () => {
  it('lists pools with their members and creates a new pool', async () => {
    const createPool = vi.fn().mockResolvedValue({ ...source, id: 3, name: 'New pool' })
    useMemoryPoolStore.setState({
      pools: [source],
      loading: false,
      fetchPools: vi.fn().mockResolvedValue(undefined),
      createPool,
    })
    render(
      <MemoryRouter initialEntries={['/memory-pools']}>
        <Routes>
          <Route path="/memory-pools" element={<MemoryPoolsList />} />
          <Route path="/memory-pools/create" element={<MemoryPoolCreate />} />
          <Route path="/memory-pools/:id" element={<div>Created pool reached</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Frontend experience')).toBeInTheDocument()
    expect(screen.getByText(/1 个 Agent 共用 · 65 条记忆/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '创建记忆池' }))
    fireEvent.change(screen.getByPlaceholderText('例如：前端经验'), {
      target: { value: 'New pool' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createPool).toHaveBeenCalledWith('New pool'))
    expect(await screen.findByText('Created pool reached')).toBeInTheDocument()
  })

  it('shows members and Memory, then renames and merges the source pool', async () => {
    const renamePool = vi.fn().mockResolvedValue({ ...source, name: 'Frontend lessons' })
    const mergePools = vi.fn().mockResolvedValue(target)
    useMemoryPoolStore.setState({
      pools: [source, target],
      loading: false,
      fetchPools: vi.fn().mockResolvedValue(undefined),
      renamePool,
      mergePools,
    })
    render(
      <MemoryRouter initialEntries={['/memory-pools/1']}>
        <Routes>
          <Route path="/memory-pools/:id" element={<MemoryPoolDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Frontend Agent')).toBeInTheDocument()
    expect(memoryList).toHaveBeenCalledWith({ scope: 'agent', memoryPoolId: 1 })
    const input = screen.getByDisplayValue('Frontend experience')
    fireEvent.change(input, { target: { value: 'Frontend lessons' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(renamePool).toHaveBeenCalledWith(1, 'Frontend lessons'))

    fireEvent.click(screen.getByRole('button', { name: /合并/ }))
    expect(screen.getByText(/来源池随后删除/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /Shared experience/ }))
    fireEvent.click(screen.getByRole('button', { name: '合并 1 个记忆池' }))
    await waitFor(() => expect(mergePools).toHaveBeenCalledWith(1, [2]))
  })
})
