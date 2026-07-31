import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceSystemInfo } from '@/pages/devices/status'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  canStartProvisioningOperation: vi.fn(() => true),
  clearProvisioningClient: vi.fn(),
  getProvisioningClient: vi.fn(),
}))
const clipboard = vi.hoisted(() => ({
  copy: vi.fn().mockResolvedValue(true),
  copied: false,
}))

vi.mock('@/features/provisioning/session', () => session)
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => clipboard,
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

afterEach(() => {
  session.canStartProvisioningOperation.mockReset().mockReturnValue(true)
  session.clearProvisioningClient.mockReset()
  session.getProvisioningClient.mockReset()
  clipboard.copy.mockReset().mockResolvedValue(true)
  clipboard.copied = false
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  useProvisioningStore.getState().reset()
  useProvisioningStore.getState().setForeground(true)
})

function renderSystemInfo() {
  return render(
    <MemoryRouter initialEntries={['/devices/system-info']}>
      <Routes>
        <Route path="/devices/system-info" element={<DeviceSystemInfo />} />
        <Route path="/devices/setup" element={<p>设备设置首页</p>} />
        <Route path="/devices/discover" element={<p>发现页</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('DeviceSystemInfo', () => {
  it('is available before Wi-Fi and fetches complete information only when requested', async () => {
    const request = vi.fn().mockResolvedValue({
      schema_version: 1,
      device: { vendor: 'Bee Computer', model: 'Mini UBT', bios_version: '1.2.3' },
      system: { os_name: 'Ubuntu', os_version: '26.04', kernel: '6.17.0-generic' },
      cpu: { model: 'Example CPU', logical_cores: 8 },
      memory: { total_bytes: 17179869184 },
      access: { ssh: 'active' },
    })
    session.getProvisioningClient.mockReturnValue({ request })
    useProvisioningStore.getState().setDeviceInfo({
      hostname: 'ubuntu-provisioned',
      vendor: 'Bee Computer',
      model: 'Mini UBT',
      os_name: 'Ubuntu',
      os_version: '26.04',
    })
    renderSystemInfo()

    expect(screen.getByRole('heading', { name: '设备信息' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'ubuntu-provisioned' })).toBeInTheDocument()
    expect(screen.getByText('Mini UBT · Bee Computer · Ubuntu 26.04')).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))

    await waitFor(() => expect(request).toHaveBeenCalledWith('device.system_info', {}))
    for (const value of ['1.2.3', '6.17.0-generic', 'Example CPU', '8', '16 GB', 'active']) {
      expect(screen.getAllByText(value).length).toBeGreaterThan(0)
    }
  })

  it('copies the complete raw response as readable JSON', async () => {
    const result = {
      schema_version: 1,
      network: { primary: { ssid: new Uint8Array([79, 102, 102, 105, 99, 101]) } },
    }
    session.getProvisioningClient.mockReturnValue({ request: vi.fn().mockResolvedValue(result) })
    renderSystemInfo()

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))
    const copyButton = await screen.findByRole('button', { name: '复制原始 JSON' })
    fireEvent.click(copyButton)

    await waitFor(() =>
      expect(clipboard.copy).toHaveBeenCalledWith(
        JSON.stringify(
          {
            schema_version: 1,
            network: { primary: { ssid: [79, 102, 102, 105, 99, 101] } },
          },
          null,
          2,
        ),
      ),
    )
    expect(toast.success).toHaveBeenCalledWith('设备信息 JSON 已复制')
  })

  it('does not show success feedback when copying fails', async () => {
    clipboard.copy.mockResolvedValue(false)
    session.getProvisioningClient.mockReturnValue({
      request: vi.fn().mockResolvedValue({ schema_version: 1 }),
    })
    renderSystemInfo()

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))
    fireEvent.click(await screen.findByRole('button', { name: '复制原始 JSON' }))

    await waitFor(() => expect(clipboard.copy).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('keeps the page and information body shrinkable so complete details can scroll', () => {
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    renderSystemInfo()

    const fetchButton = screen.getByRole('button', { name: '获取完整设备信息' })
    const scrollBody = fetchButton.parentElement
    const page = scrollBody?.parentElement

    expect(page).toHaveClass('min-h-0')
    expect(scrollBody).toHaveClass('min-h-0', 'overflow-y-auto')
  })

  it('returns to setup without closing the authenticated BLE session', () => {
    session.getProvisioningClient.mockReturnValue({ request: vi.fn() })
    renderSystemInfo()

    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    expect(session.clearProvisioningClient).not.toHaveBeenCalled()
    expect(screen.getByText('设备设置首页')).toBeInTheDocument()
  })

  it('shows a retryable error and returns to discovery after a real disconnect', async () => {
    const request = vi.fn().mockRejectedValue(new Error('system.internal'))
    session.getProvisioningClient.mockReturnValue({ request })
    renderSystemInfo()

    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法获取完整设备信息，请重试。')

    act(() => useProvisioningStore.getState().setConnection('disconnected'))
    await screen.findByText('发现页')
  })

  it('does not expose raw device errors and blocks duplicate requests while loading', async () => {
    let rejectRequest: ((error: Error) => void) | undefined
    const request = vi.fn().mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRequest = reject
      }),
    )
    session.getProvisioningClient.mockReturnValue({ request })
    renderSystemInfo()

    const button = screen.getByRole('button', { name: '获取完整设备信息' })
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: '获取完整设备信息' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '获取完整设备信息' }))
    expect(request).toHaveBeenCalledTimes(1)

    rejectRequest?.(new Error('system.internal payload=private-value'))
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法获取完整设备信息，请重试。')
    expect(document.body.textContent).not.toContain('private-value')
  })
})
