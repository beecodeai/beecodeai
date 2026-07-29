import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  connectProvisioningWifi: vi.fn(),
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
  session.connectProvisioningWifi.mockReset()
  session.getProvisioningClient.mockReset()
  useProvisioningStore.getState().reset()
  useProvisioningStore.getState().setForeground(true)
})

describe('DeviceNetwork', () => {
  it('does not allow another scan or Wi-Fi connection while scanning is pending', async () => {
    const request = vi.fn().mockReturnValue(new Promise(() => undefined))
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()
    await waitFor(() => expect(request).toHaveBeenCalledWith('wifi.scan', {}))

    expect(screen.getByRole('button', { name: '重新查找' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '连接网络' })).toBeDisabled()
  })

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
    const request = vi.fn().mockResolvedValue({
      access_points: [{ ssid, security: 'owe', signal_percent: 70 }],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await screen.findByRole('button', { name: /名称无法显示/ })
    fireEvent.click(screen.getByRole('button', { name: /名称无法显示/ }))
    fireEvent.change(screen.getByPlaceholderText('网络密码（开放网络可留空）'), {
      target: { value: 'only-in-memory' },
    })
    fireEvent.click(screen.getByRole('button', { name: '连接网络' }))

    expect(session.connectProvisioningWifi).toHaveBeenCalledWith(ssid, 'only-in-memory')
    expect(screen.getByPlaceholderText('网络密码（开放网络可留空）')).toHaveValue('')
  })

  it('keeps the network screen active while the device is applying Wi-Fi settings', async () => {
    const ssid = new Uint8Array([0x41])
    const request = vi.fn().mockResolvedValue({
      access_points: [{ ssid, security: 'wpa2', signal_percent: 70 }],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    session.connectProvisioningWifi.mockImplementation(() => {
      useProvisioningStore.getState().setWifi('connecting')
    })
    const historyGo = vi.spyOn(window.history, 'go').mockImplementation(() => undefined)
    renderNetwork()

    await screen.findByRole('button', { name: /A.*wpa2/ })
    fireEvent.click(screen.getByRole('button', { name: /A.*wpa2/ }))
    fireEvent.click(screen.getByRole('button', { name: '连接网络' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '正在连接…' })).toBeDisabled())

    act(() => window.dispatchEvent(new PopStateEvent('popstate')))

    expect(historyGo).toHaveBeenCalledWith(1)
  })

  it('immediately returns to discovery after a native disconnect while idle', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ access_points: [] }),
    })
    renderNetwork()
    await screen.findByText('未找到可用网络，请稍后重试。')

    act(() => useProvisioningStore.getState().setConnection('disconnected'))

    await screen.findByText('发现页')
  })

  it('shows the device authentication failure after a background Wi-Fi terminal result', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ access_points: [] }),
    })
    renderNetwork()
    await screen.findByText('未找到可用网络，请稍后重试。')

    act(() => {
      useProvisioningStore.getState().setForeground(false)
      useProvisioningStore
        .getState()
        .setPendingWifiResult({ status: 'failed', code: 'wifi.authentication_failed' })
    })
    act(() => useProvisioningStore.getState().setForeground(true))

    await screen.findByText('网络密码不正确，请重新输入。')
  })
})
