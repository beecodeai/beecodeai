import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentCreate } from '@/pages/agents/create'
import { AgentDetail } from '@/pages/agents/detail'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const source = {
  id: 1,
  computerId: 11,
  memoryPoolId: 21,
  name: 'Source Agent',
  providerId: 31,
  builtinModel: '',
  modelId: 'provider-model',
  modelApi: 'openai.chat' as const,
  reasoningEffort: 'high',
  description: 'Copied description',
  runtimeType: 'codebuddy',
  order: 4,
  createdAt: 1,
  updatedAt: 1,
}

afterEach(() => {
  useRuntimeInfoStore.getState().reset()
  vi.restoreAllMocks()
})

describe('Agent copy through create page', () => {
  it('opens a prefilled create form with an empty focused name and creates from the edited draft', async () => {
    const addAgent = vi.fn().mockResolvedValue({ ...source, id: 2, name: 'New Agent' })
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null, 'high'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    })
    vi.mocked(getClient).mockReturnValue({
      computer: {
        runtimeInfo: vi.fn().mockResolvedValue({
          items: [
            {
              type: 'codebuddy',
              name: 'CodeBuddy',
              registered: true,
              included: true,
              execution: 'externalProduct',
              deliveryLevel: 'required',
              availability: 'available',
              installable: true,
              installing: false,
              supportsBuiltinModels: false,
            },
          ],
        }),
      },
      agent: { modelOptions },
    } as never)
    useAgentStore.setState({
      agents: [source],
      addAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useMemoryPoolStore.setState({
      pools: [
        {
          id: 21,
          name: 'Shared Memory',
          mergedIntoPoolId: null,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      fetchPools: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [
        {
          id: 31,
          name: 'Provider QA',
          modelApis: ['openai.chat'],
          models: [{ id: 'provider-model' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: {
        11: [
          {
            type: 'codebuddy',
            name: 'CodeBuddy',
            registered: true,
            included: true,
            execution: 'externalProduct',
            deliveryLevel: 'required',
            availability: 'available',
            installable: true,
            installing: false,
            supportsBuiltinModels: false,
          },
        ],
      },
      loadingByComputerId: {},
      errorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制 Agent' }))

    const nameInput = await screen.findByPlaceholderText('例如：代码助手')
    expect(nameInput).toHaveValue('')
    expect(nameInput).toHaveFocus()
    expect(screen.getByRole('spinbutton', { name: '排序' })).toHaveValue(4)
    expect(screen.getAllByRole('button', { name: /QA Computer/ }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: /codebuddy/i }).length).toBeGreaterThan(0)
    expect(screen.getByPlaceholderText('可选，Agent 的描述信息')).toHaveValue('Copied description')
    expect(screen.getAllByRole('button', { name: /Shared Memory/ }).length).toBeGreaterThan(0)
    expect(await screen.findByText('Provider QA · provider-model')).toBeInTheDocument()

    fireEvent.change(nameInput, { target: { value: 'New Agent' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '创建' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith({
        name: 'New Agent',
        computerId: 11,
        memoryPoolId: 21,
        description: 'Copied description',
        providerId: 31,
        builtinModel: '',
        modelId: 'provider-model',
        modelApi: 'openai.chat',
        reasoningEffort: 'high',
        runtimeType: 'codebuddy',
        order: 4,
      }),
    )
  })

  it('shows every Runtime for the selected Computer but only lets the available one be selected', async () => {
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.responses'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    })
    vi.mocked(getClient).mockReturnValue({
      computer: {
        runtimeInfo: vi.fn().mockResolvedValue({
          items: [
            {
              type: 'codex',
              name: 'Codex',
              version: '1.2.3',
              registered: true,
              included: true,
              execution: 'externalProduct',
              deliveryLevel: 'required',
              availability: 'available',
              installable: true,
              installing: false,
              supportsBuiltinModels: false,
            },
            {
              type: 'claude',
              name: 'Claude Code',
              registered: true,
              included: true,
              execution: 'externalProduct',
              deliveryLevel: 'required',
              availability: 'unavailable',
              unavailableReason: 'claude is not installed or could not be started',
              installable: true,
              installing: false,
              supportsBuiltinModels: false,
            },
          ],
        }),
      },
      agent: { modelOptions },
    } as never)
    useAgentStore.setState({
      agents: [],
      addAgent: vi.fn(),
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useMemoryPoolStore.setState({ pools: [], fetchPools: vi.fn().mockResolvedValue(undefined) })
    useProviderStore.setState({ providers: [] })

    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /选择 Computer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'QA Computer' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /选择 Runtime/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /选择 Runtime/ }))

    expect(screen.getByRole('button', { name: /Codex.*v1\.2\.3/ })).toBeEnabled()
    const unavailable = screen.getByRole('button', { name: /Claude Code.*未安装/ })
    expect(unavailable).toBeDisabled()
    fireEvent.click(unavailable)
    expect(modelOptions).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Codex.*v1\.2\.3/ }))
    await waitFor(() =>
      expect(modelOptions).toHaveBeenCalledWith({ computerId: 11, runtimeType: 'codex' }),
    )
  })
})
