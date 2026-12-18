import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { firstComment } from '@/pages/onboarding/first-comment'
import { shouldShowOnboarding } from '@/pages/onboarding/first-run'
import {
  completeHostOnboardingRun,
  failHostOnboardingRun,
  getHostOnboardingRun,
  resetHostOnboardingDraft,
  resetHostOnboardingRun,
} from '@/pages/onboarding/host-onboarding-draft'
import { OnboardingPage, pickComputer } from '@/pages/onboarding/onboarding-page'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'

const { mockClient, hostState, navigateMock } = vi.hoisted(() => ({
  hostState: { enabled: false },
  navigateMock: vi.fn(),
  mockClient: {
    computer: {
      runtimeInfo: vi.fn(),
      runtimeInstall: vi.fn(),
      runtimeCredential: vi.fn(),
      runtimeProbe: vi.fn(),
    },
    antigravity: {
      authStart: vi.fn(),
      authSubmitCode: vi.fn(),
      authCancel: vi.fn(),
      authLogout: vi.fn(),
    },
    agent: {
      modelOptions: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      fetchAll: vi.fn(),
      list: vi.fn(),
    },
    task: {
      create: vi.fn(),
      listPage: vi.fn(),
    },
    comment: {
      create: vi.fn(),
    },
    modelProvider: {
      list: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      selfTest: vi.fn(),
    },
  },
}))

vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => navigateMock,
}))
vi.mock('@/services/agent-client', () => ({ getClient: () => mockClient }))
vi.mock('@/services/local-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/local-runtime')>()),
  hasLocalRuntime: () => hostState.enabled,
}))
// 桌面 1280 是验收目标：Modal 走 Radix 对话框，关闭即卸载；vaul 抽屉的退出动画在 jsdom 不结束。
vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

type State = 'configured' | 'logged-in' | 'none'

function runtimeItem(
  type: string,
  state: State = 'none',
  availability: 'available' | 'unavailable' = 'available',
) {
  const credential =
    state === 'none'
      ? null
      : {
          state,
          origin: state === 'configured' ? 'config' : 'login',
          modelId: type === 'codex' ? 'gpt-5.6-sol' : 'deepseek-v4-flash',
          modelApi:
            type === 'claude' || type === 'deepseekharness'
              ? 'anthropic.messages'
              : 'openai.responses',
          baseUrl: type === 'codex' ? 'https://relay.example/v1' : null,
          canFetchKey: state === 'configured',
        }
  return {
    type,
    included: true,
    availability,
    installable: true,
    installing: false,
    registered: true,
    supportsBuiltinModels: true,
    deliveryLevel: 'required',
    execution: 'externalProduct',
    credential,
  }
}

function seedStores() {
  useComputerStore.setState({
    loaded: true,
    error: null,
    computers: [
      {
        id: 1,
        name: '管理员电脑',
        deletedAt: null,
        reachability: 'online',
      } as never,
    ],
  })
  useRepoStore.setState({
    loaded: true,
    repos: [{ id: 5, name: '临时目录', repoType: 'empty', archivedAt: null } as never],
  })
  useAgentStore.setState({ loaded: true, agents: [], error: null })
}

function renderPage() {
  return render(
    <MemoryRouter>
      <OnboardingPage />
    </MemoryRouter>,
  )
}

/**
 * 复刻 TabsLayout 的首跑门：providerCount 一变成 1 就卸掉首跑页。
 * 用真实的 shouldShowOnboarding，避免测试只验证组件、漏掉父级卸载。
 */
function FirstRunGate() {
  const agents = useAgentStore((s) => s.agents)
  const agentsLoaded = useAgentStore((s) => s.loaded)
  const agentsError = useAgentStore((s) => s.error)
  const providers = useProviderStore((s) => s.providers)
  const providersLoaded = useProviderStore((s) => s.loaded)
  const providersError = useProviderStore((s) => s.error)
  if (!agentsLoaded || !providersLoaded) return <div>加载中</div>
  const firstRun = shouldShowOnboarding({
    agentsLoaded,
    agentsError,
    providersLoaded,
    providersError,
    readOnly: false,
    agentCount: agents.length,
    providerCount: providers.length,
  })
  return firstRun ? <OnboardingPage /> : <div>任务页</div>
}

