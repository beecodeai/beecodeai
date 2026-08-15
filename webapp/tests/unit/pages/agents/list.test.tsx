import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentsList } from '@/pages/agents/list'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

vi.mock('@/services/agent-client', () => ({ getClient: () => null }))

describe('AgentsList', () => {
  beforeEach(() => {
    useRuntimeInfoStore.getState().reset()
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
          displayName: 'BPR 5 验收电脑',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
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

  it('shows Runtime metadata from the Agent Computer', () => {
    useRuntimeInfoStore.setState({
      itemsByComputerId: {
        'computer-qa': [
          {
            type: 'claude',
            name: 'Claude Runtime',
            registered: true,
            supportsBuiltinModels: true,
          },
        ],
      },
      loadingByComputerId: {},
      errorByComputerId: {},
    })

    render(
      <MemoryRouter initialEntries={['/agents']}>
        <Routes>
          <Route path="/agents" element={<AgentsList />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText(/Claude Runtime · 内置模型 · 默认/)).toBeInTheDocument()
  })

  it('shows a retryable Runtime error without hiding the raw runtime type', () => {
    useRuntimeInfoStore.setState({
      itemsByComputerId: {},
      loadingByComputerId: {},
      errorByComputerId: { 'computer-qa': 'Computer offline' },
    })

    render(
      <MemoryRouter initialEntries={['/agents']}>
        <Routes>
          <Route path="/agents" element={<AgentsList />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByText(/claude · 模型未配置/)).toBeInTheDocument()
    expect(screen.getByText('Computer offline')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试 BPR 5 验收电脑 Runtime' })).toBeEnabled()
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
