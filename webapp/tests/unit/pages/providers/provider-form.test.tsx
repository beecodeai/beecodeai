import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ProviderFormFields, type ProviderFormValues } from '@/pages/providers/provider-form-fields'
import { ProviderSelfTestSheet } from '@/pages/providers/provider-self-test-sheet'
import { getClient } from '@/services/agent-client'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))

const values: ProviderFormValues = {
  name: '',
  apiKey: 'draft-key',
  anthropicUrl: '',
  openaiUrl: 'https://api.example.test/v1',
  isSupportResponsesApi: true,
  modelsText: 'model-a\nmodel-b',
  order: '',
}

describe('Provider form', () => {
  it('keeps the name placeholder empty and gives model IDs a taller input', () => {
    const onChange = vi.fn()
    render(<ProviderFormFields values={values} onChange={onChange} />)

    expect(screen.getByLabelText(/名称/)).not.toHaveAttribute('placeholder')
    expect(screen.getByRole('spinbutton', { name: '排序', exact: true })).toBeInTheDocument()
    expect(screen.getByText('OpenAI API 地址')).toBeInTheDocument()
    expect(screen.queryByText('Responses API', { exact: true })).not.toBeInTheDocument()
    expect(screen.getByLabelText(/模型 ID/)).toHaveClass('min-h-40')

    fireEvent.click(screen.getByRole('button', { name: '排序加一' }))
    expect(onChange).toHaveBeenCalledWith('order', '1')
    fireEvent.click(screen.getByRole('button', { name: '排序减一' }))
    expect(onChange).toHaveBeenCalledWith('order', '-1')
  })

  it('orders protocol fields OpenAI first, then Anthropic, then OpenAI Responses', () => {
    render(<ProviderFormFields values={values} onChange={vi.fn()} />)

    const labels = screen
      .getAllByText(/API 地址|支持 OpenAI Responses API/)
      .map((element) => element.textContent)
    expect(labels).toEqual(['OpenAI API 地址', 'Anthropic API 地址', '支持 OpenAI Responses API'])
  })

  it('self-tests a selected unsaved model and shows the raw response', async () => {
    const selfTest = vi.fn().mockResolvedValue({
      results: [
        {
          modelApi: 'openai.responses',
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

    render(
      <ProviderSelfTestSheet
        open
        onOpenChange={vi.fn()}
        config={{
          apiKey: 'draft-key',
          anthropicUrl: null,
          openaiUrl: 'https://draft.example.test/v1',
          isSupportResponsesApi: true,
        }}
        modelIds={['model-a', 'model-b']}
      />,
    )

    expect(screen.getByText('选择自检模型')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'model-b' }))

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith({
        apiKey: 'draft-key',
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: true,
        modelId: 'model-b',
      }),
    )
    expect(await screen.findByText(/original detail/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '更换模型' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制全部' })).toBeInTheDocument()
  })

  it('REVEAL-01：无 apiKey 时用 providerId 自测（密钥不出服务端）', async () => {
    const selfTest = vi.fn().mockResolvedValue({ results: [] })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    render(
      <ProviderSelfTestSheet
        open
        onOpenChange={vi.fn()}
        config={{
          providerId: 31,
          anthropicUrl: null,
          openaiUrl: 'https://draft.example.test/v1',
          isSupportResponsesApi: false,
        }}
        modelIds={['only-model']}
      />,
    )

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith({
        providerId: 31,
        anthropicUrl: null,
        openaiUrl: 'https://draft.example.test/v1',
        isSupportResponsesApi: false,
        modelId: 'only-model',
      }),
    )
  })

  it('starts immediately when there is only one model', async () => {
    const selfTest = vi.fn().mockResolvedValue({ results: [] })
    vi.mocked(getClient).mockReturnValue({ modelProvider: { selfTest } } as never)

    render(
      <ProviderSelfTestSheet
        open
        onOpenChange={vi.fn()}
        config={{
          apiKey: 'draft-key',
          anthropicUrl: null,
          openaiUrl: 'https://draft.example.test/v1',
          isSupportResponsesApi: false,
        }}
        modelIds={['only-model']}
      />,
    )

    await waitFor(() =>
      expect(selfTest).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'only-model' })),
    )
    expect(screen.queryByText('选择自检模型')).not.toBeInTheDocument()
  })
})
