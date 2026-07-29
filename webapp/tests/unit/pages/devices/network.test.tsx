import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  getProvisioningClient: vi.fn(),
}))

vi.mock('@/features/provisioning/session', () => session)

import { DeviceNetwork } from '@/pages/devices/network'

function renderNetwork() {
  return render(
    <MemoryRouter initialEntries={['/devices/network']}>
      <Routes>
        <Route path="/devices/network" element={<DeviceNetwork />} />
        <Route path="/devices/status" element={<p>设备状态页</p>} />
        <Route path="/devices/discover" element={<p>发现页</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  session.canStartProvisioningOperation.mockReset().mockReturnValue(true)
  session.getProvisioningClient.mockReset()
  useProvisioningStore.getState().reset()
  useProvisioningStore.getState().setForeground(true)
})

describe('DeviceNetwork', () => {
  it('does not start a second Wi-Fi scan merely because the app returns to foreground', async () => {
    const request = vi.fn().mockResolvedValue({
      access_points: [],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await waitFor(() => expect(request).toHaveBeenCalledWith('wifi.scan', {}))
    await act(async () => useProvisioningStore.getState().setForeground(false))
    await act(async () => useProvisioningStore.getState().setForeground(true))

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('submits only the selected SSID bytes and typed passphrase', async () => {
    const ssid = new Uint8Array([0xff, 0x41])
    const request = vi.fn().mockImplementation((method: string) => {
      if (method === 'wifi.scan')
        return Promise.resolve({
          access_points: [{ ssid, security: 'owe', signal_percent: 70 }],
        })
      return Promise.resolve({ connected: true })
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await screen.findByRole('button', { name: /名称无法显示/ })
    fireEvent.click(screen.getByRole('button', { name: /名称无法显示/ }))
    fireEvent.change(screen.getByPlaceholderText('网络密码（开放网络可留空）'), {
      target: { value: 'only-in-memory' },
    })
    fireEvent.click(screen.getByRole('button', { name: '连接网络' }))

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'wifi.connect',
        { ssid, passphrase: 'only-in-memory' },
        50_000,
      ),
    )
    await screen.findByText('设备状态页')
  })
})
