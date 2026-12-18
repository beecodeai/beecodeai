import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { ProviderFormFields, type ProviderFormValues } from '@/pages/providers/provider-form-fields'
import { ProviderSelfTestSheet } from '@/pages/providers/provider-self-test-sheet'
import { getClient } from '@/services/agent-client'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const computerState = vi.hoisted(() => ({
  computers: [] as Array<{
    id: number
    name: string
    lastSeenAt: number | null
    reachability: 'unknown' | 'online' | 'offline'
  }>,
  loaded: true,
  loading: false,
  error: null as string | null,
  healthByComputerId: {} as Record<number, { reachability: 'unknown' | 'online' | 'offline' }>,
  fetchComputers: vi.fn(),
}))

vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: typeof computerState) => unknown) => selector(computerState),
}))

const values: ProviderFormValues = {
  name: '',
  apiKey: 'draft-key',
  anthropicUrl: '',
  openaiUrl: 'https://api.example.test/v1',
  geminiUrl: '',
  isSupportResponsesApi: true,
  modelsText: 'model-a\nmodel-b',
  order: '',
}

function setComputers(
  computers: typeof computerState.computers,
  health: typeof computerState.healthByComputerId = {},
) {
  computerState.computers = computers
  computerState.healthByComputerId = health
  computerState.loaded = true
  computerState.loading = false
  computerState.error = null
  computerState.fetchComputers.mockClear()
}

function renderSheet(props: {
  config: Parameters<typeof ProviderSelfTestSheet>[0]['config']
  modelIds: string[]
  onOpenComputers?: () => void
}) {
  return render(
    <MemoryRouter>
      <ProviderSelfTestSheet open onOpenChange={vi.fn()} {...props} />
    </MemoryRouter>,
  )
}

const ONE_ONLINE = { id: 1, name: 'MacBook Pro', lastSeenAt: 1, reachability: 'online' as const }

