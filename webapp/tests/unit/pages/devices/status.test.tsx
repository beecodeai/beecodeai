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
  it('fetches complete system information only when requested and renders every nested value', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ hostname: 'Ubuntu', wifi: { ip_addresses: [] } })
      .mockResolvedValueOnce({
        schema_version: 1,
        device: { vendor: 'Bee Computer', model: 'Mini UBT', bios_version: '1.2.3' },
        system: { os_name: 'Ubuntu', os_version: '26.04', kernel: '6.17.0-generic' },
        cpu: { model: 'Example CPU', logical_cores: 8 },
        memory: { total_bytes: 17179869184 },
        access: { ssh: 'active' },
      })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    expect(request).toHaveBeenCalledWith('device.status', {})
    expect(screen.queryByText('Bee Computer')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))

    await waitFor(() => expect(request).toHaveBeenCalledWith('device.system_info', {}))
    for (const value of [
      'Bee Computer',
      'Mini UBT',
      '1.2.3',
      'Ubuntu',
      '26.04',
      '6.17.0-generic',
      'Example CPU',
      '8',
      '16 GB',
      'active',
    ]) {
      expect(screen.getAllByText(value).length).toBeGreaterThan(0)
    }
  })

  it('changes the authenticated user password in a sheet and returns to login', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ hostname: 'Ubuntu', wifi: { ip_addresses: [] } })
      .mockResolvedValueOnce({ changed: true })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter initialEntries={['/devices/status']}>
        <Routes>
          <Route path="/devices/status" element={<DeviceStatus />} />
          <Route path="/devices/connect" element={<p>使用新密码重新登录</p>} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Ubuntu')

    fireEvent.click(screen.getByRole('button', { name: '修改登录密码' }))
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'current-secret' } })
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('auth.change_password', {
        current_password: 'current-secret',
        new_password: 'new-secret',
      }),
    )
    expect(session.preserveProvisioningSession).not.toHaveBeenCalled()
    await screen.findByText('使用新密码重新登录')
    expect(document.body.textContent).not.toContain('current-secret')
    expect(document.body.textContent).not.toContain('new-secret')
  })

  it('toggles visibility for each password field without changing its value', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: { ip_addresses: [] } })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Ubuntu')

    fireEvent.click(screen.getByRole('button', { name: '修改登录密码' }))
    const currentPassword = screen.getByLabelText('当前密码')
    fireEvent.change(currentPassword, { target: { value: 'current-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '显示当前密码' }))

    expect(currentPassword).toHaveAttribute('type', 'text')
    expect(currentPassword).toHaveValue('current-secret')
  })

  it('shows a prominent retryable error when complete system information cannot be read', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ hostname: 'Ubuntu', wifi: { ip_addresses: [] } })
      .mockRejectedValueOnce(new Error('system.internal'))
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Ubuntu')

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('暂时无法获取完整设备信息，请重试。')
    expect(alert).toHaveClass('border-destructive/30')
  })

  it('keeps password changes local when confirmation does not match', async () => {
    const request = vi.fn().mockResolvedValue({ hostname: 'Ubuntu', wifi: { ip_addresses: [] } })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )
    await screen.findByText('Ubuntu')

    fireEvent.click(screen.getByRole('button', { name: '修改登录密码' }))
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'current-secret' } })
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'different' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    expect(await screen.findByText('两次输入的新密码不一致。')).toBeInTheDocument()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('renders each IP address on a wrapping line', async () => {
    const ipv4 = '192.0.2.78'
    const ipv6 = 'fe80::ead6:f85:4aef:3c7'
    const request = vi.fn().mockResolvedValue({
      hostname: 'Ubuntu',
      wifi: { ssid: new TextEncoder().encode('Office'), ip_addresses: [ipv4, ipv6] },
    })
    session.getProvisioningClient.mockReturnValue({ request })
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceStatus />} />
        </Routes>
      </MemoryRouter>,
    )

    expect((await screen.findByText(ipv4)).closest('span')).toHaveClass('break-all')
    expect(screen.getByText(ipv6).closest('span')).toHaveClass('break-all')
  })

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

    expect(session.preserveProvisioningSession).not.toHaveBeenCalled()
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
