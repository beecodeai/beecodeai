import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  useAppState: vi.fn(),
  useProvisioningLifecycle: vi.fn(),
}))

vi.mock('@/hooks/use-app-state', () => ({ useAppState: mocks.useAppState }))
vi.mock('@/features/provisioning/lifecycle', () => ({
  useProvisioningLifecycle: mocks.useProvisioningLifecycle,
}))

import { AppController, useAppRuntime } from '@/app/app-controller'

function RuntimeProbe() {
  const runtime = useAppRuntime()
  return <p>{`${runtime.status}:${runtime.serverBuild.state}`}</p>
}

describe('AppController', () => {
  it('provides one app runtime and owns the provisioning lifecycle', () => {
    mocks.useAppState.mockReturnValue({
      status: 'ready',
      error: null,
      serverBuild: { state: 'ready', buildId: 'server-build' },
      retry: vi.fn(),
      handleSetupComplete: vi.fn(),
      refreshServerInfo: vi.fn(),
    })

    render(
      <AppController>
        <RuntimeProbe />
      </AppController>,
    )

    expect(screen.getByText('ready:ready')).toBeInTheDocument()
    expect(mocks.useAppState).toHaveBeenCalledOnce()
    expect(mocks.useProvisioningLifecycle).toHaveBeenCalledOnce()
  })
})
