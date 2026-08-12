import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '@/pages/agents/detail'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'

const agent = {
  id: 'agent-qa',
  computerId: 'computer-qa',
  displayName: 'agent-qa',
  providerId: '',
  builtinModel: '',
  description: 'QA Agent',
  runtimeType: 'external',
  messageDeliveryScript: 'send-message',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AgentDetail Memory entry', () => {
  it('exposes one enabled Memory region action and navigates to the Agent memories route', () => {
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 'computer-qa', display_name: 'QA Computer' }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/agent-qa']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/:id/memories" element={<div>Memory route reached</div>} />
        </Routes>
      </MemoryRouter>,
    )

    const memoryRegion = screen.getByRole('region', { name: 'Memory' })
    const actions = within(memoryRegion).getAllByRole('button', { name: '管理' })
    expect(actions).toHaveLength(1)
    expect(actions[0]).toBeEnabled()

    fireEvent.click(actions[0])
    expect(screen.getByText('Memory route reached')).toBeInTheDocument()
  })
  it('waits for an asynchronously fetched Agent before exposing the Memory action', async () => {
    useAgentStore.setState({
      agents: [],
      fetchAgents: vi.fn().mockImplementation(async () => {
        await Promise.resolve()
        useAgentStore.setState({ agents: [agent] })
      }),
    })
    useComputerStore.setState({
      computers: [{ id: 'computer-qa', display_name: 'QA Computer' }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/agent-qa']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/:id/memories" element={<div>Memory route reached</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText('Agent 不存在')).toBeInTheDocument()
    const memoryRegion = await screen.findByRole('region', { name: 'Memory' })
    const actions = within(memoryRegion).getAllByRole('button', { name: '管理' })
    expect(actions).toHaveLength(1)
    expect(actions[0]).toBeEnabled()

    fireEvent.click(actions[0])
    expect(screen.getByText('Memory route reached')).toBeInTheDocument()
  })
})
