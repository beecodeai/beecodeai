import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceSecurity } from '@/pages/devices/status'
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

function renderSecurity() {
  return render(
    <MemoryRouter initialEntries={['/devices/security']}>
      <Routes>
        <Route path="/devices/security" element={<DeviceSecurity />} />
        <Route path="/devices/setup" element={<p>设备设置首页</p>} />
        <Route path="/devices/connect" element={<p>使用新密码重新登录</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('DeviceSecurity', () => {
  it('changes the password directly after BLE login and returns to login', async () => {
    const request = vi.fn().mockResolvedValue({ changed: true })
    session.getProvisioningClient.mockReturnValue({ request })
    renderSecurity()

    expect(request).not.toHaveBeenCalled()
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
    await screen.findByText('使用新密码重新登录')
    expect(document.body.textContent).not.toContain('current-secret')
    expect(document.body.textContent).not.toContain('new-secret')
  })

  it('keeps validation local and supports password visibility controls', async () => {
    const request = vi.fn()
    session.getProvisioningClient.mockReturnValue({ request })
    renderSecurity()

    const currentPassword = screen.getByLabelText('当前密码')
    fireEvent.change(currentPassword, { target: { value: 'current-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '显示当前密码' }))
    expect(currentPassword).toHaveAttribute('type', 'text')

    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'different' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    expect(await screen.findByText('两次输入的新密码不一致。')).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
  })

  it('returns to setup without closing the BLE session', () => {
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    renderSecurity()

    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    expect(session.clearProvisioningClient).not.toHaveBeenCalled()
    expect(screen.getByText('设备设置首页')).toBeInTheDocument()
  })

  it.each([
    ['auth.failed', '当前密码不正确。'],
    ['auth.password_rejected', '设备未接受新密码，请更换后重试。'],
    ['auth.required', '登录已失效，请重新登录后再修改。'],
  ])('maps %s to a stable message and clears both secrets', async (code, message) => {
    const request = vi.fn().mockRejectedValue(new Error(code))
    session.getProvisioningClient.mockReturnValue({ request })
    renderSecurity()

    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'current-secret' } })
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.getByLabelText('当前密码')).toHaveValue('')
    expect(screen.getByLabelText('新密码')).toHaveValue('')
    expect(document.body.textContent).not.toContain('current-secret')
    expect(document.body.textContent).not.toContain('new-secret')
  })

  it('does not render an unrecognized raw password-change error', async () => {
    const request = vi.fn().mockRejectedValue(new Error('payload=current-secret stack=private'))
    session.getProvisioningClient.mockReturnValue({ request })
    renderSecurity()

    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'current-secret' } })
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    expect(await screen.findByText('密码修改未完成，请重试。')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('payload=')
    expect(document.body.textContent).not.toContain('private')
  })

  it('keeps navigation and submission disabled while changing the password', async () => {
    const request = vi.fn().mockReturnValue(new Promise(() => undefined))
    session.getProvisioningClient.mockReturnValue({ request })
    renderSecurity()

    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'current-secret' } })
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }))

    await waitFor(() => expect(screen.getByRole('button', { name: '正在修改…' })).toBeDisabled())
    expect(screen.getByRole('button', { name: '返回' })).toBeDisabled()
  })
})
