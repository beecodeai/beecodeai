import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentCreate } from '@/pages/agents/create'
import { AgentDetail } from '@/pages/agents/detail'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const source = {
  id: 1,
  computerId: 11,
  name: 'Source Agent',
  providerId: 31,
  builtinModel: '',
  modelId: 'provider-model',
  modelApi: 'openai.chat' as const,
  reasoningEffort: 'high',
  contextCompactionPercent: 90,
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
      contextCompaction: {
        supported: true,
        defaultPercent: 70,
        minPercent: 30,
        maxPercent: 70,
        maxEffectivePercent: 70,
        maxEffectiveReserveTokens: null,
        effectiveWindowLimitTokens: null,
        maxPercentWithoutWindow: 70,
        requiresContextWindow: false,
      },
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
      statusItemsByComputerId: {
        11: [
          {
            type: 'codebuddy',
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
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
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

    fireEvent.click(screen.getByRole('button', { name: '复制智能体' }))

    const nameInput = await screen.findByPlaceholderText('例如：代码助手')
    expect(nameInput).toHaveValue('')
    expect(nameInput).toHaveFocus()
    expect(screen.getByRole('spinbutton', { name: '排序' })).toHaveValue(4)
    expect(screen.getAllByRole('button', { name: /QA Computer/ }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: /codebuddy/i }).length).toBeGreaterThan(0)
    expect(screen.getByPlaceholderText('可选，智能体的描述信息')).toHaveValue('Copied description')
    // 选择器关闭时仍挂载（aria-hidden），同文案会出现在触发器与隐藏列表里；按角色查触发器
    expect(
      await screen.findByRole('button', { name: /Provider QA · provider-model/ }),
    ).toBeInTheDocument()

    fireEvent.change(nameInput, { target: { value: 'New Agent' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '创建' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith({
        name: 'New Agent',
        computerId: 11,
        description: 'Copied description',
        providerId: 31,
        builtinModel: '',
        modelId: 'provider-model',
        modelApi: 'openai.chat',
        reasoningEffort: 'high',
        toolsMode: null,
        contextCompactionPercent: 70,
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
              registered: true,
              included: true,
              execution: 'externalProduct',
              deliveryLevel: 'required',
              availability: 'unavailable',
              unavailableReason: 'claude 未安装或无法启动',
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
    useProviderStore.setState({ providers: [] })

    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /选择电脑/ }))
    fireEvent.click(screen.getByRole('button', { name: 'QA Computer' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /选择编程引擎/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /选择编程引擎/ }))

    expect(screen.getByRole('button', { name: /Codex.*v1\.2\.3/ })).toBeEnabled()
    // 不可选的引擎是静态行（不是按钮）：点它不会触发选择，也不会进焦点。
    const unavailable = screen.getByText(/Claude Code/).closest('[data-picker-disabled]')
    expect(unavailable).not.toBeNull()
    expect(unavailable).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(unavailable as HTMLElement)
    expect(modelOptions).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Codex.*v1\.2\.3/ }))
    await waitFor(() =>
      expect(modelOptions).toHaveBeenCalledWith({ computerId: 11, runtimeType: 'codex' }),
    )
  })

  it('offers the DSH tools mode, keeps the copied native mode and can switch to PTC', async () => {
    const dshSource = {
      ...source,
      id: 5,
      name: 'DeepSeek Source',
      runtimeType: 'deepseekharness',
      toolsMode: 'native' as const,
    }
    const addAgent = vi.fn().mockResolvedValue({ ...dshSource, id: 6, name: 'DeepSeek Agent' })
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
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
              type: 'deepseekharness',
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
      agents: [dshSource],
      addAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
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
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: {
        11: [
          {
            type: 'deepseekharness',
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
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/5']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制智能体' }))

    // 复制源已是 DSH 且 toolsMode=native：默认显示「标准模式」。
    fireEvent.click(await screen.findByRole('button', { name: '标准模式' }))
    fireEvent.click(screen.getByRole('button', { name: /更高效/ }))
    expect(screen.getByRole('button', { name: 'PTC 模式' })).toBeInTheDocument()

    const nameInput = await screen.findByPlaceholderText('例如：代码助手')
    fireEvent.change(nameInput, { target: { value: 'DeepSeek Agent' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '创建' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeType: 'deepseekharness', toolsMode: 'ptc' }),
      ),
    )
  })

  it('offers Pi code mode with standard as default and creates with codemode after switching', async () => {
    const piSource = {
      ...source,
      id: 8,
      name: 'Pi Source',
      runtimeType: 'pi',
      toolsMode: null,
    }
    const addAgent = vi.fn().mockResolvedValue({ ...piSource, id: 9, name: 'Pi Agent' })
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages'],
      reasoningEfforts: [null],
      toolsModes: ['native', 'codemode'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    })
    const piRuntime = {
      type: 'pi',
      registered: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      availability: 'available',
      installable: true,
      installing: false,
      supportsBuiltinModels: false,
    }
    vi.mocked(getClient).mockReturnValue({
      computer: {
        runtimeInfo: vi.fn().mockResolvedValue({ items: [piRuntime] }),
      },
      agent: { modelOptions },
    } as never)
    useAgentStore.setState({
      agents: [piSource],
      addAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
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
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [piRuntime] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/8']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制智能体' }))

    // Pi 候选顺序 ['native','codemode']：null（未选过）= 标准模式。
    fireEvent.click(await screen.findByRole('button', { name: '标准模式' }))
    fireEvent.click(screen.getByRole('button', { name: /写脚本批量调用工具/ }))
    expect(screen.getByRole('button', { name: '代码模式' })).toBeInTheDocument()

    const nameInput = await screen.findByPlaceholderText('例如：代码助手')
    fireEvent.change(nameInput, { target: { value: 'Pi Agent' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '创建' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeType: 'pi', toolsMode: 'codemode' }),
      ),
    )
  })

  it('defaults a brand new DeepSeek Harness Agent to PTC', async () => {
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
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
              type: 'deepseekharness',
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
      agents: [],
      addAgent: vi.fn(),
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({ providers: [] })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: {
        11: [
          {
            type: 'deepseekharness',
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
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: /选择电脑/ }))
    fireEvent.click(screen.getByRole('button', { name: 'QA Computer' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /选择编程引擎/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /选择编程引擎/ }))
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek Harness/ }))

    // 候选顺序 ['ptc','native']：从未选过工具模式的新 Agent 默认 PTC。
    expect(await screen.findByRole('button', { name: 'PTC 模式' })).toBeInTheDocument()
  })

  it('marks the recommended official DeepSeek protocol and keeps the current selection independent', async () => {
    const dshAgent = {
      ...source,
      id: 7,
      name: 'DeepSeek Agent',
      runtimeType: 'deepseekharness',
      providerId: 31,
      modelId: 'provider-model',
      modelApi: 'anthropic.messages' as const,
      toolsMode: 'ptc' as const,
    }
    const dshRuntime = {
      type: 'deepseekharness',
      registered: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      availability: 'available',
      installable: true,
      installing: false,
      supportsBuiltinModels: false,
    }
    const modelOptions = vi.fn(async () => ({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      providerRecommendations: [
        { providerId: 31, modelApi: 'anthropic.messages' as const, defaultContextWindows: null },
      ],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    }))
    vi.mocked(getClient).mockReturnValue({
      agent: { modelOptions },
      computer: { runtimeInfo: vi.fn().mockResolvedValue({ items: [dshRuntime] }) },
    } as never)
    useAgentStore.setState({
      agents: [dshAgent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [
        {
          id: 31,
          name: 'DeepSeek example',
          modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
          models: [{ id: 'provider-model' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [dshRuntime] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/7']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    // 「推荐」与「已选」是两个独立标记；默认态二者落在同一项。
    // 选择器关闭即卸载，先打开接口协议选择器再断言标记。
    const apiTrigger = await screen.findByRole('button', { name: /接口协议|Anthropic|OpenAI/ })
    fireEvent.click(apiTrigger)
    expect(await screen.findByText('推荐')).toBeInTheDocument()
    expect(screen.getAllByText('已选').length).toBeGreaterThan(0)
    // 推荐由 Server/Daemon 按 Provider 返回，编辑入口不再传 providerId。
    expect(modelOptions).toHaveBeenCalledWith({ computerId: 11, runtimeType: 'deepseekharness' })
  })

  it('marks the recommended OpenAI protocol for an official MiMo provider', async () => {
    const mimoAgent = {
      ...source,
      id: 9,
      name: 'MiMo Agent',
      runtimeType: 'mimocode',
      providerId: 31,
      modelId: 'provider-model',
      modelApi: 'anthropic.messages' as const,
      toolsMode: 'ptc' as const,
    }
    const mimoRuntime = {
      type: 'mimocode',
      registered: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      availability: 'available',
      installable: true,
      installing: false,
      supportsBuiltinModels: false,
    }
    const modelOptions = vi.fn(async () => ({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      providerRecommendations: [
        { providerId: 31, modelApi: 'openai.chat' as const, defaultContextWindows: null },
      ],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    }))
    vi.mocked(getClient).mockReturnValue({
      agent: { modelOptions },
      computer: { runtimeInfo: vi.fn().mockResolvedValue({ items: [mimoRuntime] }) },
    } as never)
    useAgentStore.setState({
      agents: [mimoAgent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [
        {
          id: 31,
          name: 'MiMo Official',
          modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
          models: [{ id: 'provider-model' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [mimoRuntime] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/9']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    // 官方 MiMo 推荐 OpenAI 协议；推荐由 Server/Daemon 按 Provider 返回。
    // 选择器关闭即卸载，先打开接口协议选择器再断言标记。
    fireEvent.click(await screen.findByRole('button', { name: /接口协议|Anthropic|OpenAI/ }))
    expect(await screen.findByText('推荐')).toBeInTheDocument()
    expect(modelOptions).toHaveBeenCalledWith({ computerId: 11, runtimeType: 'mimocode' })
  })

  it('shows a stale protocol warning instead of silently saving it', async () => {
    const staleAgent = {
      ...source,
      id: 8,
      name: 'Stale Agent',
      runtimeType: 'deepseekharness',
      providerId: 31,
      modelId: 'provider-model',
      modelApi: 'openai.responses' as const,
      toolsMode: 'ptc' as const,
    }
    const dshRuntime = {
      type: 'deepseekharness',
      registered: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      availability: 'available',
      installable: true,
      installing: false,
      supportsBuiltinModels: false,
    }
    const modelOptions = vi.fn().mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      providerRecommendations: [],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请使用自配模型',
      },
    })
    vi.mocked(getClient).mockReturnValue({
      agent: { modelOptions },
      computer: { runtimeInfo: vi.fn().mockResolvedValue({ items: [dshRuntime] }) },
    } as never)
    useAgentStore.setState({
      agents: [staleAgent],
      fetchAgents: vi.fn().mockResolvedValue(undefined),
    })
    useComputerStore.setState({
      computers: [{ id: 11, name: 'QA Computer', deletedAt: null, createdAt: 1, updatedAt: 1 }],
      fetchComputers: vi.fn().mockResolvedValue(undefined),
    })
    useProviderStore.setState({
      providers: [
        {
          id: 31,
          name: 'DeepSeek example',
          modelApis: ['anthropic.messages'],
          models: [{ id: 'provider-model' }],
          order: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [dshRuntime] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
      fetchRuntimeInfos: vi.fn().mockResolvedValue(undefined),
    })

    render(
      <MemoryRouter initialEntries={['/agents/8']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('当前协议已不适用，请重新选择')).toBeInTheDocument()
    // 未命中官方（recommendedModelApi 为 null）时不出现推荐标。
    expect(screen.queryByText('推荐')).toBeNull()
  })
})
