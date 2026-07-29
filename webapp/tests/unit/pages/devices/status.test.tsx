import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  clearProvisioningClient: vi.fn(),
  getProvisioningClient: vi.fn(),
  preserveProvisioningSession: vi.fn(),
}))
vi.mock('@/features/provisioning/session', () => session)

import { DeviceStatus } from '@/pages/devices/status'

afterEach(() => {
  session.getProvisioningClient.mockReset()
  useProvisioningStore.getState().reset()
  useProvisioningStore.getState().setForeground(true)
})

describe('DeviceStatus', () => {
  it('does not issue a second status request after foreground resumes', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu' })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    await act(async () => useProvisioningStore.getState().setForeground(false))
    await act(async () => useProvisioningStore.getState().setForeground(true))
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
  })
})