describe('Provider form', () => {
  it('keeps the name placeholder empty and gives model IDs a taller input', () => {
    const onChange = vi.fn()
    render(<ProviderFormFields values={values} onChange={onChange} />)

    expect(screen.getByLabelText(/名称/)).not.toHaveAttribute('placeholder')
    expect(screen.getByRole('spinbutton', { name: '排序', exact: true })).toBeInTheDocument()
    expect(screen.getByText('OpenAI API 地址')).toBeInTheDocument()
    expect(screen.getByText('Gemini API 地址')).toBeInTheDocument()
    expect(screen.queryByText('Responses API', { exact: true })).not.toBeInTheDocument()
    expect(screen.getByLabelText(/模型 ID/)).toHaveClass('min-h-40')

    fireEvent.click(screen.getByRole('button', { name: '排序加一' }))
    expect(onChange).toHaveBeenCalledWith('order', '1')
    fireEvent.click(screen.getByRole('button', { name: '排序减一' }))
    expect(onChange).toHaveBeenCalledWith('order', '-1')
  })

  it('orders protocol fields OpenAI first, then Anthropic, then Gemini, then OpenAI Responses', () => {
    render(<ProviderFormFields values={values} onChange={vi.fn()} />)

    const labels = screen
      .getAllByText(/API 地址|支持 OpenAI Responses API/)
      .map((element) => element.textContent)
    expect(labels).toEqual([
      'OpenAI API 地址',
      'Anthropic API 地址',
      'Gemini API 地址',
      '支持 OpenAI Responses API',
    ])
  })

  it('self-tests with geminiUrl and shows the Google Gemini result', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({
      results: [
        {
          modelApi: 'google.generative-ai',
          modelId: 'gemini-2.5-flash',
          status: 'success',
          latencyMs: 12,
          reply: 'ok',
        },
      ],
    })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: null,
        geminiUrl: 'https://generativelanguage.googleapis.com',
        isSupportResponsesApi: false,
      },
      modelIds: ['gemini-2.5-flash'],
    })

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith({
        computerId: 1,
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: null,
        geminiUrl: 'https://generativelanguage.googleapis.com',
        isSupportResponsesApi: false,
        modelId: 'gemini-2.5-flash',
      }),
    )
    expect(await screen.findByText('Google Gemini')).toBeInTheDocument()
  })

  it('self-tests a selected unsaved model on the auto-selected computer and shows the raw response', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({
      results: [
        {
          modelApi: 'openai.chat',
          modelId: 'model-b',
          status: 'failed',
          latencyMs: 42,
          error: {
            code: 'BadRequestError',
            message: '400 invalid model',
            httpStatus: 400,
            rawResponse: '{"error":{"message":"original detail"}}',
          },
        },
      ],
    })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        geminiUrl: null,
        isSupportResponsesApi: true,
      },
      modelIds: ['model-a', 'model-b'],
    })

    expect(screen.getByText('选择自检模型')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'model-b' }))

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith({
        computerId: 1,
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        geminiUrl: null,
        isSupportResponsesApi: true,
        modelId: 'model-b',
      }),
    )
    expect(await screen.findByText(/original detail/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '更换模型' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制全部' })).toBeInTheDocument()
  })

  it('renders the inline computer list, disables offline computers, and uses the chosen computer', async () => {
    setComputers([
      ONE_ONLINE,
      { id: 3, name: 'Surface', lastSeenAt: 1, reachability: 'online' },
      { id: 2, name: 'Office PC', lastSeenAt: 1, reachability: 'offline' },
    ])
    const selfTest = vi.fn().mockResolvedValue({ results: [] })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['model-a'],
    })

    expect(screen.getByText('选择自检电脑')).toBeInTheDocument()
    const offline = screen.getByRole('button', { name: /Office PC/ })
    expect(offline).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /MacBook Pro/ }))

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith(expect.objectContaining({ computerId: 1 })),
    )
    // 多台在线时保留「更换」
    expect(screen.getByRole('button', { name: '更换' })).toBeInTheDocument()
  })

  it('shows the no-computers state and the all-offline hint', () => {
    setComputers([])
    const { unmount } = renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['model-a'],
    })
    expect(screen.getByText(/还没有你的电脑/)).toBeInTheDocument()
    unmount()

    setComputers([{ id: 1, name: 'MacBook Pro', lastSeenAt: 1, reachability: 'offline' }])
    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['model-a'],
    })
    expect(screen.getByText(/你的电脑都不在线/)).toBeInTheDocument()
  })

  it('REVEAL-01：无 apiKey 时用 providerId 自测（密钥不出服务端）', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({ results: [] })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        providerId: 31,
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        geminiUrl: null,
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
    })

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith({
        computerId: 1,
        providerId: 31,
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        geminiUrl: null,
        isSupportResponsesApi: false,
        modelId: 'only-model',
      }),
    )
  })

  it('starts immediately when there is only one model and one online computer', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({ results: [] })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
    })

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith(
        expect.objectContaining({ computerId: 1, modelId: 'only-model' }),
      ),
    )
    expect(screen.queryByText('选择自检模型')).not.toBeInTheDocument()
    // 单台在线时「更换」是 no-op，隐藏
    expect(screen.queryByRole('button', { name: '更换' })).not.toBeInTheDocument()
  })

  it('renders rawResponse but never a stack line', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({
      results: [
        {
          modelApi: 'openai.chat',
          modelId: 'only-model',
          status: 'failed',
          latencyMs: 1,
          error: {
            code: 'BadRequestError',
            message: 'bad config',
            rawResponse: '{"error":{"message":"detail"}}',
            stack: 'Error: should not render',
          },
        },
      ],
    })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
    })

    expect(await screen.findByText(/原始响应/)).toBeInTheDocument()
    expect(screen.queryByText(/错误堆栈/)).not.toBeInTheDocument()
  })

  it('无电脑与全部离线的提示可点，跳转交给调用方', () => {
    const onOpenComputers = vi.fn()
    setComputers([])
    const { unmount } = renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
      onOpenComputers,
    })
    fireEvent.click(screen.getByRole('button', { name: '去添加一台' }))
    expect(onOpenComputers).toHaveBeenCalledTimes(1)
    unmount()

    setComputers([{ id: 1, name: 'MacBook Pro', lastSeenAt: 1, reachability: 'offline' }])
    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
      onOpenComputers,
    })
    fireEvent.click(screen.getByRole('button', { name: '去启动或添加' }))
    expect(onOpenComputers).toHaveBeenCalledTimes(2)
  })

  it('原始响应被截断时显示截断提示', async () => {
    setComputers([ONE_ONLINE])
    const selfTest = vi.fn().mockResolvedValue({
      results: [
        {
          modelApi: 'openai.chat',
          modelId: 'only-model',
          status: 'failed',
          latencyMs: 1,
          error: {
            code: 'BadRequestError',
            message: 'too large',
            rawResponse: '{"error":{"message":"' + 'x'.repeat(20) + '"}}…（已截断）',
          },
        },
      ],
    })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    renderSheet({
      config: {
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
      },
      modelIds: ['only-model'],
    })

    expect(await screen.findByText('响应过长，已截断（仅保留前 4,000 字符）')).toBeInTheDocument()
  })
})