function renderGate() {
  return render(
    <MemoryRouter>
      <FirstRunGate />
    </MemoryRouter>,
  )
}

describe('pickComputer', () => {
  it('管理员电脑离线、另一台在线时选在线那台', () => {
    const picked = pickComputer([
      { id: 1, name: '管理员电脑', deletedAt: null, reachability: 'offline' } as never,
      { id: 2, name: '笔记本', deletedAt: null, reachability: 'online' } as never,
    ])
    expect(picked?.id).toBe(2)
  })

  it('管理员电脑在线时优先选它', () => {
    const picked = pickComputer([
      { id: 2, name: '笔记本', deletedAt: null, reachability: 'online' } as never,
      { id: 1, name: '管理员电脑', deletedAt: null, reachability: 'online' } as never,
    ])
    expect(picked?.id).toBe(1)
  })
})

describe('OnboardingPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    resetHostOnboardingDraft()
    resetHostOnboardingRun()
    hostState.enabled = false
    seedStores()
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [] })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['anthropic.messages', 'openai.chat'],
      defaultModelApi: 'anthropic.messages',
      providerRecommendations: [],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '',
      },
      reasoningEfforts: [null],
    })
    mockClient.agent.list.mockResolvedValue([])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
  })

  it('已配置、已登录、已安装、待安装依次排，同档保持接口顺序', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [
        runtimeItem('deepseekharness'),
        runtimeItem('goose'),
        runtimeItem('claude', 'logged-in'),
        runtimeItem('pi', 'none', 'unavailable'),
        runtimeItem('codex', 'configured'),
      ],
    })
    renderPage()

    await screen.findByTestId('onboarding-row-codex')
    const rows = screen.getAllByTestId(/^onboarding-row-/)
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'onboarding-row-codex',
      'onboarding-row-claude',
      'onboarding-row-deepseekharness',
      'onboarding-row-goose',
      'onboarding-row-pi',
    ])
    expect(screen.getAllByText('已配置')).toHaveLength(1)
    expect(screen.getAllByText('已登录')).toHaveLength(1)
    expect(screen.getAllByText('已安装')).toHaveLength(2)
    expect(screen.getAllByText('待安装')).toHaveLength(1)
  })

  it('全部待安装时保持引擎列表返回的顺序，不重排', async () => {
    const engineList = [
      'deepseekharness',
      'pi',
      'claude',
      'codex',
      'codebuddy',
      'opencode',
      'goose',
      'kimicode',
      'mimocode',
      'qwencode',
    ]
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: engineList.map((type) => runtimeItem(type, 'none', 'unavailable')),
    })
    renderPage()

    await screen.findByTestId('onboarding-row-deepseekharness')
    const rows = screen.getAllByTestId(/^onboarding-row-/)
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual(
      engineList.map((type) => 'onboarding-row-' + type),
    )
  })

  it('点已配置引擎打开详情 Sheet', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('codex', 'configured')],
    })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-codex'))
    const start = await screen.findByRole('button', { name: '开始使用' })
    expect(start).toBeTruthy()
    expect(screen.getAllByText('gpt-5.6-sol').length).toBeGreaterThan(0)
    expect(screen.getByText('Codex 配置里的 Key')).toBeTruthy()
    expect(screen.getByText('OpenAI Responses')).toBeTruthy()
    expect(screen.getByText('https://relay.example/v1')).toBeTruthy()
    expect(screen.getByRole('button', { name: '配置 API Key' })).toBeTruthy()
  })

  it('未登录的 Google Antigravity 走登录入口，成功后显示账号并可开始使用', async () => {
    const notLoggedIn = {
      ...runtimeItem('antigravity'),
      login: { state: 'none', accountName: null },
    }
    const loggedIn = {
      ...runtimeItem('antigravity'),
      login: { state: 'logged-in', accountName: 'tester@example.com' },
    }
    mockClient.computer.runtimeInfo
      .mockResolvedValueOnce({ items: [notLoggedIn] })
      .mockResolvedValue({ items: [loggedIn] })
    mockClient.computer.runtimeProbe.mockResolvedValue({ ok: true, latencyMs: 12 })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    mockClient.antigravity.authStart.mockImplementation(
      async ({ attemptId }: { attemptId: string }) => ({
        attemptId,
        url: `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`,
        expiresAt: Date.now() + 600_000,
      }),
    )
    mockClient.antigravity.authSubmitCode.mockResolvedValue({ status: 'succeeded' })
    mockClient.antigravity.authCancel.mockResolvedValue({ cancelled: true })
    renderPage()

    const row = await screen.findByTestId('onboarding-row-antigravity')
    expect(row).toHaveTextContent('Google Antigravity')
    expect(row).toHaveTextContent('已安装')
    expect(row).toHaveTextContent('选它后登录或填 Key')

    fireEvent.click(row)
    expect(await screen.findByText('未登录')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '登录 Google Antigravity' }))

    await waitFor(() =>
      expect(mockClient.antigravity.authStart).toHaveBeenCalledWith({
        computerId: 1,
        attemptId: expect.any(String),
      }),
    )
    const attemptId = mockClient.antigravity.authStart.mock.calls[0][0].attemptId
    expect(
      await screen.findByText(`https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`),
    ).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('授权码'), {
      target: { value: 'code-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))

    await waitFor(() =>
      expect(mockClient.antigravity.authSubmitCode).toHaveBeenCalledWith({
        computerId: 1,
        attemptId,
        code: 'code-1',
      }),
    )
    expect(await screen.findByText(/已登录 · tester@example.com/)).toBeInTheDocument()
    expect(screen.getByText('Google Gemini')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))

    await waitFor(() =>
      expect(mockClient.computer.runtimeProbe).toHaveBeenCalledWith({
        id: 1,
        runtimeType: 'antigravity',
      }),
    )
    await waitFor(
      () =>
        expect(mockClient.agent.create).toHaveBeenCalledWith(
          expect.objectContaining({ runtimeType: 'antigravity', builtinModel: '' }),
        ),
      { timeout: 3000 },
    )
  })

  it('Google Antigravity 登录弹层取消后回到详情，不留在引擎列表', async () => {
    const notLoggedIn = {
      ...runtimeItem('antigravity'),
      login: { state: 'none', accountName: null },
    }
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [notLoggedIn] })
    mockClient.antigravity.authStart.mockResolvedValue({
      attemptId: '11111111-1111-4111-8111-111111111111',
      url: 'https://accounts.google.com/o/oauth2/auth?x=1',
      expiresAt: Date.now() + 600_000,
    })
    mockClient.antigravity.authCancel.mockResolvedValue({ cancelled: true })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-antigravity'))
    fireEvent.click(await screen.findByRole('button', { name: '登录 Google Antigravity' }))
    await waitFor(() => expect(mockClient.antigravity.authStart).toHaveBeenCalled())
    expect(
      await screen.findByText('https://accounts.google.com/o/oauth2/auth?x=1'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    await waitFor(() =>
      expect(mockClient.antigravity.authCancel).toHaveBeenCalledWith({
        computerId: 1,
        attemptId: expect.any(String),
      }),
    )
    expect(
      await screen.findByRole('button', { name: '登录 Google Antigravity' }),
    ).toBeInTheDocument()
  })

  it('Google Antigravity 详情可改为配置 Gemini API Key，并带 geminiUrl 创建', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [{ ...runtimeItem('antigravity'), login: { state: 'none', accountName: null } }],
    })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['google.generative-ai'],
      defaultModelApi: 'google.generative-ai',
      providerRecommendations: [],
      builtinModels: {
        supported: true,
        loggedIn: false,
        status: 'logged-out',
        account: null,
        items: [],
        emptyMessage: '登录后可使用 Google Antigravity 内置模型',
      },
      reasoningEfforts: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'google.generative-ai', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-antigravity'))
    fireEvent.click(await screen.findByRole('button', { name: '配置 Gemini API Key' }))
    expect(await screen.findByText('配置 Google Antigravity')).toBeInTheDocument()
    expect(await screen.findByText('Google Gemini 接口地址')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-gemini' } })
    fireEvent.change(screen.getByLabelText('Google Gemini 接口地址'), {
      target: { value: 'https://gemini.example.test' },
    })
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'gemini-4-neon' } })
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))

    await waitFor(() =>
      expect(mockClient.modelProvider.selfTest).toHaveBeenCalledWith(
        expect.objectContaining({
          geminiUrl: 'https://gemini.example.test',
          modelId: 'gemini-4-neon',
        }),
      ),
    )
    await waitFor(() =>
      expect(mockClient.modelProvider.create).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'sk-gemini',
          geminiUrl: 'https://gemini.example.test',
          models: [{ id: 'gemini-4-neon' }],
        }),
      ),
    )
    await waitFor(
      () =>
        expect(mockClient.agent.create).toHaveBeenCalledWith(
          expect.objectContaining({
            runtimeType: 'antigravity',
            providerId: 1,
            modelId: 'gemini-4-neon',
            modelApi: 'google.generative-ai',
          }),
        ),
      { timeout: 3000 },
    )
  })

  it('点已安装引擎进配置页，其他协议来自 defaultModelApi', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('deepseekharness')] })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-deepseekharness'))
    await screen.findByText('配置 DeepSeek Harness')
    fireEvent.click(await screen.findByRole('button', { name: '其他' }))
    await waitFor(() => expect(screen.getByText('Anthropic Messages 接口地址')).toBeTruthy())
    const start = screen.getByRole('button', { name: '开始使用' }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
  })

  it('无电脑时显示空态', async () => {
    useComputerStore.setState({ loaded: true, computers: [] })
    renderPage()

    await screen.findByText('还没有连接电脑')
    expect(screen.getByText('去「我的 → 本机」添加这台电脑')).toBeTruthy()
    expect(screen.getByRole('button', { name: '去本机' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('电脑上没有任何引擎时给出去本机与重新检测', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [] })
    renderPage()

    await screen.findByText('这台电脑上没有可用的编程引擎')
    expect(screen.getByRole('button', { name: '去本机查看' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('检测失败后仍可改用 API Key', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('codex', 'configured')],
    })
    mockClient.computer.runtimeCredential.mockRejectedValue(new Error('读不到这个引擎的 Key'))
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-codex'))
    fireEvent.click(await screen.findByRole('button', { name: '开始使用' }))

    await screen.findByText('读不到这个引擎的 Key')
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '配置 API Key' })).toBeTruthy()
  })

  it('电脑列表加载失败时显示错误，不显示无电脑空态', async () => {
    useComputerStore.setState({
      loaded: true,
      computers: [],
      error: '读取电脑列表失败',
    })
    renderPage()

    await screen.findByText('读不到电脑列表')
    expect(screen.getByText('读取电脑列表失败')).toBeTruthy()
    expect(screen.queryByText('还没有连接电脑')).toBeNull()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('读不到引擎配置时显示重试空态', async () => {
    mockClient.computer.runtimeInfo.mockRejectedValue(new Error('offline'))
    renderPage()

    await screen.findByText('读不到这台电脑上的引擎配置')
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('手机主机版首跑直接进 Pi 配置页，不再选引擎', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    renderPage()

    await screen.findByText('开始使用艺爪编程')
    expect(screen.queryByTestId('onboarding-row-pi')).toBeNull()
    expect(screen.queryByText('选择一个编程引擎开始')).toBeNull()
    // 主机版与桌面版共用同一个模型常量，首跑固定创建的 DeepSeek 模型带 1M 声明。
    expect(((await screen.findByLabelText('模型 ID')) as HTMLInputElement).value).toBe(
      'deepseek-flash[1m]',
    )
  })

  it('手机主机版 Pi 已配置时不显示详情 sheet，直接创建/加载', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'configured')],
    })
    renderPage()

    await screen.findByTestId('host-onboarding')
    expect(screen.queryByText('来源')).toBeNull()
    expect(screen.queryByRole('button', { name: '配置 API Key' })).toBeNull()
  })

  it('手机主机版 Pi 不可用时显示错误态', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'none', 'unavailable')],
    })
    renderPage()

    await screen.findByText('内置模型暂时不可用')
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('host 首跑重复点击只创建一个 agent', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.computer.runtimeInstall.mockResolvedValue({})
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.fetchAll.mockResolvedValue([])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    renderPage()

    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)
    fireEvent.click(start)

    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalledTimes(1))
  })

  it('只有 Responses 成功时不为 Pi 创建 provider/agent', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.computer.runtimeInstall.mockResolvedValue({})
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'openai.responses', status: 'success' }],
    })
    renderPage()

    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)

    await waitFor(() => expect(mockClient.agent.create).not.toHaveBeenCalled())
    expect(mockClient.modelProvider.create).not.toHaveBeenCalled()
  })

  it('Anthropic 失败、OpenAI Chat 成功时 agent 用 openai.chat', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.computer.runtimeInstall.mockResolvedValue({})
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [
        { modelApi: 'anthropic.messages', status: 'failed' },
        { modelApi: 'openai.chat', status: 'success' },
      ],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.fetchAll.mockResolvedValue([])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    renderPage()

    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)

    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalledTimes(1))
    expect(mockClient.agent.create.mock.calls[0][0]).toMatchObject({ modelApi: 'openai.chat' })
  })

  it('选 Google Gemini 时自检与创建都带 geminiUrl', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.computer.runtimeInstall.mockResolvedValue({})
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['anthropic.messages', 'openai.chat', 'google.generative-ai'],
      defaultModelApi: 'anthropic.messages',
      providerRecommendations: [],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '',
      },
      reasoningEfforts: [null],
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'google.generative-ai', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.fetchAll.mockResolvedValue([])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '其他' }))
    fireEvent.click(screen.getByRole('button', { name: 'Google Gemini' }))
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.change(screen.getByLabelText('Gemini API 地址'), {
      target: { value: 'https://gemini.example.test' },
    })
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'gemini-2.5-flash' } })
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))

    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalledTimes(1))
    expect(mockClient.modelProvider.selfTest).toHaveBeenCalledWith(
      expect.objectContaining({
        geminiUrl: 'https://gemini.example.test',
        modelId: 'gemini-2.5-flash',
      }),
    )
    expect(mockClient.modelProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({ geminiUrl: 'https://gemini.example.test' }),
    )
    expect(mockClient.agent.create.mock.calls[0][0]).toMatchObject({
      modelApi: 'google.generative-ai',
    })
  })

  it('Other 只填另一个协议地址时不能开始，补当前协议后才可以', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '其他' }))
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'test-model' } })
    // 当前选 Anthropic，只填 OpenAI 地址：按钮必须不可点。
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }))
    fireEvent.change(screen.getByLabelText('OpenAI API 地址'), {
      target: { value: 'https://o.example' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }))
    expect((screen.getByRole('button', { name: '开始使用' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 补当前 Anthropic 地址后可点，并且切回 OpenAI 时地址仍保留。
    fireEvent.change(screen.getByLabelText('Anthropic API 地址'), {
      target: { value: 'https://a.example' },
    })
    expect((screen.getByRole('button', { name: '开始使用' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }))
    expect((screen.getByLabelText('OpenAI API 地址') as HTMLInputElement).value).toBe(
      'https://o.example',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic' }))
    expect((screen.getByLabelText('Anthropic API 地址') as HTMLInputElement).value).toBe(
      'https://a.example',
    )
  })

  it('host 离开后重挂仍从内存草稿恢复字段', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    const first = renderPage()
    await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'draft-key' } })
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'draft-model' } })
    first.unmount()

    renderPage()
    await screen.findByRole('button', { name: '开始使用' })
    expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('draft-key')
    expect((screen.getByLabelText('模型 ID') as HTMLInputElement).value).toBe('draft-model')
  })

  it('host 已配置自动创建后重挂不重复创建 agent', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'configured')],
    })
    mockClient.computer.runtimeCredential.mockResolvedValue({
      credential: {
        state: 'configured',
        origin: 'config',
        modelId: 'deepseek-v4-flash',
        modelApi: 'anthropic.messages',
        baseUrl: null,
        apiKey: 'sk-test',
        canFetchKey: true,
      },
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValueOnce([]).mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
    mockClient.task.create.mockResolvedValue({ id: 99 })

    const first = renderPage()
    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalledTimes(1))
    first.unmount()
    renderPage()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mockClient.agent.create).toHaveBeenCalledTimes(1)
    // 收尾交接有 800ms 最短停留；等它走完再结束，避免 pending 流程串到下一个用例。
    await new Promise((resolve) => setTimeout(resolve, 900))
  })

  it('creating 中重挂且创建失败后回到可重试表单', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    let rejectSelfTest!: (error: Error) => void
    mockClient.modelProvider.selfTest.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSelfTest = reject
        }),
    )
    const first = renderPage()
    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)
    await waitFor(() => expect(mockClient.modelProvider.selfTest).toHaveBeenCalled())
    expect(getHostOnboardingRun().status).toBe('creating')

    first.unmount()
    rejectSelfTest(new Error('boom'))
    await waitFor(() => expect(getHostOnboardingRun().status).toBe('idle'))

    renderPage()
    await screen.findByRole('button', { name: '开始使用' })
    expect(screen.queryByText('正在创建智能体…')).toBeNull()
  })

  it('首跑先建 agent 再刷新 provider store，provider 建好时首跑页不会被卸掉', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.modelProvider.list.mockResolvedValueOnce([]).mockResolvedValue([
      {
        id: 1,
        name: 'Pi · deepseek-flash',
        ownerUserId: 1,
        modelApis: ['anthropic.messages', 'openai.chat', 'openai.responses'],
        models: [{ id: 'deepseek-flash', contextWindow: null }],
        order: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    let resolveAgent!: (value: { id: number }) => void
    mockClient.agent.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAgent = resolve
        }),
    )
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    useProviderStore.setState({ providers: [], loaded: true, loading: false, error: null })
    useAgentStore.setState({ agents: [], loaded: true, error: null })
    // providerCount 变 1 的那一刻，agent store 里必须已经有新 Agent。
    let agentsWhenProvidersOne = -1
    const unsubscribe = useProviderStore.subscribe((state) => {
      if (state.providers.length === 1 && agentsWhenProvidersOne < 0) {
        agentsWhenProvidersOne = useAgentStore.getState().agents.length
      }
    })
    renderGate()

    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)
    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalled())

    // agent 还没建完：provider store 不能先变成 1，否则首跑门会卸掉页面、用户再点添加会重复建。
    await waitFor(() => expect(screen.getByText('正在创建智能体…')).toBeTruthy())
    expect(screen.queryByText('任务页')).toBeNull()
    expect(useProviderStore.getState().providers).toHaveLength(0)
    expect(useAgentStore.getState().agents).toHaveLength(0)

    resolveAgent({ id: 7 })
    await waitFor(() => expect(useProviderStore.getState().providers).toHaveLength(1))
    // providerCount 变 1 的那一刻，agent store 必须已经有新 Agent，任务页不能是 0 个 Agent 的空态。
    expect(useAgentStore.getState().agents).toHaveLength(1)
    expect(agentsWhenProvidersOne).toBe(1)
    unsubscribe()
    await screen.findByText('任务页')
  })

  it('fetchAgents 失败时也不会留下 0 个 Agent 的添加态', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('pi')] })
    mockClient.modelProvider.list.mockResolvedValueOnce([]).mockResolvedValue([
      {
        id: 1,
        name: 'Pi · deepseek-flash',
        ownerUserId: 1,
        modelApis: ['anthropic.messages'],
        models: [{ id: 'deepseek-flash', contextWindow: null }],
        order: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7, name: '小爪' })
    // 创建成功后的全量刷新失败：不能因此把首跑页卸成“0 个 Agent + 添加智能体”。
    mockClient.agent.list.mockRejectedValue(new Error('list failed'))
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 1 })
    useProviderStore.setState({ providers: [], loaded: true, loading: false, error: null })
    useAgentStore.setState({ agents: [], loaded: true, error: null })
    renderGate()

    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)

    await waitFor(() => expect(useProviderStore.getState().providers).toHaveLength(1))
    expect(useAgentStore.getState().agents.map((agent) => agent.id)).toEqual([7])
  })

  it('收尾失败（idle）不恢复导航：错误页与重试不被抢走', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [] })
    useAgentStore.setState({
      agents: [{ id: 7, name: '小爪' } as never],
      loaded: true,
      error: null,
    })
    completeHostOnboardingRun(7)
    // 已创建 agent 但本轮收尾失败：运行态回到 idle，不能因为 agent 已存在就跳任务列表。
    failHostOnboardingRun()
    renderPage()

    await waitFor(() => expect(screen.getByTestId('onboarding-page')).toBeInTheDocument())
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it('上一轮已完成创建（created）才恢复导航', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [] })
    useAgentStore.setState({
      agents: [{ id: 7, name: '小爪' } as never],
      loaded: true,
      error: null,
    })
    completeHostOnboardingRun(7)
    renderPage()

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/home/tasks'))
  })

  it('手机主机版首跑的首条评论与成员指令由共用函数生成', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'configured')],
    })
    mockClient.computer.runtimeCredential.mockResolvedValue({
      credential: {
        state: 'configured',
        origin: 'config',
        modelId: 'deepseek-v4-flash',
        modelApi: 'anthropic.messages',
        baseUrl: null,
        apiKey: 'sk-test',
        canFetchKey: true,
      },
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
    mockClient.task.create.mockResolvedValue({ id: 99 })
    renderPage()

    await waitFor(() => expect(mockClient.comment.create).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    })
    // 断言用共用函数的输出：正文与成员指令同源，不在这里再写一份字面量。
    expect(mockClient.comment.create).toHaveBeenCalledWith({ taskId: 99, ...firstComment(7) })
  })

  it('首跑创建的 DeepSeek 模型带 1M 窗口声明', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('deepseekharness')],
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
    mockClient.task.create.mockResolvedValue({ id: 99 })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-deepseekharness'))
    await screen.findByText('配置 DeepSeek Harness')
    expect(screen.getByText('deepseek-flash[1m]')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))

    await waitFor(() => expect(mockClient.modelProvider.create).toHaveBeenCalled())
    expect(mockClient.modelProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({ models: [{ id: 'deepseek-flash[1m]' }] }),
    )
    await waitFor(() => expect(mockClient.agent.create).toHaveBeenCalled())
    expect(mockClient.agent.create).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'deepseek-flash[1m]' }),
    )
  })

  it('标准版首跑的首条评论与成员指令由共用函数生成', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('deepseekharness')],
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 1 })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ modelApi: 'anthropic.messages', status: 'success' }],
    })
    mockClient.agent.create.mockResolvedValue({ id: 7 })
    mockClient.agent.list.mockResolvedValue([{ id: 7, name: '小爪' }])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
    mockClient.task.create.mockResolvedValue({ id: 99 })
    renderPage()

    fireEvent.click(await screen.findByTestId('onboarding-row-deepseekharness'))
    const start = await screen.findByRole('button', { name: '开始使用' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-test' } })
    fireEvent.click(start)

    await waitFor(() => expect(mockClient.comment.create).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    })
    expect(mockClient.comment.create).toHaveBeenCalledWith({ taskId: 99, ...firstComment(7) })
  })
})

