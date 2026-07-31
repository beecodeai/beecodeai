import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROVISIONING_ERROR } from '@/features/provisioning/errors'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  connectProvisioningWifi: vi.fn(),
  getProvisioningClient: vi.fn(),
}))

vi.mock('@/features/provisioning/session', () => session)

import { DeviceNetwork, wifiErrorMessage } from '@/pages/devices/network'

function renderNetwork() {
  return render(
    <MemoryRouter initialEntries={['/devices/network']}>
      <Routes>
        <Route path="/devices/network" element={<DeviceNetwork />} />
        <Route path="/devices/setup" element={<p>设备设置首页</p>} />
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
  it.each([
    [PROVISIONING_ERROR.controlBusy, '设备正在处理另一项设置，请稍后重试。'],
    [PROVISIONING_ERROR.authRequired, '登录已失效，请重新查找并登录。'],
    [PROVISIONING_ERROR.wifiUnavailable, '设备当前无法使用无线网络，请稍后重试。'],
    [PROVISIONING_ERROR.wifiNotFound, '未找到该网络，请重新查找后选择。'],
    [PROVISIONING_ERROR.wifiAuthenticationFailed, '网络密码不正确，请重新输入。'],
    [PROVISIONING_ERROR.wifiActivationFailed, '设备无法连接此网络，请检查网络和密码后重试。'],
    [PROVISIONING_ERROR.wifiActivationTimeout, '连接网络超时，请检查网络后重试。'],
    [PROVISIONING_ERROR.wifiNoDefaultRoute, '设备尚未获得网络连接，请检查现场网络后重试。'],
    [PROVISIONING_ERROR.networkManagerRestarted, '设备正在恢复无线网络服务，请稍后重试。'],
    [PROVISIONING_ERROR.systemInternal, '设备暂时无法完成设置，请稍后重试。'],
    [PROVISIONING_ERROR.transportDisconnected, '连接已中断，请重新查找并登录。'],
    [PROVISIONING_ERROR.transportTimeout, '连接未确认完成，请重新查找并登录。'],
  ])('maps %s to a recovery message', (code, message) => {
    expect(wifiErrorMessage(code)).toBe(message)
  })

  it('does not allow another scan or Wi-Fi connection while scanning is pending', async () => {
    const request = vi.fn().mockReturnValue(new Promise(() => undefined))
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()
    await waitFor(() => expect(request).toHaveBeenCalledWith('wifi.scan', {}))

    expect(screen.queryByRole('button', { name: '重新搜索网络' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '连接网络' })).toBeDisabled()
  })

  it('places network refresh inside the Wi-Fi bottom sheet instead of the page', async () => {
    const request = vi.fn().mockResolvedValue({
      access_points: [
        { ssid: new TextEncoder().encode('Office'), security: 'wpa2_personal', signal_percent: 70 },
      ],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    const selector = await screen.findByRole('button', { name: '选择 Wi-Fi 网络' })
    expect(screen.queryByRole('button', { name: '重新搜索网络' })).not.toBeInTheDocument()

    fireEvent.click(selector)
    fireEvent.click(screen.getByRole('button', { name: '重新搜索网络' }))

    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('dialog', { name: '选择 Wi-Fi 网络' })).toBeInTheDocument()
  })

  it('can reopen the Wi-Fi sheet and rescan after an empty result', async () => {
    const request = vi.fn().mockResolvedValue({ access_points: [] })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await screen.findByText('未找到可用网络，请稍后重试。')
    fireEvent.click(screen.getByRole('button', { name: '选择 Wi-Fi 网络' }))

    expect(screen.getByText('暂未找到网络，请重新搜索。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新搜索网络' }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  })

  it('keeps the selected SSID across refresh when the network is still present', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        access_points: [
          {
            ssid: new TextEncoder().encode('Office'),
            security: 'wpa2_personal',
            signal_percent: 70,
          },
        ],
      })
      .mockResolvedValueOnce({
        access_points: [
          {
            ssid: new TextEncoder().encode('Office'),
            security: 'wpa2_personal',
            signal_percent: 65,
          },
        ],
      })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    fireEvent.click(await screen.findByRole('button', { name: '选择 Wi-Fi 网络' }))
    fireEvent.click(screen.getByRole('button', { name: /Office，WPA2/ }))
    fireEvent.click(screen.getByRole('button', { name: /已选择 Office/, hidden: true }))
    fireEvent.click(screen.getByRole('button', { name: '重新搜索网络' }))

    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: /Office，WPA2 个人，信号 65%/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '连接网络', hidden: true })).toBeEnabled()
  })

  it('clears the selected SSID after refresh when the network disappeared', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        access_points: [
          {
            ssid: new TextEncoder().encode('Office'),
            security: 'wpa2_personal',
            signal_percent: 70,
          },
        ],
      })
      .mockResolvedValueOnce({ access_points: [] })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    fireEvent.click(await screen.findByRole('button', { name: '选择 Wi-Fi 网络' }))
    fireEvent.click(screen.getByRole('button', { name: /Office，WPA2/ }))
    fireEvent.click(screen.getByRole('button', { name: /已选择 Office/, hidden: true }))
    fireEvent.click(screen.getByRole('button', { name: '重新搜索网络' }))

    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(screen.getByText('暂未找到网络，请重新搜索。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '连接网络', hidden: true })).toBeDisabled()
  })

  it('does not start a second Wi-Fi scan merely because the app returns to foreground', async () => {
    const ssid = new Uint8Array([0x41])
    const request = vi.fn().mockResolvedValue({
      access_points: [{ ssid, security: 'wpa2', signal_percent: 70 }],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await waitFor(() => expect(request).toHaveBeenCalledWith('wifi.scan', {}))
    await screen.findByText('选择要连接的网络。')
    await act(async () => useProvisioningStore.getState().setForeground(false))
    await screen.findByText('请回到应用后继续设置。')
    await act(async () => useProvisioningStore.getState().setForeground(true))

    await screen.findByText('选择要连接的网络。')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('submits only the selected SSID bytes and typed passphrase', async () => {
    const ssid = new Uint8Array([0xff, 0x41])
    const request = vi.fn().mockResolvedValue({
      access_points: [{ ssid, security: 'owe', signal_percent: 70 }],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    await screen.findByRole('button', { name: '选择 Wi-Fi 网络' })
    fireEvent.click(screen.getByRole('button', { name: '选择 Wi-Fi 网络' }))
    fireEvent.click(screen.getByRole('button', { name: /名称无法显示/ }))
    fireEvent.change(screen.getByPlaceholderText('网络密码（开放网络可留空）'), {
      target: { value: 'only-in-memory' },
    })
    fireEvent.click(screen.getByRole('button', { name: '连接网络', hidden: true }))

    expect(session.connectProvisioningWifi).toHaveBeenCalledWith(ssid, 'only-in-memory')
    expect(screen.getByPlaceholderText('网络密码（开放网络可留空）')).toHaveValue('')
  })

  it('selects a network from a bottom sheet with readable security details', async () => {
    const ssid = new TextEncoder().encode('Office Wi-Fi')
    const request = vi.fn().mockResolvedValue({
      access_points: [{ ssid, security: 'wpa2_personal', signal_percent: 70 }],
    })
    session.getProvisioningClient.mockReturnValue({ request })
    renderNetwork()

    const selector = await screen.findByRole('button', { name: '选择 Wi-Fi 网络' })
    expect(screen.queryByRole('button', { name: /Office Wi-Fi，WPA2/ })).not.toBeInTheDocument()

    fireEvent.click(selector)
    expect(screen.getByRole('dialog', { name: '选择 Wi-Fi 网络' })).toBeInTheDocument()
    const network = screen.getByRole('button', {
      name: 'Office Wi-Fi，WPA2 个人，信号 70%',
    })
    expect(document.body.textContent).not.toContain('wpa2_personal')

    fireEvent.click(network)

    expect(screen.getByRole('dialog', { hidden: true })).toHaveAttribute('data-state', 'closed')
    expect(
      screen.getByRole('button', { name: /已选择 Office Wi-Fi/, hidden: true }),
    ).toBeInTheDocument()
    expect(
      screen.getByText('WPA2 个人 · 信号 70%', { selector: '[aria-hidden="true"] *' }),
    ).toBeInTheDocument()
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

    await screen.findByRole('button', { name: '选择 Wi-Fi 网络' })
    fireEvent.click(screen.getByRole('button', { name: '选择 Wi-Fi 网络' }))
    fireEvent.click(screen.getByRole('button', { name: /A/ }))
    fireEvent.click(screen.getByRole('button', { name: '连接网络', hidden: true }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '正在连接…', hidden: true })).toBeDisabled(),
    )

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

    const error = await screen.findByRole('alert')
    expect(error).toHaveTextContent('网络密码不正确，请重新输入。')
    expect(error).toHaveClass('border-destructive/30')
  })

  it('returns to the setup home after Wi-Fi connects successfully', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ access_points: [] }),
    })
    renderNetwork()
    await screen.findByText('未找到可用网络，请稍后重试。')

    act(() =>
      useProvisioningStore.getState().setPendingWifiResult({ status: 'connected', code: null }),
    )

    await screen.findByText('设备设置首页')
  })

  it('uses the shared back navigation and preserves the authenticated session', async () => {
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ access_points: [] }),
    })
    renderNetwork()
    await screen.findByText('未找到可用网络，请稍后重试。')

    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    await screen.findByText('设备设置首页')
  })
})
