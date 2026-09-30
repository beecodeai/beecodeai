import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentDetail } from '@/pages/agents/detail'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
// 当前登录用户 id=1，与 Computer owner 一致，使 Agent 详情可编辑（owner/超管）
vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const agent = {
  id: 1,
  computerId: 11,
  memoryPoolId: 21,
  name: 'QA Agent',
  providerId: null,
  builtinModel: '',
  modelId: null,
  modelApi: null,
  reasoningEffort: null,
  toolsMode: null,
  description: 'QA Agent',
  runtimeType: 'claude',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

const codeBuddyRuntime = {
  type: 'codebuddy',
  registered: true,
  included: true,
  execution: 'externalProduct',
  availability: 'available',
  installable: true,
  installing: false,
  supportsBuiltinModels: true,
}

afterEach(() => {
  useRuntimeInfoStore.getState().reset()
  useMemoryPoolStore.setState({ pools: [], loading: false })
  vi.restoreAllMocks()
  vi.mocked(getClient).mockReturnValue(null)
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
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
  it('keeps the newest builtin model response when an older request finishes later', async () => {
    setMemoryPool()
    let resolveOld!: (value: never) => void
    let resolveNew!: (value: never) => void
    const modelOptions = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNew = resolve
          }),
      )
    vi.mocked(getClient).mockReturnValue({ agent: { modelOptions } } as never)
    const codeBuddyAgent = {
      ...agent,
      runtimeType: 'codebuddy',
      builtinModel: 'new-model',
    }
    useAgentStore.setState({
      agents: [codeBuddyAgent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
        },
        {
          id: 12,
          name: 'QA Computer 2',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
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
        11: [codeBuddyRuntime],
        12: [codeBuddyRuntime],
      },
      loadingByComputerId: {},
      errorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(modelOptions).toHaveBeenCalledTimes(1))

    // 切到另一台同样具备可用 runtime 的电脑，触发第二次在途请求。
    act(() => {
      useAgentStore.setState({
        agents: [{ ...codeBuddyAgent, computerId: 12 }],
      })
    })
    await waitFor(() => expect(modelOptions).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveNew({
        modelApis: ['openai.chat'],
        reasoningEfforts: [null],
        builtinModels: {
          supported: true,
          loggedIn: true,
          account: null,
          items: [{ value: 'new-model', displayName: 'New Model', description: '' }],
          emptyMessage: '',
        },
      } as never)
    })
    expect(await screen.findByText('New Model · new-model')).toBeInTheDocument()

    await act(async () => {
      resolveOld({
        modelApis: ['openai.chat'],
        reasoningEfforts: [null],
        builtinModels: {
          supported: true,
          loggedIn: true,
          account: null,
          items: [{ value: 'old-model', displayName: 'Old Model', description: '' }],
          emptyMessage: '',
        },
      } as never)
    })
    expect(screen.getByText('New Model · new-model')).toBeInTheDocument()
    expect(screen.queryByText('Old Model · old-model')).not.toBeInTheDocument()
  })

  it('does not reset in-progress edits or refetch model options when the Agent store refreshes with the same id', async () => {
    setMemoryPool()
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: true,
        loggedIn: true,
        account: null,
        items: [],
        emptyMessage: '',
      },
    })
    vi.mocked(getClient).mockReturnValue({ agent: { modelOptions } } as never)
    const codeBuddyAgent = { ...agent, runtimeType: 'codebuddy', builtinModel: 'new-model' }
    useAgentStore.setState({
      agents: [codeBuddyAgent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
        },
      ],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: { 11: [codeBuddyRuntime] },
      loadingByComputerId: {},
      errorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(modelOptions).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: 'edited' } })
    act(() => {
      useAgentStore.setState({
        agents: [{ ...codeBuddyAgent, name: 'server-name', description: 'updated' }],
      })
    })

    // 后台刷新换新引用：编辑中的 name 保留，模型选项不重复拉取。
    expect(screen.getByLabelText(/名称/)).toHaveValue('edited')
    expect(modelOptions).toHaveBeenCalledTimes(1)
  })

  it('loads model API choices for a Provider even when the Runtime has no built-in models', async () => {
    setMemoryPool()
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    })
    vi.mocked(getClient).mockReturnValue({ agent: { modelOptions } } as never)
    useAgentStore.setState({
      agents: [
        {
          ...agent,
          runtimeType: 'codebuddy',
          providerId: 31,
          modelId: 'provider-model',
          modelApi: 'openai.chat',
        },
      ],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
        },
      ],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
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
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: {
        11: [
          {
            type: 'codebuddy',
            registered: true,
            included: true,
            execution: 'externalProduct',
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
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Provider QA · provider-model')).toBeInTheDocument()
    // Provider 就绪后编辑入口必须带 providerId 取推荐。
    expect(modelOptions).toHaveBeenCalledWith({
      computerId: 11,
      runtimeType: 'codebuddy',
      providerId: 31,
    })
  })

  it('uses the Agent Computer Runtime metadata for friendly name and builtin self-test', () => {
    setMemoryPool()
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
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

    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '自检' })).toBeEnabled()
  })

  it('keeps self-test disabled while Runtime metadata is loading', () => {
    setMemoryPool()
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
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
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', ownerUserId: 1 }],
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
      computers: [{ id: 11, name: 'QA Computer', ownerUserId: 1 }],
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
    const actions = within(memoryRegion).getAllByRole('button', {
      name: '管理',
    })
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
      computers: [{ id: 11, name: 'QA Computer', ownerUserId: 1 }],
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
    const actions = within(memoryRegion).getAllByRole('button', {
      name: '管理',
    })
    expect(actions).toHaveLength(1)
    expect(actions[0]).toBeEnabled()

    fireEvent.click(actions[0])
    expect(screen.getByText('Memory Pool route reached')).toBeInTheDocument()
  })

  function renderSelfTestAgent(selfTest: ReturnType<typeof vi.fn>) {
    setMemoryPool()
    vi.mocked(getClient).mockReturnValue({
      agent: {
        modelOptions: vi.fn().mockResolvedValue({
          modelApis: ['anthropic.messages'],
          reasoningEfforts: [null],
          builtinModels: {
            supported: true,
            loggedIn: true,
            account: null,
            items: [],
            emptyMessage: '',
          },
        }),
        selfTest,
      },
    } as never)
    useAgentStore.setState({
      agents: [agent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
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
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  it('shows the concrete Runtime failure in the page error slot without opening the success drawer', async () => {
    const message =
      'Agent self-test failed: DeepSeek Harness is unavailable: dsh is not installed or could not be started'
    const selfTest = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error(message), { code: 'RuntimeUnavailable' }))
    renderSelfTestAgent(selfTest)

    fireEvent.click(await screen.findByRole('button', { name: '自检' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByText('自检结果')).not.toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('opens the success drawer with all completion proofs after a successful self-test', async () => {
    const selfTest = vi.fn().mockResolvedValue({
      ok: true,
      agentComment: '收到',
      durationMs: 1200,
      taskId: 2,
      sessionId: 3,
      commentObserved: true,
      turnCompleted: true,
      terminalClosed: true,
      statusAcked: true,
      relayDrained: true,
    })
    renderSelfTestAgent(selfTest)

    fireEvent.click(await screen.findByRole('button', { name: '自检' }))

    expect(await screen.findByText('自检结果')).toBeInTheDocument()
    for (const label of [
      '评论已观察',
      'Turn 已完成',
      'Terminal 已关闭',
      '状态已确认',
      'Relay 已释放',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('omits toolsMode when only the description changes on an Agent without one', async () => {
    setMemoryPool()
    const updateAgent = vi.fn().mockResolvedValue(undefined)
    vi.mocked(getClient).mockReturnValue({
      agent: {
        modelOptions: vi.fn().mockResolvedValue({
          modelApis: ['anthropic.messages'],
          reasoningEfforts: [null],
          toolsModes: [],
          builtinModels: {
            supported: true,
            loggedIn: true,
            account: null,
            items: [],
            emptyMessage: '',
          },
        }),
      },
    } as never)
    useAgentStore.setState({
      agents: [agent],
      updateAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'QA Computer',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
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
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    // `toolsMode` 缺省与 `PTC` 同义：只改描述时不应带上该字段。
    fireEvent.change(await screen.findByPlaceholderText('可选，Agent 的描述信息'), {
      target: { value: 'changed' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))
    await waitFor(() => expect(updateAgent).toHaveBeenCalledWith(1, { description: 'changed' }))
  })
  it('keeps the Agent form fieldset shrinkable so long Computer/Provider names ellipsize in place', async () => {
    setMemoryPool()
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '',
      },
    })
    vi.mocked(getClient).mockReturnValue({ agent: { modelOptions } } as never)
    useAgentStore.setState({
      agents: [
        {
          ...agent,
          runtimeType: 'codebuddy',
          providerId: 31,
          modelId: 'provider-model',
          modelApi: 'openai.chat',
        },
      ],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'st5-20260930072321392-ac586e7c-computer-very-long-name',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
          ownerUserId: 1,
        },
      ],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [
        {
          id: 31,
          name: 'st5-20260930072321392-ac586e7c Agent Provider very long name',
          modelApis: ['openai.chat'],
          models: [{ id: 'provider-model' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      fetchProviders: vi.fn().mockResolvedValue(undefined),
    })
    useRuntimeInfoStore.setState({
      itemsByComputerId: { 11: [codeBuddyRuntime] },
      loadingByComputerId: {},
      errorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    const { container } = render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    // fieldset 的 UA 默认 min-inline-size:min-content 会被 nowrap 长名撑宽，
    // 使整张表单超出视口、截断省略号落到屏幕外；min-w-0 把它约束回容器宽度。
    const fieldset = container.querySelector('fieldset')
    expect(fieldset).not.toBeNull()
    expect(fieldset).toHaveClass('min-w-0')
  })
})
