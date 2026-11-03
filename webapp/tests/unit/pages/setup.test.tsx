import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  normalizeServerUrl: vi.fn(),
  isTauri: vi.fn(),
  saveConfig: vi.fn(),
  tauriInvoke: vi.fn(),
}))

vi.mock('@/services/server-url', () => ({
  getServerUrl: mocks.getServerUrl,
  normalizeServerUrl: mocks.normalizeServerUrl,
}))
vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    saveConfig: mocks.saveConfig,
    localServerStatus: () => mocks.tauriInvoke(`local_server_status`),
  },
}))
vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: mocks.tauriInvoke }))

import { SetupScreen } from '@/pages/setup'
import { ServerAddressError } from '@/services/connect-error'

function renderSetup(props: { onConnect?: () => Promise<void>; onCancel?: () => void } = {}) {
  return render(
    <MemoryRouter>
      <SetupScreen
        onConnect={props.onConnect ?? vi.fn().mockResolvedValue(undefined)}
        onCancel={props.onCancel}
      />
    </MemoryRouter>,
  )
}

describe('SetupScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getServerUrl.mockReturnValue(null)
    mocks.normalizeServerUrl.mockImplementation((value: string) => value.trim().replace(/\/$/, ''))
    mocks.isTauri.mockReturnValue(true)
    mocks.saveConfig.mockResolvedValue('ok')
    mocks.tauriInvoke.mockResolvedValue({ installed: false })
  })

  it('shows entry choices on desktop first launch', async () => {
    renderSetup()

    expect(screen.getByRole('heading', { name: '连接艺爪编程服务器' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /在本机创建服务器/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /连接已有服务器/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument()
  })

  it('hides local create when the desktop build has no local server command', async () => {
    mocks.tauriInvoke.mockRejectedValue('Command local_server_status not found')
    renderSetup()

    await waitFor(() => expect(mocks.tauriInvoke).toHaveBeenCalledWith('local_server_status'))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /在本机创建服务器/ })).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: /连接已有服务器/ })).toBeInTheDocument()
  })

  it('shows local create when the command exists but detection fails', async () => {
    mocks.tauriInvoke.mockRejectedValue('WSL 未安装')
    renderSetup()

    expect(await screen.findByRole('button', { name: /在本机创建服务器/ })).toBeInTheDocument()
  })

  it('goes straight to connect on standard mobile', () => {
    mocks.isTauri.mockReturnValue(false)
    renderSetup()

    expect(screen.getByRole('heading', { name: '连接已有服务器' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '仅配置电脑守护进程' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('服务器地址')).toHaveValue('')
    expect(mocks.tauriInvoke).not.toHaveBeenCalled()
  })

  it('submits address and account through onConnect', async () => {
    const onConnect = vi.fn().mockResolvedValue(undefined)
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('服务器地址'), {
      target: { value: ' https://next.example.test/ ' },
    })
    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'admin@example.test' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() =>
      expect(onConnect).toHaveBeenCalledWith(
        'https://next.example.test',
        'admin@example.test',
        'secret',
      ),
    )
  })

  it('does not require account fields before the Server is known', async () => {
    const onConnect = vi.fn().mockResolvedValue(undefined)
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('服务器地址'), {
      target: { value: 'https://next.example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://next.example.test', '', ''))
  })

  it('shows connect errors and does not complete', async () => {
    const onConnect = vi.fn().mockRejectedValue(new Error('Server unavailable'))
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'admin@example.test' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
  })

  it('shows address failures under the address field', async () => {
    const onConnect = vi.fn().mockRejectedValue(new ServerAddressError('连不上服务器'))
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'admin@example.test' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('连不上服务器')
    expect(screen.getByLabelText('服务器地址')).toHaveAttribute('aria-invalid', 'true')
  })

  it('keeps one return action while switching and returns to the previous screen', () => {
    mocks.getServerUrl.mockReturnValue('https://server.example.test')
    const onCancel = vi.fn()
    renderSetup({ onCancel })

    expect(screen.getByRole('heading', { name: '更换服务器' })).toBeInTheDocument()
    expect(screen.getByLabelText('服务器地址')).toHaveValue('https://server.example.test')
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('configures the daemon from a config code', async () => {
    const code =
      'beecodeai_' +
      Buffer.from(JSON.stringify({ serverUrl: 'https://next.example.test' })).toString('base64url')
    renderSetup()
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.click(screen.getByRole('tab', { name: '仅配置电脑守护进程' }))
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: code } })
    fireEvent.click(screen.getByRole('button', { name: '连接' }))

    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalledWith(code))
  })
})
