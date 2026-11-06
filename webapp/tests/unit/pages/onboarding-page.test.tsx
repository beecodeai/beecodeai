import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OnboardingPage, pickComputer } from '@/pages/onboarding/onboarding-page'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'

const { calls, mockClient } = vi.hoisted(() => {
  const calls: string[] = []
  return {
    calls,
    mockClient: {
      computer: {
        runtimeInfo: vi.fn(),
        runtimeInstall: vi.fn(),
      },
      agent: {
        modelOptions: vi.fn(),
        create: vi.fn(async () => {
          calls.push('agent')
          return { id: 7 }
        }),
        delete: vi.fn(async () => {
          calls.push('agent-delete')
          return { deleted: true as const }
        }),
        list: vi.fn(async () => []),
        fetchAll: vi.fn(),
      },
      task: {
        create: vi.fn(async () => {
          calls.push('task')
          return { id: 42 }
        }),
      },
      comment: {
        create: vi.fn(async () => {
          calls.push('comment')
          return { id: 1 }
        }),
      },
      modelProvider: {
        list: vi.fn(async () => []),
        create: vi.fn(async () => ({ id: 3 })),
        update: vi.fn(async () => ({ id: 3 })),
        selfTest: vi.fn(async () => ({ results: [{ status: 'success' }] })),
      },
    },
  }
})

const mockNavigate = vi.fn()

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => mockNavigate,
}))

vi.mock('@/services/agent-client', () => ({ getClient: () => mockClient }))

const runtimeItem = (type: string) => ({
  type,
  included: true,
  availability: 'available',
  installable: true,
  installing: false,
  registered: true,
  supportsBuiltinModels: true,
  deliveryLevel: 'required',
  execution: 'externalProduct',
})

