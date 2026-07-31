import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProvisioningStore } from '@/services/provisioning-store'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const session = vi.hoisted(() => ({
  beginProvisioningSession: vi.fn(),
  canStartProvisioningOperation: vi.fn(() => true),
  clearProvisioningClient: vi.fn(),
  endConnectRoute: vi.fn(),
  getProvisioningClient: vi.fn(),
  getProvisioningDevice: vi.fn(),
  getProvisioningTransport: vi.fn(),
  preserveProvisioningSession: vi.fn(),
}))

vi.mock('@/features/provisioning/session', () => session)

import { DeviceConnect } from '@/pages/devices/connect'

function renderConnect(state: { passwordChanged?: boolean } = {}) {
  session.getProvisioningDevice.mockReturnValue({ connectionId: 'temp', name: 'Ubuntu 设备' })
  return render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/devices/connect',
          state,
        },
      ]}
    >
      <Routes>
        <Route path="/devices/connect" element={<DeviceConnect />} />
        <Route path="/devices/setup" element={<p>设备设置首页</p>} />
        <Route path="/devices/discover" element={<p>发现页</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  cleanup()
  session.beginProvisioningSession.mockReset()
  session.canStartProvisioningOperation.mockReset().mockReturnValue(true)
  session.clearProvisioningClient.mockReset()
  session.endConnectRoute.mockReset()
  session.getProvisioningClient.mockReset()
  session.getProvisioningDevice
    .mockReset()
    .mockReturnValue({ connectionId: 'temp', name: 'Ubuntu 设备' })
  session.getProvisioningTransport.mockReset()
  useProvisioningStore.getState().reset()
})

describe('DeviceConnect', () => {
  it('shows the Ubuntu summary returned by session.open and toggles password visibility', async () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue(null)
    session.beginProvisioningSession.mockImplementation(async () => {
      useProvisioningStore.getState().setConnection('ready')
      return {
        hostname: 'ubuntu-provisioned',
        vendor: 'Bee Computer',
        model: 'Mini UBT',
        os_name: 'Ubuntu',
        os_version: '26.04',
      }
    })
    renderConnect()

    expect(await screen.findAllByText('ubuntu-provisioned')).toHaveLength(2)
    expect(screen.getByText('Bee Computer')).toBeInTheDocument()
    expect(screen.getByText('Mini UBT')).toBeInTheDocument()
    expect(screen.getByText('Ubuntu 26.04')).toBeInTheDocument()

    const password = screen.getByLabelText('密码')
    expect(password).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: '显示密码' }))
    expect(password).toHaveAttribute('type', 'text')
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }))
    expect(password).toHaveAttribute('type', 'password')
  })

  it('shows the stored session.open summary when returning to the existing session', () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    useProvisioningStore.getState().setDeviceInfo({
      hostname: 'stored-host',
      vendor: 'Stored Vendor',
      model: 'Stored Model',
      os_name: 'Ubuntu',
      os_version: '26.04',
    })

    renderConnect()

    expect(screen.getAllByText('stored-host')).toHaveLength(2)
    expect(screen.getByText('Stored Vendor')).toBeInTheDocument()
    expect(screen.getByText('Stored Model')).toBeInTheDocument()
    expect(session.beginProvisioningSession).not.toHaveBeenCalled()
  })

  it('does not restore the old default after the user changes the device password', () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })

    renderConnect({ passwordChanged: true })

    expect(screen.getByLabelText('密码')).toHaveValue('')
    expect(screen.getByText('密码已修改，请使用新密码重新登录。')).toBeInTheDocument()
  })

  it('keeps credentials in the form and sends login only after admission', async () => {
    const request = vi.fn().mockResolvedValue({ username: 'ubuntu' })
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValueOnce(null).mockReturnValue({ request })
    session.beginProvisioningSession.mockImplementation(async () => {
      useProvisioningStore.getState().setConnection('ready')
      return { hostname: 'Ubuntu 设备' }
    })
    renderConnect()

    const username = screen.getByLabelText('用户名')
    const password = screen.getByLabelText('密码')
    expect(username).toHaveValue('ubuntu')
    expect(password).toHaveValue('ubuntu')
    expect(username).toHaveAttribute('autocomplete', 'off')
    expect(username).toHaveAttribute('autocapitalize', 'none')
    expect(password).toHaveAttribute('autocomplete', 'off')
    fireEvent.change(username, { target: { value: 'admin' } })
    fireEvent.change(password, { target: { value: 'private-password' } })

    await waitFor(() => expect(screen.getByRole('button', { name: '登录并继续' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '登录并继续' }))

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('auth.login', {
        username: 'admin',
        password: 'private-password',
      }),
    )
    await screen.findByText('设备设置首页')
  })

  it('does not expose a raw login failure that contains credentials', async () => {
    const secret = 'private-password'
    localStorage.clear()
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    const consoleError = vi.spyOn(console, 'error')
    const request = vi.fn().mockRejectedValue(new Error('password=private-password'))
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValueOnce(null).mockReturnValue({ request })
    session.beginProvisioningSession.mockImplementation(async () => {
      useProvisioningStore.getState().setConnection('ready')
      return { hostname: 'Ubuntu 设备' }
    })
    renderConnect()

    await waitFor(() => expect(screen.getByRole('button', { name: '登录并继续' })).toBeEnabled())
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: secret } })
    fireEvent.click(screen.getByRole('button', { name: '登录并继续' }))

    await screen.findByText('登录未完成，请重试。')
    expect(document.body.textContent).not.toContain(secret)
    expect(JSON.stringify(window.__APP_DIAGNOSTICS__?.getErrors() ?? [])).not.toContain(secret)
    expect(JSON.stringify(window.__APP_DIAGNOSTICS__?.getEventLog() ?? [])).not.toContain(secret)
    expect(
      Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
        .map((key) => (key ? localStorage.getItem(key) : ''))
        .join(''),
    ).not.toContain(secret)
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('gives a stable recovery action when pairing exceeds its admission budget', async () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue(null)
    session.beginProvisioningSession.mockRejectedValue(new Error('transport.pairing_required'))
    renderConnect()

    await screen.findByText('配对未完成，请在系统配对提示中确认后重新查找设备。')
    expect(document.body.textContent).not.toContain('transport.pairing_required')
  })

  it('terminates the session when the connection route is left for discovery', async () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    const view = renderConnect()

    view.unmount()

    expect(session.endConnectRoute).toHaveBeenCalledTimes(1)
  })

  it('starts admission once after the Strict Mode route probe', async () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue(null)
    session.beginProvisioningSession.mockResolvedValue({ hostname: 'Ubuntu 设备' })

    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/devices/connect']}>
          <Routes>
            <Route path="/devices/connect" element={<DeviceConnect />} />
            <Route path="/devices/discover" element={<p>发现页</p>} />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    )

    await waitFor(() => expect(session.beginProvisioningSession).toHaveBeenCalledTimes(1))
  })

  it('explicitly clears the session before returning to discovery', async () => {
    session.getProvisioningTransport.mockReturnValue({})
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    renderConnect()

    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    expect(session.clearProvisioningClient).toHaveBeenCalledTimes(1)
    await screen.findByText('发现页')
  })
})
