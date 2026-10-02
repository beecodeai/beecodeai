import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderEdit } from '@/pages/providers/edit'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useProviderStore } from '@/services/provider-store'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const provider = {
  id: 31,
  name: 'Provider QA',
  anthropicUrl: 'https://api.example.test',
  hasApiKey: true,
  openaiUrl: 'https://api.example.test/v1',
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

    expect(await screen.findByText('引用被移除模型的 Agent（1）')).toBeInTheDocument()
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
    expect(screen.queryByText(/引用被移除模型的 Agent/)).not.toBeInTheDocument()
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
