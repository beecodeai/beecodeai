import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OnboardingPage, pickComputer } from '@/pages/onboarding/onboarding-page'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'

const { mockClient, hostState } = vi.hoisted(() => ({
  hostState: { enabled: false },
  mockClient: {
    computer: {
      runtimeInfo: vi.fn(),
      runtimeInstall: vi.fn(),
      runtimeCredential: vi.fn(),
      runtimeProbe: vi.fn(),
    },
    agent: {
      modelOptions: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      fetchAll: vi.fn(),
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

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({ getClient: () => mockClient }))
vi.mock('@/services/local-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/local-runtime')>()),
  hasLocalRuntime: () => hostState.enabled,
}))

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

    await screen.findByText('配置 Pi Coding Agent')
    expect(screen.queryByTestId('onboarding-row-pi')).toBeNull()
    expect(screen.queryByText('选择一个编程引擎开始')).toBeNull()
  })

  it('手机主机版 Pi 已配置时进详情 sheet，不要求重填 Key', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'configured')],
    })
    renderPage()

    await screen.findByText('来源')
    expect(screen.queryByText('模型来源')).toBeNull()
    expect(screen.getByRole('button', { name: '配置 API Key' })).toBeTruthy()
  })

  it('手机主机版关闭已配置 sheet 后不会再次自动弹开', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'configured')],
    })
    renderPage()

    await screen.findByText('来源')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('来源')).not.toBeInTheDocument())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByText('来源')).not.toBeInTheDocument()
    expect(screen.getByTestId('onboarding-row-pi')).toBeInTheDocument()
  })

  it('手机主机版 Pi 不可用时显示错误态', async () => {
    hostState.enabled = true
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('pi', 'none', 'unavailable')],
    })
    renderPage()

    await screen.findByText('内置编程引擎不可用')
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })
})