describe('OnboardingPage 主机版首跑等待接入器', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    resetHostOnboardingDraft()
    resetHostOnboardingRun()
    hostState.enabled = true
    seedStores()
    mockClient.agent.list.mockResolvedValue([])
    mockClient.task.listPage.mockResolvedValue({ items: [], total: 0 })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['anthropic.messages', 'openai.chat'],
      defaultModelApi: 'anthropic.messages',
      providerRecommendations: [],
      reasoningEfforts: [null],
    })
  })

  function offlineError() {
    return new SdkError('Daemon is unreachable', 503, 'ComputerOffline')
  }

  it('宽限内只显示加载态，5 秒后才显示中性离线态', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockClient.computer.runtimeInfo.mockRejectedValue(offlineError())
      renderPage()

      await screen.findByText('正在检测接入器…')
      // 宽限内：不出现原始英文、错误码，也不出现中性态
      expect(screen.queryByText(/Daemon is unreachable/)).toBeNull()
      expect(screen.queryByText(/错误码/)).toBeNull()
      expect(screen.queryByText('接入器还没连上服务器')).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(screen.getByText('接入器还没连上服务器')).toBeTruthy()
      expect(screen.getByText('去「我的 → 本机」查看接入器状态')).toBeTruthy()
      expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('宽限内接入成功直接进配置页，全程不出现中性态/错误', async () => {
    mockClient.computer.runtimeInfo
      .mockRejectedValueOnce(offlineError())
      .mockResolvedValue({ items: [runtimeItem('pi')] })
    renderPage()

    await screen.findByText('正在检测接入器…')
    // computer.updated：reachability 变 online，触发 effect 重读
    act(() => {
      useComputerStore.setState({
        computers: [
          {
            id: 1,
            name: '管理员电脑',
            deletedAt: null,
            reachability: 'online',
          } as never,
        ],
      })
    })

    await screen.findByLabelText('模型 ID')
    expect(screen.queryByText('接入器还没连上服务器')).toBeNull()
    expect(screen.queryByText(/Daemon is unreachable/)).toBeNull()
  })

  it('离线后手动重新检测立即反馈，不再等 5 秒', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockClient.computer.runtimeInfo.mockRejectedValue(offlineError())
      renderPage()
      await screen.findByText('正在检测接入器…')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(screen.getByText('接入器还没连上服务器')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: '重新检测' }))
      // 手动重试不启用宽限：同样的失败马上回到中性态，不用再等 5 秒
      await screen.findByText('接入器还没连上服务器')
      expect(screen.queryByText('正在检测接入器…')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('标准版首跑不进入宽限，保持原有错误态', async () => {
    hostState.enabled = false
    mockClient.computer.runtimeInfo.mockRejectedValue(offlineError())
    renderPage()

    await screen.findByText('读不到这台电脑上的引擎配置')
    expect(screen.queryByText('正在检测接入器…')).toBeNull()
    expect(screen.queryByText('接入器还没连上服务器')).toBeNull()
  })

  it('主机版非离线错误保持原有错误展示', async () => {
    mockClient.computer.runtimeInfo.mockRejectedValue(new Error('boom'))
    renderPage()

    await screen.findByText('boom')
    expect(screen.queryByText('正在检测接入器…')).toBeNull()
    expect(screen.queryByText('接入器还没连上服务器')).toBeNull()
  })
})
