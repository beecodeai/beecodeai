import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  session.clearProvisioningClient.mockReset()
  session.getProvisioningClient.mockReset()
  session.preserveProvisioningSession.mockReset()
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

  it('keeps the established session when returning to choose another network', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu' })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter initialEntries={['/devices/status']}>
        <Routes>
          <Route path="/devices/status" element={<DeviceStatus />} />
          <Route path="/devices/network" element={<p>选择网络页</p>} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Ubuntu')

    fireEvent.click(screen.getByRole('button', { name: '重新选择网络' }))

    expect(session.preserveProvisioningSession).toHaveBeenCalledTimes(1)
    expect(session.clearProvisioningClient).not.toHaveBeenCalled()
    await screen.findByText('选择网络页')
  })

  it('does not allow a Wi-Fi scan route while device status is still pending', async () => {
    const request = vi.fn().mockReturnValue(new Promise(() => undefined))
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter initialEntries={['/devices/status']}>
        <Routes>
          <Route path="/devices/status" element={<DeviceStatus />} />
          <Route path="/devices/network" element={<p>选择网络页</p>} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(request).toHaveBeenCalledWith('device.status', {}))

    expect(screen.getByRole('button', { name: '重新选择网络' })).toBeDisabled()
  })
})
