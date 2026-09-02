import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { ModelSelectField } from '@/components/model-selector'

it('describes the model picker drawer for assistive technology', () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

  render(
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'provider', providerId: null, modelId: null, builtinModel: '' }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={{
          supported: true,
          loggedIn: true,
          account: null,
          items: [{ value: '', displayName: '默认模型', description: '默认模型描述' }],
          emptyMessage: '',
        }}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))

  expect(screen.getByText('选择自配模型或当前 Runtime 的内置模型')).toBeInTheDocument()
  expect([...warning.mock.calls, ...error.mock.calls].flat().join('\n')).not.toContain(
    'Missing `Description`',
  )
})

it('lists only concrete self-configured models on one Provider-first line', () => {
  const onChange = vi.fn()
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'provider', providerId: null, modelId: null, builtinModel: '' }}
        onChange={onChange}
        providers={[
          {
            id: 7,
            name: 'example',
            modelApis: ['openai.chat'],
            models: [{ id: 'gpt-5.6-terra' }],
            order: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]}
        builtinModels={null}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: /example · gpt-5.6-terra/ }))

  expect(onChange).toHaveBeenCalledWith({
    type: 'provider',
    providerId: 7,
    modelId: 'gpt-5.6-terra',
    builtinModel: '',
  })
  expect(screen.queryByText('默认', { exact: true })).not.toBeInTheDocument()
})

it('keeps a broken Provider reference visible instead of falling back', () => {
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'provider', providerId: 99, modelId: 'missing-model', builtinModel: '' }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={null}
      />
    </MemoryRouter>,
  )

  expect(screen.getByText('自配模型配置不可用 · Provider #99 · missing-model')).toBeInTheDocument()
})
