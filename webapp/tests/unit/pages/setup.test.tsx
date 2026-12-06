import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  normalizeServerUrl: vi.fn(),
  isTauri: vi.fn(),
  saveConfig: vi.fn(),
  tauriInvoke: vi.fn(),
  hasLocalRuntime: vi.fn(),
  connectDaemon: vi.fn(),
}))

vi.mock('@/services/server-url', () => ({
  getServerUrl: mocks.getServerUrl,
  normalizeServerUrl: mocks.normalizeServerUrl,
}))
vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    saveConfig: mocks.saveConfig,
    localServerStatus: () => mocks.tauriInvoke('local_server_status'),
  },
}))
vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: mocks.tauriInvoke }))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: mocks.hasLocalRuntime,
  localRuntime: { connectDaemon: mocks.connectDaemon },
}))

import { SetupScreen } from '@/pages/setup'
import { ServerAddressError } from '@/services/connect-error'

function renderSetup(
  props: {
    onConnect?: () => Promise<void>
    onCancel?: () => void
    initialMode?: 'entry' | 'connect'
    initialConnectTab?: 'user' | 'daemon'
    daemonOnly?: boolean
    readOnly?: boolean
    onBack?: () => void
  } = {},
) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <SetupScreen
              onConnect={props.onConnect ?? vi.fn().mockResolvedValue(undefined)}
              onCancel={props.onCancel}
              initialMode={props.initialMode}
              initialConnectTab={props.initialConnectTab}
              daemonOnly={props.daemonOnly}
              readOnly={props.readOnly}
              onBack={props.onBack}
            />
          }
        />
        <Route path="/local" element={<div>本机页</div>} />
        <Route path="/desktop" element={<div>控制面板</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('SetupScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getServerUrl.mockReturnValue(null)
    mocks.normalizeServerUrl.mockImplementation((value: string) => value.trim().replace(/\/$/, ''))
    mocks.isTauri.mockReturnValue(true)
    mocks.hasLocalRuntime.mockReturnValue(false)
    mocks.saveConfig.mockResolvedValue('ok')
    mocks.connectDaemon.mockResolvedValue(undefined)
    mocks.tauriInvoke.mockResolvedValue({ installed: false })
  })

  it('shows entry choices on desktop first launch', async () => {
    renderSetup()

    expect(screen.getByRole('heading', { name: '开始使用' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /在本机创建服务器/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /连接已有服务器/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument()
  })

  it('offers the help center from the desktop first-run entry', () => {
    renderSetup()

    expect(screen.getByRole('link', { name: '遇到问题？帮助中心' })).toHaveAttribute(
      'href',
      '/help',
    )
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

  it('enters daemon-only connect mode without a tab bar', async () => {
    const onBack = vi.fn()
    renderSetup({
      initialMode: 'connect',
      initialConnectTab: 'daemon',
      daemonOnly: true,
      onBack,
    })

    expect(screen.getByRole('heading', { name: '连接艺爪编程服务器' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '登录用户' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('配置码')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('asks a read-only account to get the code from an admin', async () => {
    renderSetup({
      initialMode: 'connect',
      initialConnectTab: 'daemon',
      daemonOnly: true,
      readOnly: true,
    })

    expect(screen.getByText('请向管理员索取配置码。')).toBeInTheDocument()
    expect(
      screen.queryByText('在服务器的「我的 → 电脑」里打开这台电脑，复制配置码。'),
    ).not.toBeInTheDocument()
  })

  it('shows both connect tabs when not logged in', async () => {
    renderSetup({ initialMode: 'connect', initialConnectTab: 'daemon' })

    expect(screen.getByRole('tab', { name: '登录用户' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '仅配置接入器' })).toBeInTheDocument()
    expect(screen.getByLabelText('配置码')).toBeInTheDocument()
  })

  it('goes straight to connect on standard mobile', () => {
    mocks.isTauri.mockReturnValue(false)
    renderSetup()

    expect(screen.getByRole('heading', { name: '连接艺爪编程服务器' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '仅配置接入器' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('服务器地址')).toHaveValue('')
    expect(mocks.tauriInvoke).not.toHaveBeenCalled()
  })

  it('submits the address through onConnect and goes to the next step', async () => {
    const onConnect = vi.fn().mockResolvedValue(undefined)
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('服务器地址'), {
      target: { value: ' https://next.example.test/ ' },
    })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

    await waitFor(() => expect(onConnect).toHaveBeenCalledWith('https://next.example.test'))
    // 连接页只负责连服务器：账号和密码不在这里出现。
    expect(screen.queryByLabelText('用户名或邮箱')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('密码')).not.toBeInTheDocument()
  })

  it('shows connect errors and does not complete', async () => {
    const onConnect = vi.fn().mockRejectedValue(new Error('Server unavailable'))
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('服务器地址'), {
      target: { value: 'https://next.example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
  })

  it('shows address failures under the address field', async () => {
    const onConnect = vi.fn().mockRejectedValue(new ServerAddressError('连不上服务器'))
    renderSetup({ onConnect })
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.change(screen.getByLabelText('服务器地址'), {
      target: { value: 'https://next.example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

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
    const code = 'beecodeai_abc'
    renderSetup()
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.click(screen.getByRole('tab', { name: '仅配置接入器' }))
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: code } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalledWith(code))
  })

  it('shows a Chinese conclusion and copyable detail when the config code fails', async () => {
    mocks.saveConfig.mockRejectedValue(
      'code: OperationFailed\nmessage: ComputerDeleted: 电脑已删除',
    )
    renderSetup()
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.click(screen.getByRole('tab', { name: '仅配置接入器' }))
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: 'beecodeai_abc' } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

    expect(await screen.findByText('接入失败。')).toBeInTheDocument()
    expect(screen.getByText(/ComputerDeleted/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument()
  })

  it('shows the daemon tab on mobile server builds and routes to the local page', async () => {
    mocks.isTauri.mockReturnValue(false)
    mocks.hasLocalRuntime.mockReturnValue(true)
    const code = 'beecodeai_abc'
    renderSetup()

    expect(await screen.findByRole('button', { name: /在本机创建服务器/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /连接已有服务器/ }))
    fireEvent.click(screen.getByRole('tab', { name: '仅配置接入器' }))
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: code } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))

    // 手机端接入器走 Capacitor 插件，不依赖桌面控制面。
    await waitFor(() => expect(mocks.connectDaemon).toHaveBeenCalledWith(code))
    expect(mocks.saveConfig).not.toHaveBeenCalled()
    expect(await screen.findByText('本机页')).toBeInTheDocument()
  })
})
