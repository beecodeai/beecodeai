import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '@/pages/agents/detail'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

const agent = {
  id: 1,
  computerId: 11,
  memoryPoolId: 21,
  name: 'QA Agent',
  providerId: '',
  builtinModel: '',
  description: 'QA Agent',
  runtimeType: 'claude',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

afterEach(() => {
  useRuntimeInfoStore.getState().reset()
  useMemoryPoolStore.setState({ pools: [], loading: false })
  vi.restoreAllMocks()
})

function setMemoryPool() {
  useMemoryPoolStore.setState({
    pools: [
      {
        id: 21,
        name: 'QA 经验',
        mergedIntoPoolId: null,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    fetchPools: vi.fn().mockResolvedValue(undefined),
    bindAgent: vi.fn().mockResolvedValue(undefined),
  })
}

describe('AgentDetail Memory entry', () => {
  it('uses the Agent Computer Runtime metadata for friendly name and builtin self-test', () => {
    setMemoryPool()
    useAgentStore.setState({ agents: [agent], fetchAgents: vi.fn().mockResolvedValue(undefined) })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: {
        11: [
          {
            type: 'claude',
            name: 'Claude Runtime',
            registered: true,
            included: true,
            execution: 'externalProduct',
            availability: 'available',
            installable: true,
            installing: false,
            supportsBuiltinModels: true,
          },
        ],
      },
      loadingByComputerId: {},
      errorByComputerId: {},
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByDisplayValue('Claude Runtime')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '自检' })).toBeEnabled()
  })

  it('keeps self-test disabled while Runtime metadata is loading', () => {
    setMemoryPool()
    useAgentStore.setState({ agents: [agent], fetchAgents: vi.fn().mockResolvedValue(undefined) })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: {
        11: [
          {
            type: 'claude',
            name: 'Claude Runtime',
            registered: true,
            included: true,
            execution: 'externalProduct',
            availability: 'available',
            installable: true,
            installing: false,
            supportsBuiltinModels: true,
          },
        ],
      },
      loadingByComputerId: { 11: true },
      errorByComputerId: { 11: null },
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Runtime 信息加载中')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '自检' })).toBeDisabled()
  })

  it('returns to the Agent list instead of re-entering memories history', async () => {
    setMemoryPool()
    useAgentStore.setState({ agents: [agent], fetchAgents: vi.fn().mockResolvedValue(undefined) })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer' }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1/memories', '/agents/1']} initialIndex={1}>
        <Routes>
          <Route path="/agents" element={<div>Agent list reached</div>} />
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/:id/memories" element={<div>Memory history entry</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(await screen.findByText('Agent list reached')).toBeInTheDocument()
  })

  it('exposes the current pool and navigates to the Memory Pool route', () => {
    setMemoryPool()
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer' }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/memory-pools/:id" element={<div>Memory Pool route reached</div>} />
        </Routes>
      </MemoryRouter>,
    )

    const memoryRegion = screen.getByRole('region', { name: '记忆池' })
    expect(within(memoryRegion).getByText('QA 经验')).toBeInTheDocument()
    const actions = within(memoryRegion).getAllByRole('button', { name: '管理' })
    expect(actions).toHaveLength(1)
    expect(actions[0]).toBeEnabled()

    fireEvent.click(actions[0])
    expect(screen.getByText('Memory Pool route reached')).toBeInTheDocument()
  })
  it('waits for an asynchronously fetched Agent before exposing the Memory action', async () => {
    setMemoryPool()
    useAgentStore.setState({
      agents: [],
      fetchAgents: vi.fn().mockImplementation(async () => {
        await Promise.resolve()
        useAgentStore.setState({ agents: [agent] })
      }),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer' }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/memory-pools/:id" element={<div>Memory Pool route reached</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Agent 不存在')).toBeInTheDocument()
    const memoryRegion = await screen.findByRole('region', { name: '记忆池' })
    const actions = within(memoryRegion).getAllByRole('button', { name: '管理' })
    expect(actions).toHaveLength(1)
    expect(actions[0]).toBeEnabled()

    fireEvent.click(actions[0])
    expect(screen.getByText('Memory Pool route reached')).toBeInTheDocument()
  })
})
