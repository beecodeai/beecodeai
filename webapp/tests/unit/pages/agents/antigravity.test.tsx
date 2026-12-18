import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentCreate } from '@/pages/agents/create'
import { AgentDetail } from '@/pages/agents/detail'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))
vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))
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

const antigravityRuntime = {
  type: 'antigravity',
  registered: true,
  included: true,
  execution: 'externalProduct' as const,
  deliveryLevel: 'required' as const,
  availability: 'available' as const,
  installable: true,
  installing: false,
  supportsBuiltinModels: true,
}

const loggedOutOptions = {
  modelApis: ['google.generative-ai'],
  defaultModelApi: 'google.generative-ai',
  providerRecommendations: [],
  reasoningEfforts: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  toolsModes: [],
  builtinModels: {
    supported: true,
    loggedIn: false,
    status: 'logged-out',
    account: null,
    items: [],
    emptyMessage: '登录后可使用 Google Antigravity 内置模型',
  },
}

const loggedInOptions = {
  ...loggedOutOptions,
  builtinModels: {
    supported: true,
    loggedIn: true,
    status: 'ok',
    account: null,
    items: [{ value: '', displayName: '默认模型', description: '跟随 Google 账号的默认模型' }],
    emptyMessage: '',
  },
}

const geminiProvider = {
  id: 31,
  name: 'Gemini QA',
  modelApis: ['google.generative-ai'],
  models: [{ id: 'gemini-4-neon' }],
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

const openaiProvider = {
  id: 32,
  name: 'OpenAI QA',
  modelApis: ['openai.chat'],
  models: [{ id: 'gpt-5' }],
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

function setupClient(modelOptions: ReturnType<typeof vi.fn>) {
  const antigravity = {
    authStart: vi.fn(async ({ attemptId }: { attemptId: string }) => ({
      attemptId,
      url: `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`,
      expiresAt: Date.now() + 600_000,
    })),
    authSubmitCode: vi.fn().mockResolvedValue({ status: 'succeeded' }),
    authCancel: vi.fn().mockResolvedValue({ cancelled: true }),
    authLogout: vi.fn().mockResolvedValue({ loggedOut: true }),
  }
  vi.mocked(getClient).mockReturnValue({
    computer: { runtimeInfo: vi.fn().mockResolvedValue({ items: [antigravityRuntime] }) },
    agent: { modelOptions },
    antigravity,
  } as never)
  return antigravity
}

function seedStores(providers: unknown[] = []) {
  const addAgent = vi.fn().mockResolvedValue({ id: 2, name: 'Antigravity Agent' })
  const updateAgent = vi.fn().mockResolvedValue(undefined)
  useAgentStore.setState({
    agents: [],
    addAgent,
    updateAgent,
    fetchAgents: vi.fn().mockResolvedValue(undefined),
    loaded: true,
    error: null,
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
    providers: providers as never,
    fetchProviders: vi.fn().mockResolvedValue(undefined),
  })
  useRuntimeInfoStore.setState({
    statusItemsByComputerId: {},
    statusLoadingByComputerId: {},
    statusErrorByComputerId: {},
  })
  return { addAgent, updateAgent }
}

async function chooseComputerAndAntigravity() {
  fireEvent.click(screen.getByRole('button', { name: /选择电脑/ }))
  fireEvent.click(screen.getByRole('button', { name: 'QA Computer' }))
  await waitFor(() => expect(screen.getByRole('button', { name: /选择编程引擎/ })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: /选择编程引擎/ }))
  const option = screen.getByRole('button', { name: /Google Antigravity/ })
  expect(option).toBeEnabled()
  fireEvent.click(option)
}

afterEach(() => {
  useRuntimeInfoStore.getState().reset()
  vi.restoreAllMocks()
  vi.mocked(getClient).mockReturnValue(null)
})

describe('Agent 表单 — Google Antigravity', () => {
  it('创建态内置模型未登录：显示「未登录请先登录」+ 登录入口，登录后可创建默认模型智能体', async () => {
    const modelOptions = vi
      .fn()
      .mockResolvedValueOnce(loggedOutOptions)
      .mockResolvedValue(loggedInOptions)
    const antigravity = setupClient(modelOptions)
    const { addAgent } = seedStores()
    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    await chooseComputerAndAntigravity()
    await waitFor(() =>
      expect(modelOptions).toHaveBeenCalledWith({
        computerId: 11,
        runtimeType: 'antigravity',
      }),
    )
    expect(await screen.findByText('未登录请先登录')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '登录 Google Antigravity' }))

    await waitFor(() =>
      expect(antigravity.authStart).toHaveBeenCalledWith({
        computerId: 11,
        attemptId: expect.any(String),
      }),
    )
    const attemptId = antigravity.authStart.mock.calls[0][0].attemptId
    expect(
      await screen.findByText(`https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`),
    ).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('授权码'), {
      target: { value: 'auth-code-001' },
    })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))

    await waitFor(() =>
      expect(antigravity.authSubmitCode).toHaveBeenCalledWith({
        computerId: 11,
        attemptId,
        code: 'auth-code-001',
      }),
    )
    await waitFor(() => expect(modelOptions).toHaveBeenCalledTimes(2))
    // 登录成功自动打开选择器，可选默认模型。
    const picker = await screen.findByRole('dialog')
    await waitFor(() => expect(within(picker).getByText('默认模型')).toBeInTheDocument())
    fireEvent.click(within(picker).getByRole('button', { name: /默认模型/ }))

    fireEvent.change(screen.getByPlaceholderText('例如：代码助手'), {
      target: { value: 'Antigravity Agent' },
    })
    const createButton = screen.getByRole('button', { name: '创建' })
    await waitFor(() => expect(createButton).toBeEnabled())
    fireEvent.click(createButton)

    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Antigravity Agent',
          computerId: 11,
          runtimeType: 'antigravity',
          builtinModel: '',
          modelId: null,
          modelApi: null,
          reasoningEffort: null,
        }),
      ),
    )
  })

  it('创建态自配模型：只列 Gemini 协议 Provider，展示 Google Gemini 与 reasoning effort 选项', async () => {
    const modelOptions = vi.fn().mockResolvedValue({
      ...loggedInOptions,
      providerRecommendations: [
        { providerId: 31, modelApi: 'google.generative-ai', defaultContextWindows: null },
      ],
    })
    setupClient(modelOptions)
    const { addAgent } = seedStores([geminiProvider, openaiProvider])
    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    await chooseComputerAndAntigravity()
    await waitFor(() => expect(modelOptions).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /内置.*默认模型/ }))
    const modelPicker = await screen.findByRole('dialog')
    fireEvent.click(within(modelPicker).getByRole('button', { name: '自配模型' }))
    expect(
      within(modelPicker).getByRole('button', { name: /Gemini QA · gemini-4-neon/ }),
    ).toBeInTheDocument()
    expect(within(modelPicker).queryByRole('button', { name: /OpenAI QA/ })).toBeNull()
    fireEvent.click(within(modelPicker).getByRole('button', { name: /Gemini QA · gemini-4-neon/ }))

    // 只有一个适用协议时展示静态文案「Google Gemini」。
    expect(await screen.findByText('Google Gemini')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '默认' }))
    const effortPicker = await screen.findByRole('dialog')
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(within(effortPicker).getByText(effort)).toBeInTheDocument()
    }
    fireEvent.click(within(effortPicker).getByRole('button', { name: 'max' }))
    expect(screen.getByRole('button', { name: 'max' })).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('例如：代码助手'), {
      target: { value: 'Gemini Agent' },
    })
    const createButton = screen.getByRole('button', { name: '创建' })
    await waitFor(() => expect(createButton).toBeEnabled())
    fireEvent.click(createButton)

    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeType: 'antigravity',
          providerId: 31,
          modelId: 'gemini-4-neon',
          modelApi: 'google.generative-ai',
          reasoningEffort: 'max',
        }),
      ),
    )
  })

  it('编辑态自配模型：展示 Google Gemini 与当前 effort，可切换 effort 并保存', async () => {
    const agent = {
      id: 1,
      computerId: 11,
      name: 'Gemini Agent',
      providerId: 31,
      builtinModel: '',
      modelId: 'gemini-4-neon',
      modelApi: 'google.generative-ai' as const,
      reasoningEffort: 'high',
      toolsMode: null,
      contextCompactionPercent: null,
      description: 'Gemini Agent',
      runtimeType: 'antigravity',
      order: null,
      createdAt: 1,
      updatedAt: 1,
    }
    const modelOptions = vi.fn().mockResolvedValue({
      ...loggedInOptions,
      providerRecommendations: [
        { providerId: 31, modelApi: 'google.generative-ai', defaultContextWindows: null },
      ],
    })
    setupClient(modelOptions)
    const { updateAgent } = seedStores([geminiProvider])
    useAgentStore.setState({
      agents: [agent],
      addAgent: vi.fn(),
      updateAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
      loaded: true,
      error: null,
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [antigravityRuntime as never] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(modelOptions).toHaveBeenCalledWith({
        computerId: 11,
        runtimeType: 'antigravity',
      }),
    )
    expect(await screen.findByText('Google Gemini')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'high' }))
    const effortPicker = await screen.findByRole('dialog')
    fireEvent.click(within(effortPicker).getByRole('button', { name: 'xhigh' }))
    expect(screen.getByRole('button', { name: 'xhigh' })).toBeInTheDocument()

    const saveButton = screen.getByRole('button', { name: '保存', exact: true })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)
    await waitFor(() =>
      expect(updateAgent).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ reasoningEffort: 'xhigh' }),
      ),
    )
  })

  it('编辑态内置模型未登录：显示「未登录请先登录」与登录入口', async () => {
    const agent = {
      id: 1,
      computerId: 11,
      name: 'Antigravity Agent',
      providerId: null,
      builtinModel: '',
      modelId: null,
      modelApi: null,
      reasoningEffort: null,
      toolsMode: null,
      contextCompactionPercent: null,
      description: 'Antigravity Agent',
      runtimeType: 'antigravity',
      order: null,
      createdAt: 1,
      updatedAt: 1,
    }
    const modelOptions = vi.fn().mockResolvedValue(loggedOutOptions)
    setupClient(modelOptions)
    seedStores()
    useAgentStore.setState({
      agents: [agent],
      addAgent: vi.fn(),
      updateAgent: vi.fn().mockResolvedValue(undefined),
      fetchAgents: vi.fn().mockResolvedValue(undefined),
      loaded: true,
      error: null,
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [antigravityRuntime as never] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('未登录请先登录')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录 Google Antigravity' })).toBeInTheDocument()
  })
  it('创建态可从账号模型列表选择具体模型与推理强度，切换模型时按该模型选项重置/保留强度', async () => {
    const models = [
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        description: '',
        reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        value: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        description: '',
        reasoningEffortOptions: ['low', 'medium', 'high'],
      },
      {
        value: 'gemini-pro-orchestrator-neon',
        displayName: 'Orchestrator (Neon)',
        description: '',
        reasoningEffortOptions: [],
      },
    ]
    const modelOptions = vi.fn().mockResolvedValue({
      ...loggedInOptions,
      builtinModels: {
        ...loggedInOptions.builtinModels,
        items: [loggedInOptions.builtinModels.items[0]!, ...models],
      },
    })
    setupClient(modelOptions)
    const { addAgent } = seedStores()
    render(
      <MemoryRouter initialEntries={['/agents/create']}>
        <Routes>
          <Route path="/agents/create" element={<AgentCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    await chooseComputerAndAntigravity()
    await waitFor(() => expect(modelOptions).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: /内置.*默认模型/ })).toBeInTheDocument()
    expect(screen.queryByText('推理强度')).toBeNull()

    // 默认模型无强度选项；切到 Neon 展示默认强度并可选择 xhigh
    fireEvent.click(screen.getByRole('button', { name: /内置.*默认模型/ }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Gemini 4 Neon/ }),
    )
    expect(screen.getByRole('button', { name: '默认' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '默认' }))
    const neonPicker = await screen.findByRole('dialog')
    fireEvent.click(within(neonPicker).getByRole('button', { name: 'xhigh' }))
    expect(screen.getByRole('button', { name: 'xhigh' })).toBeInTheDocument()

    // 切到 Carbon：xhigh 不在其选项内 → 重置为默认
    fireEvent.click(screen.getByRole('button', { name: /内置.*Gemini 4 Neon/ }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Gemini 4 Carbon/ }),
    )
    expect(screen.queryByRole('button', { name: 'xhigh' })).toBeNull()
    expect(screen.getByRole('button', { name: '默认' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '默认' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'medium' }),
    )
    expect(screen.getByRole('button', { name: 'medium' })).toBeInTheDocument()

    // Orchestrator 无推理强度字段，值归一为默认
    fireEvent.click(screen.getByRole('button', { name: /内置.*Gemini 4 Carbon/ }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Orchestrator \(Neon\)/ }),
    )
    expect(screen.queryByText('推理强度')).toBeNull()
    expect(screen.queryByRole('button', { name: 'medium' })).toBeNull()

    // 回到 Carbon 重新选 medium 并创建
    fireEvent.click(screen.getByRole('button', { name: /内置.*Orchestrator \(Neon\)/ }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Gemini 4 Carbon/ }),
    )
    fireEvent.click(screen.getByRole('button', { name: '默认' }))
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'medium' }),
    )
    fireEvent.change(screen.getByPlaceholderText('例如：代码助手'), {
      target: { value: 'Antigravity Models Agent' },
    })
    const createButton = screen.getByRole('button', { name: '创建' })
    await waitFor(() => expect(createButton).toBeEnabled())
    fireEvent.click(createButton)
    await waitFor(() =>
      expect(addAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeType: 'antigravity',
          builtinModel: 'gemini-4-carbon',
          reasoningEffort: 'medium',
        }),
      ),
    )
  })

  it('编辑态已保存具体模型/强度遇到读取失败：保留已保存值、只显示读取失败 + 重试，不提示失效', async () => {
    const agent = {
      id: 1,
      computerId: 11,
      name: 'AGY',
      providerId: null,
      builtinModel: 'gemini-4-carbon',
      modelId: null,
      modelApi: null,
      reasoningEffort: 'medium',
      toolsMode: null,
      contextCompactionPercent: null,
      description: '',
      runtimeType: 'antigravity',
      order: null,
      createdAt: 1,
      updatedAt: 1,
    }
    const modelOptions = vi.fn().mockResolvedValue({
      ...loggedInOptions,
      builtinModels: {
        ...loggedInOptions.builtinModels,
        status: 'read-failed',
        items: [loggedInOptions.builtinModels.items[0]!],
        emptyMessage: '读取 Google Antigravity 模型列表失败：连接 Google 服务超时',
      },
    })
    setupClient(modelOptions)
    seedStores()
    useAgentStore.setState({
      agents: [agent],
      addAgent: vi.fn(),
      updateAgent: vi.fn().mockResolvedValue(undefined),
      fetchAgents: vi.fn().mockResolvedValue(undefined),
      loaded: true,
      error: null,
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [antigravityRuntime as never] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(
      await screen.findByText('读取 Google Antigravity 模型列表失败：连接 Google 服务超时'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /内置.*gemini-4-carbon/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'medium' })).toBeInTheDocument()
    expect(screen.queryByText(/已不在可用列表/)).toBeNull()
    expect(screen.queryByText(/当前保存的/)).toBeNull()
    expect(screen.queryByRole('button', { name: '重新选择' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(modelOptions.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it('编辑态已保存强度失效（status ok）：提示重新选择，改选默认后可保存', async () => {
    const agent = {
      id: 1,
      computerId: 11,
      name: 'AGY',
      providerId: null,
      builtinModel: 'gemini-4-carbon',
      modelId: null,
      modelApi: null,
      reasoningEffort: 'xhigh',
      toolsMode: null,
      contextCompactionPercent: null,
      description: '',
      runtimeType: 'antigravity',
      order: null,
      createdAt: 1,
      updatedAt: 1,
    }
    const modelOptions = vi.fn().mockResolvedValue({
      ...loggedInOptions,
      builtinModels: {
        ...loggedInOptions.builtinModels,
        items: [
          loggedInOptions.builtinModels.items[0]!,
          {
            value: 'gemini-4-carbon',
            displayName: 'Gemini 4 Carbon',
            description: '',
            reasoningEffortOptions: ['low', 'medium', 'high'],
          },
        ],
      },
    })
    setupClient(modelOptions)
    const { updateAgent } = seedStores()
    useAgentStore.setState({
      agents: [agent],
      addAgent: vi.fn(),
      updateAgent,
      fetchAgents: vi.fn().mockResolvedValue(undefined),
      loaded: true,
      error: null,
    })
    useRuntimeInfoStore.setState({
      statusItemsByComputerId: { 11: [antigravityRuntime as never] },
      statusLoadingByComputerId: {},
      statusErrorByComputerId: {},
    })
    render(
      <MemoryRouter initialEntries={['/agents/1']}>
        <Routes>
          <Route path="/agents/:id" element={<AgentDetail />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(
      await screen.findByText('当前保存的推理强度（xhigh）已不在可用选项中，请重新选择'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'xhigh' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }))
    const picker = await screen.findByRole('dialog')
    expect(within(picker).queryByRole('button', { name: 'xhigh' })).toBeNull()
    fireEvent.click(within(picker).getByRole('button', { name: '默认' }))
    expect(screen.queryByText(/当前保存的推理强度/)).toBeNull()
    expect(screen.getByRole('button', { name: '默认' })).toBeInTheDocument()

    const saveButton = screen.getByRole('button', { name: '保存' })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)
    await waitFor(() =>
      expect(updateAgent).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          builtinModel: 'gemini-4-carbon',
          reasoningEffort: null,
        }),
      ),
    )
  })
})
