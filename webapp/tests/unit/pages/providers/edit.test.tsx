import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderEdit } from '@/pages/providers/edit'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useProviderStore } from '@/services/provider-store'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const computerState = vi.hoisted(() => ({
  computers: [] as Array<unknown>,
  loaded: true,
  loading: false,
  error: null as string | null,
  healthByComputerId: {} as Record<number, { reachability: string }>,
  fetchComputers: vi.fn(),
}))

vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: typeof computerState) => unknown) => selector(computerState),
}))

const provider = {
  id: 31,
  name: 'Provider QA',
  anthropicUrl: 'https://api.example.test',
  hasApiKey: true,
  openaiUrl: 'https://api.example.test/v1',
  geminiUrl: null,
  isSupportResponsesApi: false,
  models: [{ id: 'm1' }, { id: 'm2' }],
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

function renderEdit() {
  return render(
    <MemoryRouter initialEntries={['/models/31/edit']}>
      <Routes>
        <Route path="/models/:id/edit" element={<ProviderEdit />} />
        <Route path="/computers" element={<div>电脑页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

function setup({ agentModelId }: { agentModelId: string | null }) {
  const get = vi.fn().mockResolvedValue(provider)
  const reveal = vi.fn().mockResolvedValue({
    id: 31,
    apiKey: 'sk-revealed',
    hasApiKey: true,
    updatedAt: 1,
  })
  vi.mocked(getClient).mockReturnValue({ modelProvider: { get, reveal } } as never)
  const updateProvider = vi.fn().mockResolvedValue(provider)
  useProviderStore.setState({
    providers: [],
    loading: false,
    error: null,
    fetchProviders: vi.fn().mockResolvedValue(undefined),
    updateProvider,
    removeProvider: vi.fn().mockResolvedValue(undefined),
  })
  const fetchAgents = vi.fn().mockResolvedValue(undefined)
  useAgentStore.setState({
    agents: [
      {
        id: 1,
        computerId: 11,
        name: 'QA Agent',
        providerId: 31,
        builtinModel: '',
        modelId: agentModelId,
        modelApi: 'openai.chat',
        description: '',
        runtimeType: 'claude',
        order: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    loading: false,
    error: null,
    fetchAgents,
  })
  return { updateProvider, fetchAgents }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(getClient).mockReturnValue(null)
})

describe('ProviderEdit model removal impact', () => {
  it('asks for confirmation and lists affected Agents before removing a referenced model', async () => {
    const { updateProvider } = setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/模型 ID/), { target: { value: 'm2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))

    expect(await screen.findByText('引用被移除模型的智能体（1）')).toBeInTheDocument()
    expect(screen.getByText('QA Agent')).toBeInTheDocument()
    expect(updateProvider).not.toHaveBeenCalled()
  })

  it('REVEAL-01：未查看密钥时保存省略 apiKey', async () => {
    const { updateProvider } = setup({ agentModelId: 'm1' })
    renderEdit()

    expect(await screen.findByRole('button', { name: '查看' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/模型 ID/), { target: { value: 'm2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))
    fireEvent.click(await screen.findByRole('button', { name: '确认保存' }))

    await waitFor(() => expect(updateProvider).toHaveBeenCalled())
    expect(updateProvider.mock.calls[0]?.[1]).not.toHaveProperty('apiKey')
  })

  it('REVEAL-01：查看后填入库存密钥', async () => {
    setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.click(await screen.findByRole('button', { name: '查看' }))
    await waitFor(() => expect(screen.getByDisplayValue('sk-revealed')).toBeInTheDocument())
  })

  it('saves the new model list after confirming the impact', async () => {
    const { updateProvider } = setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/模型 ID/), { target: { value: 'm2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))
    fireEvent.click(await screen.findByRole('button', { name: '确认保存' }))

    await waitFor(() =>
      expect(updateProvider).toHaveBeenCalledWith(
        31,
        expect.objectContaining({ models: [{ id: 'm2' }] }),
      ),
    )
  })

  it('saves directly when the removed model is not referenced by any Agent', async () => {
    const { updateProvider } = setup({ agentModelId: 'm1' })
    renderEdit()

    // 移除未被引用的 m2。
    fireEvent.change(await screen.findByLabelText(/模型 ID/), { target: { value: 'm1' } })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))

    await waitFor(() =>
      expect(updateProvider).toHaveBeenCalledWith(
        31,
        expect.objectContaining({ models: [{ id: 'm1' }] }),
      ),
    )
    expect(screen.queryByText(/引用被移除模型的智能体/)).not.toBeInTheDocument()
  })

  it('does not save when the impact scope cannot be loaded', async () => {
    const { updateProvider, fetchAgents } = setup({ agentModelId: 'm1' })
    fetchAgents.mockRejectedValueOnce(new Error('影响范围加载失败'))
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/模型 ID/), { target: { value: 'm2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))

    expect(await screen.findByText('影响范围加载失败')).toBeInTheDocument()
    expect(updateProvider).not.toHaveBeenCalled()
  })
})

describe('ProviderEdit 未保存修改时离开确认', () => {
  it('无修改时「去添加一台」直接跳电脑页，不弹确认', async () => {
    setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.click(await screen.findByRole('button', { name: '自检' }))
    fireEvent.click(await screen.findByRole('button', { name: '去添加一台' }))

    expect(await screen.findByText('电脑页')).toBeInTheDocument()
    expect(screen.queryByText('离开当前页面？')).not.toBeInTheDocument()
  })

  it('有未保存修改时先弹确认，取消后留在表单', async () => {
    setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/名称/), { target: { value: '改过的名称' } })
    fireEvent.click(screen.getByRole('button', { name: '自检' }))
    fireEvent.click(await screen.findByRole('button', { name: '去添加一台' }))

    expect(await screen.findByText('离开当前页面？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.queryByText('电脑页')).not.toBeInTheDocument()
  })

  it('有未保存修改时确认「仍然离开」会跳电脑页', async () => {
    setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/名称/), { target: { value: '改过的名称' } })
    fireEvent.click(screen.getByRole('button', { name: '自检' }))
    fireEvent.click(await screen.findByRole('button', { name: '去添加一台' }))
    fireEvent.click(await screen.findByRole('button', { name: '仍然离开' }))

    expect(await screen.findByText('电脑页')).toBeInTheDocument()
  })
})

describe('ProviderEdit Gemini URL', () => {
  it('保存 Gemini API 地址', async () => {
    const { updateProvider } = setup({ agentModelId: 'm1' })
    renderEdit()

    fireEvent.change(await screen.findByLabelText(/Gemini API 地址/), {
      target: { value: 'https://gemini.example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存', exact: true }))

    await waitFor(() =>
      expect(updateProvider).toHaveBeenCalledWith(
        31,
        expect.objectContaining({ geminiUrl: 'https://gemini.example.test' }),
      ),
    )
  })
})
