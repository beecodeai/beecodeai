import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  runtime: {
    status: 'setup',
    error: null,
    setupCanGoBack: false,
    handleSetupComplete: vi.fn(),
    cancelServerSwitch: vi.fn(),
    retry: vi.fn(),
    switchServer: vi.fn(),
  },
}))

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => mocks.runtime }))
vi.mock('@/pages/setup', () => ({
  SetupScreen: ({ onCancel }: { onCancel?: () => void }) => (
    <div>
      <h1>Setup</h1>
      {onCancel && (
        <button type="button" onClick={onCancel}>
          返回
        </button>
      )}
    </div>
  ),
}))
vi.mock('@/components/loading-screen', () => ({ LoadingScreen: () => <h1>Loading</h1> }))
vi.mock('@/components/error-screen', () => ({ ErrorScreen: () => <h1>Error</h1> }))
vi.mock('@/pages/human-auth', () => ({ HumanAuthScreen: () => <h1>Auth</h1> }))

import { BootstrapGate } from '@/app/bootstrap-gate'

describe('BootstrapGate Setup context', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runtime.status = 'setup'
    mocks.runtime.setupCanGoBack = false
  })

  it('does not offer cancellation during first connection', () => {
    render(
      <MemoryRouter>
        <BootstrapGate>
          <h1>Product</h1>
        </BootstrapGate>
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { name: 'Setup' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument()
  })

  it('wires the shared cancellation action during Server switching', () => {
    mocks.runtime.setupCanGoBack = true
    render(
      <MemoryRouter>
        <BootstrapGate>
          <h1>Product</h1>
        </BootstrapGate>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(mocks.runtime.cancelServerSwitch).toHaveBeenCalledOnce()
  })
})
