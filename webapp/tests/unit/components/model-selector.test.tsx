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
        value={{ type: 'provider', providerId: '', builtinModel: '' }}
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
