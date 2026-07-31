import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceStatus } from '@/pages/devices/status'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  clearProvisioningClient: vi.fn(),
  getProvisioningClient: vi.fn(),
}))

vi.mock('@/features/provisioning/session', () => session)

afterEach(() => {
  session.canStartProvisioningOperation.mockReset().mockReturnValue(true)
  session.clearProvisioningClient.mockReset()
  session.getProvisioningClient.mockReset()
  useProvisioningStore.getState().reset()
  useProvisioningStore.getState().setForeground(true)
})

describe('DeviceSetup', () => {
  it('presents Wi-Fi, system information, and password management as sibling actions', async () => {
    const request = vi.fn().mockResolvedValue({
      hostname: 'ubuntu-provisioned',
      wifi: {
        ssid: new Uint8Array([79, 102, 102, 105, 99, 101]),
        ip_addresses: ['192.0.2.78'],
      },
      uptime_seconds: 120,
    })
    session.getProvisioningClient.mockReturnValue({ request })
    useProvisioningStore.getState().setDeviceInfo({
      hostname: 'ubuntu-provisioned',
      vendor: 'Bee Computer',
      model: 'Mini UBT',
      os_name: 'Ubuntu',
      os_version: '26.04',
    })

    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/network" element={<p>Wi-Fi 配置页</p>} />
          <Route path="/devices/system-info" element={<p>设备信息页</p>} />
          <Route path="/devices/security" element={<p>安全设置页</p>} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(request).toHaveBeenCalledWith('device.status', {}))
    expect(screen.getByRole('heading', { name: '设备设置' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'ubuntu-provisioned' })).toBeInTheDocument()
    expect(screen.getByText('Mini UBT · Bee Computer · Ubuntu 26.04')).toBeInTheDocument()
    expect(await screen.findByText('Wi-Fi 已连接')).toBeInTheDocument()
    expect(screen.getByText('Office')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /配置 Wi-Fi/ }))
    await screen.findByText('Wi-Fi 配置页')
  })

  it('opens system information and security directly from the authenticated session', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: null })
    session.getProvisioningClient.mockReturnValue({ request })

    const view = render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/system-info" element={<p>设备信息页</p>} />
          <Route path="/devices/security" element={<p>安全设置页</p>} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(request).toHaveBeenCalledWith('device.status', {}))
    fireEvent.click(screen.getByRole('button', { name: /设备信息/ }))
    await screen.findByText('设备信息页')

    view.unmount()
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/security" element={<p>安全设置页</p>} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: /安全设置/ }))
    await screen.findByText('安全设置页')
  })

  it('closes the BLE session when leaving the authenticated setup workspace', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: null }),
    })
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/devices/discover" element={<p>发现页</p>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '返回' }))

    expect(session.clearProvisioningClient).toHaveBeenCalledTimes(1)
    await screen.findByText('发现页')
  })

  it('finishes setup by closing the BLE session before returning to the profile', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: null }),
    })
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
          <Route path="/home" element={<p>个人中心</p>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '完成' }))

    expect(session.clearProvisioningClient).toHaveBeenCalledTimes(1)
    await screen.findByText('个人中心')
  })

  it('shows and clears the Wi-Fi success feedback on the setup home', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: null }),
    })
    useProvisioningStore.getState().setMessage('Wi-Fi 已连接')
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole('status')).toHaveTextContent('Wi-Fi 已连接')
    expect(useProvisioningStore.getState().message).toBeNull()
  })

  it('shows a retry action when device status cannot be loaded', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('system.internal'))
      .mockResolvedValueOnce({ hostname: 'Ubuntu', wifi: null })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法获取设备状态')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not duplicate the status request after a background and foreground cycle', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: null })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter initialEntries={['/devices/setup']}>
        <Routes>
          <Route path="/devices/setup" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    act(() => useProvisioningStore.getState().setForeground(false))
    act(() => useProvisioningStore.getState().setForeground(true))

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  })
})
