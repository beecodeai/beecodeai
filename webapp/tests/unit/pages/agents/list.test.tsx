import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentsList } from '@/pages/agents/list'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'

vi.mock('@/services/agent-client', () => ({ getClient: () => null }))

describe('AgentsList', () => {
  beforeEach(() => {
    useAgentStore.setState({
      agents: [
        {
          id: 'agent-qa',
          computerId: 'computer-qa',
          displayName: 'QA Agent',
          providerId: '',
          builtinModel: '',
          description: '',
          runtimeType: 'claude',
          messageDeliveryScript: null,
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loading: false,
      error: null,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 'computer-qa',
          display_name: 'BPR 5 验收电脑',
          deleted_at: null,
          created_at: 1,
          updated_at: 1,
        },
      ],
      loading: false,
      error: null,
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      loading: false,
      error: null,
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
  })

  it('returns to Profile instead of re-entering Agent detail history', async () => {
    render(
      <MemoryRouter
        initialEntries={['/home?tab=profile', '/agents/agent-qa', '/agents']}
        initialIndex={2}
      >
        <Routes>
          <Route path="/home" element={<div>Profile reached</div>} />
          <Route path="/agents" element={<AgentsList />} />
          <Route path="/agents/:id" element={<div>Agent detail history</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(await screen.findByText('Profile reached')).toBeInTheDocument()
  })

  it('exposes a stable named entry and navigates to Agent detail', async () => {
    render(
      <MemoryRouter initialEntries={['/agents']}>
        <Routes>
          <Route path="/agents" element={<AgentsList />} />
          <Route path="/agents/:id" element={<div>Agent 详情</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '打开 Agent agent-qa' }))
    expect(await screen.findByText('Agent 详情')).toBeInTheDocument()
  })
})