function seedStores() {
  useComputerStore.setState({
    loaded: true,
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
  useAgentStore.setState({ loaded: true, agents: [] })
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
    calls.length = 0
    mockNavigate.mockReset()
    mockClient.agent.create.mockImplementation(async () => {
      calls.push('agent')
      return { id: 7 }
    })
    mockClient.agent.delete.mockImplementation(async () => {
      calls.push('agent-delete')
      return { deleted: true as const }
    })
    mockClient.task.create.mockImplementation(async () => {
      calls.push('task')
      return { id: 42 }
    })
    mockClient.comment.create.mockImplementation(async () => {
      calls.push('comment')
      return { id: 1 }
    })
    mockClient.modelProvider.list.mockResolvedValue([])
    mockClient.modelProvider.create.mockResolvedValue({ id: 3 })
    mockClient.modelProvider.update.mockResolvedValue({ id: 3 })
    mockClient.modelProvider.selfTest.mockResolvedValue({ results: [{ status: 'success' }] })
    seedStores()
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('deepseekharness')] })
    mockClient.computer.runtimeInstall.mockResolvedValue({ installing: true })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [
          { value: '', displayName: '默认模型', description: '使用该编程引擎自身登录与默认模型' },
        ],
        emptyMessage: '',
      },
      providerRecommendations: [],
      reasoningEfforts: [null],
    })
  })

  it('模型只有三个平级 Tab', async () => {
    renderPage()
    expect(await screen.findByTestId('onboarding-tab-builtin')).toBeTruthy()
    expect(screen.getByTestId('onboarding-tab-deepseek')).toBeTruthy()
    expect(screen.getByTestId('onboarding-tab-other')).toBeTruthy()
  })

  it('自配模型下 Key 为空时「开始使用」不可点', async () => {
    renderPage()
    await screen.findByTestId('onboarding-tab-deepseek')
    fireEvent.click(screen.getByTestId('onboarding-tab-deepseek'))
    const start = screen.getByRole('button', { name: '开始使用' }) as HTMLButtonElement
    await waitFor(() => expect(start.disabled).toBe(true))
  })

  it('只支持 Responses 的引擎不能选 DeepSeek', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({ items: [runtimeItem('codex')] })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['openai.responses'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [{ value: '', displayName: '默认模型', description: '' }],
        emptyMessage: '',
      },
      providerRecommendations: [],
      reasoningEfforts: [null],
    })
    renderPage()
    const deepseek = (await screen.findByTestId('onboarding-tab-deepseek')) as HTMLButtonElement
    await waitFor(() => expect(deepseek.disabled).toBe(true))
    expect(deepseek.className).toContain('opacity-40')
  })

  it('没有电脑时显示空态与「重新检测」，不卡在「正在检测」', async () => {
    useComputerStore.setState({ loaded: true, computers: [] })
    renderPage()
    expect(await screen.findByTestId('onboarding-empty')).toBeTruthy()
    expect(screen.getByText('电脑未连接')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
  })

  it('切到「其他」会清空 DeepSeek 的地址与模型 ID', async () => {
    renderPage()
    await screen.findByTestId('onboarding-tab-other')
    fireEvent.click(screen.getByTestId('onboarding-tab-deepseek'))
    fireEvent.click(screen.getByTestId('onboarding-tab-other'))
    await waitFor(() =>
      expect((screen.queryByLabelText('API 地址') as HTMLInputElement | null)?.value ?? '').toBe(
        '',
      ),
    )
    expect((screen.getByLabelText('模型 ID') as HTMLInputElement).value).toBe('')
  })

  it('只读账号只弹全局提示，页面不再叠一条错误', async () => {
    mockClient.task.create.mockRejectedValueOnce(
      Object.assign(new Error('只读'), { code: 'ReadOnlyAccount', data: { qrImageUrl: null } }),
    )
    renderPage()
    fireEvent.click(await screen.findByTestId('onboarding-tab-builtin'))
    const start = screen.getByRole('button', { name: '开始使用' })
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(screen.queryByTestId('onboarding-error')).toBeNull())
  })

  it('助手建好后 task 失败，重试复用同一个助手', async () => {
    mockClient.task.create.mockRejectedValueOnce(new Error('任务创建失败'))
    renderPage()
    fireEvent.click(await screen.findByTestId('onboarding-tab-builtin'))
    const start = screen.getByRole('button', { name: '开始使用' })
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(screen.getByTestId('onboarding-error')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '开始使用' }))
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/42'))
    expect(mockClient.agent.create).toHaveBeenCalledTimes(1)
  })

  it('自配模型自检全失败：给一行原因、不建配置、填过的 Key 留着', async () => {
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [
        {
          modelApi: 'anthropic.messages',
          modelId: 'deepseek-flash',
          status: 'failed',
          latencyMs: 99,
          error: { code: 'AuthenticationError', message: '401 ...', httpStatus: 401 },
        },
      ],
    })
    renderPage()
    const deepseekTab = (await screen.findByTestId('onboarding-tab-deepseek')) as HTMLButtonElement
    await waitFor(() => expect(deepseekTab.disabled).toBe(false))
    fireEvent.click(deepseekTab)
    fireEvent.change(await screen.findByPlaceholderText('sk-...'), {
      target: { value: 'sk-bad' },
    })
    fireEvent.click(screen.getByTestId('onboarding-start'))
    const error = await screen.findByTestId('onboarding-error')
    expect(error.textContent).toBe('模型不可用（HTTP 401），检查 API Key 与地址')
    expect(mockClient.modelProvider.create).not.toHaveBeenCalled()
    expect(mockClient.agent.create).not.toHaveBeenCalled()
    expect((screen.getByPlaceholderText('sk-...') as HTMLInputElement).value).toBe('sk-bad')
  })

  it('自配模型自检通过：建模型配置 → 带 providerId 建助手 → 任务 → 评论', async () => {
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [{ value: '', displayName: '默认模型', description: '' }],
        emptyMessage: '',
      },
      providerRecommendations: [{ providerId: 3, modelApi: 'openai.chat' }],
      reasoningEfforts: [null],
    })
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [
        {
          modelApi: 'anthropic.messages',
          modelId: 'deepseek-flash',
          status: 'success',
          latencyMs: 88,
          reply: 'ok',
        },
      ],
    })
    renderPage()
    const deepseekTab = (await screen.findByTestId('onboarding-tab-deepseek')) as HTMLButtonElement
    await waitFor(() => expect(deepseekTab.disabled).toBe(false))
    fireEvent.click(deepseekTab)
    fireEvent.change(await screen.findByPlaceholderText('sk-...'), {
      target: { value: 'sk-good' },
    })
    fireEvent.click(screen.getByTestId('onboarding-start'))

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/42'))
    const providerArg = mockClient.modelProvider.create.mock.calls[0][0] as {
      name: string
      models: Array<{ id: string }>
    }
    expect(providerArg.name).toBe('DeepSeek deepseek-flash')
    expect(providerArg.models).toEqual([{ id: 'deepseek-flash' }])
    const agentArg = mockClient.agent.create.mock.calls[0][0] as {
      providerId: number | null
      modelId: string | null
      modelApi: string
    }
    expect(agentArg.providerId).toBe(3)
    expect(agentArg.modelId).toBe('deepseek-flash')
    expect(agentArg.modelApi).toBe('openai.chat')
    expect(calls).toEqual(['agent', 'task', 'comment'])
  })

  it('同名模型配置已存在时走更新，模型列表合并不覆盖', async () => {
    mockClient.modelProvider.list.mockResolvedValue([
      { id: 9, name: 'DeepSeek deepseek-flash', models: [{ id: 'deepseek-v3' }] },
    ])
    mockClient.modelProvider.selfTest.mockResolvedValue({
      results: [{ status: 'success', modelApi: 'openai.chat', modelId: 'deepseek-flash' }],
    })
    mockClient.modelProvider.update.mockResolvedValue({ id: 9 })
    mockClient.agent.modelOptions.mockResolvedValue({
      modelApis: ['openai.chat', 'anthropic.messages'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [{ value: '', displayName: '默认模型', description: '' }],
        emptyMessage: '',
      },
      providerRecommendations: [{ providerId: 9, modelApi: 'openai.chat' }],
      reasoningEfforts: [null],
    })
    renderPage()
    const deepseekTab = (await screen.findByTestId('onboarding-tab-deepseek')) as HTMLButtonElement
    await waitFor(() => expect(deepseekTab.disabled).toBe(false))
    fireEvent.click(deepseekTab)
    fireEvent.change(await screen.findByPlaceholderText('sk-...'), {
      target: { value: 'sk-good' },
    })
    fireEvent.click(screen.getByTestId('onboarding-start'))

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/42'))
    expect(mockClient.modelProvider.create).not.toHaveBeenCalled()
    const updateArg = mockClient.modelProvider.update.mock.calls[0][0] as {
      id: number
      models: Array<{ id: string }>
    }
    expect(updateArg.id).toBe(9)
    expect(updateArg.models.map((m) => m.id).sort()).toEqual(['deepseek-flash', 'deepseek-v3'])
  })

  it('切到只支持 Responses 的引擎时，「其他」不继承 DeepSeek 的地址与模型 ID', async () => {
    const dshOptions = {
      modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [{ value: '', displayName: '默认模型', description: '' }],
        emptyMessage: '',
      },
      providerRecommendations: [],
      reasoningEfforts: [null],
    }
    mockClient.agent.modelOptions.mockImplementation(async (params: { runtimeType: string }) =>
      params.runtimeType === 'codex'
        ? { ...dshOptions, modelApis: ['openai.responses'] }
        : dshOptions,
    )
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('deepseekharness'), runtimeItem('codex')],
    })
    renderPage()
    await screen.findByTestId('onboarding-tab-deepseek')
    fireEvent.click(screen.getByTestId('onboarding-engine-trigger'))
    fireEvent.click(await screen.findByTestId('onboarding-engine-codex'))
    await waitFor(() => expect(mockClient.agent.modelOptions).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect((screen.getByLabelText('API 地址') as HTMLInputElement).value).toBe(''),
    )
    expect((screen.getByLabelText('模型 ID') as HTMLInputElement).value).toBe('')
  })

  it('换引擎后重试：删掉旧助手再建新的，不留在库里', async () => {
    mockClient.computer.runtimeInfo.mockResolvedValue({
      items: [runtimeItem('deepseekharness'), runtimeItem('codebuddy')],
    })
    mockClient.agent.create
      .mockImplementationOnce(async () => {
        calls.push('agent')
        return { id: 7 }
      })
      .mockImplementationOnce(async () => {
        calls.push('agent')
        return { id: 8 }
      })
    mockClient.task.create.mockRejectedValueOnce(new Error('任务创建失败'))
    renderPage()
    fireEvent.click(await screen.findByTestId('onboarding-tab-builtin'))
    const start = screen.getByRole('button', { name: '开始使用' })
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(screen.getByTestId('onboarding-error')).toBeTruthy())

    fireEvent.click(screen.getByTestId('onboarding-engine-trigger'))
    fireEvent.click(await screen.findByTestId('onboarding-engine-codebuddy'))
    await waitFor(() => expect(mockClient.agent.modelOptions).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-engine-trigger').textContent).toContain('CodeBuddy'),
    )

    // 新引擎未登录时默认落到 DeepSeek、需要 Key；这里回到内置模型走不需要 Key 的路径
    fireEvent.click(screen.getByTestId('onboarding-tab-builtin'))
    fireEvent.click(screen.getByTestId('onboarding-start'))
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/42'))
    expect(mockClient.agent.delete).toHaveBeenCalledWith({ id: 7 })
    expect(mockClient.agent.create).toHaveBeenCalledTimes(2)
    const secondCreate = mockClient.agent.create.mock.calls[1][0] as { runtimeType: string }
    expect(secondCreate.runtimeType).toBe('codebuddy')
  })

  it('引擎内置路径按「助手 → 任务 → 评论」顺序创建，评论 @ 到助手', async () => {
    renderPage()
    // 内置模型不需要 Key：显式选到「引擎内置」再开始
    fireEvent.click(await screen.findByTestId('onboarding-tab-builtin'))
    const start = screen.getByRole('button', { name: '开始使用' })
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(start)

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/42'))
    expect(calls).toEqual(['agent', 'task', 'comment'])
    const commentArg = mockClient.comment.create.mock.calls[0][0] as { content: string }
    expect(commentArg.content).toContain('mention://agent/7')
    const taskArg = mockClient.task.create.mock.calls[0][0] as { title: string; repoId: number }
    expect(taskArg.title).toBe('欢迎使用艺爪编程！')
    expect(taskArg.repoId).toBe(5)
    expect(mockClient.computer.runtimeInstall).not.toHaveBeenCalled()
  })
})
