import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPanel } from '@/pages/desktop/control-panel'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  desktopSettings: vi.fn(),
  setKeepAwake: vi.fn(),
  setRunAsAdmin: vi.fn(),
  startDaemon: vi.fn(),
  stopDaemon: vi.fn(),
  restartDaemon: vi.fn(),
  localServerStatus: vi.fn(),
  localServerInstall: vi.fn(),
  localServerStop: vi.fn(),
  localServerStart: vi.fn(),
  sharingStatus: vi.fn(),
  enableSharing: vi.fn(),
  disableSharing: vi.fn(),
  ensureLocalComputerAccess: vi.fn(),
  leaveServer: vi.fn(),
  handleSetupComplete: vi.fn(),
  serverUrl: { value: 'http://192.168.1.20:9630' as string | null },
}))

vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({
    leaveServer: mocks.leaveServer,
    handleSetupComplete: mocks.handleSetupComplete,
  }),
}))
vi.mock('@/services/server-url', () => ({ getServerUrl: () => mocks.serverUrl.value }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    desktopSettings: mocks.desktopSettings,
    setKeepAwake: mocks.setKeepAwake,
    setRunAsAdmin: mocks.setRunAsAdmin,
    startDaemon: mocks.startDaemon,
    stopDaemon: mocks.stopDaemon,
    restartDaemon: mocks.restartDaemon,
    localServerStatus: mocks.localServerStatus,
    localServerInstall: mocks.localServerInstall,
    localServerStop: mocks.localServerStop,
    localServerStart: mocks.localServerStart,
    sharingStatus: mocks.sharingStatus,
    enableSharing: mocks.enableSharing,
    disableSharing: mocks.disableSharing,
  },
}))
vi.mock('@/services/local-computer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/local-computer')>()
  return { ...actual, ensureLocalComputerAccess: mocks.ensureLocalComputerAccess }
})

function renderPanel() {
  return render(
    <MemoryRouter>
      <ControlPanel />
    </MemoryRouter>,
  )
}

const localServer = {
  ready: true,
  guidance: '',
  wsl: null,
  docker: { found: true, running: true, compose: true, detail: '' },
  installed: true,
  running: true,
  initialized: true,
  serverBuildId: '20261122120000-server',
  searchState: 'normal' as const,
  publicUrl: 'http://192.168.1.20:9630',
  localOnly: false,
  bootstrapCode: null,
  deployment: 'dev',
  error: null,
}

const localStatus = {
  configured: false,
  server_url: null,
  computer_id: null,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  register_state: null,
  startup_error: null,
  elevated: null,
  daemon_build_id: null,
}

const remoteStatus = {
  configured: true,
  server_url: 'http://192.168.1.20:9630',
  computer_id: 12,
  output: JSON.stringify({ health: true, taskState: 'Running' }),
  register_state: 'registered',
  startup_error: null,
  elevated: false,
  daemon_build_id: '20261122101500-daemon',
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.serverUrl.value = 'http://192.168.1.20:9630'
  mocks.status.mockResolvedValue(localStatus)
  mocks.localServerStatus.mockResolvedValue(localServer)
  mocks.desktopSettings.mockResolvedValue({
    supported: true,
    keepAwake: true,
    runAsAdmin: false,
    canRunAsAdmin: true,
  })
  mocks.sharingStatus.mockResolvedValue({
    visible: false,
    enabled: false,
    state: 'off',
    lanUrl: null,
  })
  mocks.localServerInstall.mockResolvedValue(localServer)
  mocks.localServerStart.mockResolvedValue(localServer)
  mocks.localServerStop.mockResolvedValue({ ...localServer, running: false })
})

describe('ControlPanel local mode', () => {
  it('shows the local service rows and stops both sides', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: true, computer_id: 12 })
    renderPanel()
    expect(await screen.findByRole('heading', { name: '本机服务' })).toBeInTheDocument()
    expect(screen.getByText('数据库')).toBeInTheDocument()
    expect(screen.getByText('搜索')).toBeInTheDocument()
    expect(screen.getByText('守护进程')).toBeInTheDocument()
    expect(screen.getByText('20261122120000-server')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止服务' }))
    await waitFor(() => expect(mocks.stopDaemon).toHaveBeenCalledOnce())
    await waitFor(() => expect(mocks.localServerStop).toHaveBeenCalledOnce())
  })

  it('shows daemon disconnected while the tunnel is retrying', async () => {
    // 守护进程进程健康（health true）但隧道在重连时，本机页也不能显示「已连接」。
    mocks.status.mockResolvedValue({
      ...localStatus,
      configured: true,
      computer_id: 12,
      output: JSON.stringify({ health: true, taskState: 'Running' }),
      register_state: 'retrying',
    })
    renderPanel()
    expect(await screen.findByText('未连接')).toBeInTheDocument()
    expect(screen.queryByText('已连接')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新连接' })).toBeInTheDocument()
  })

  it('installs and enters business when there is no server address', async () => {
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
    })
    mocks.localServerInstall.mockResolvedValue({
      ...localServer,
      bootstrapCode: '12345678',
      publicUrl: 'http://192.168.1.20:9630',
    })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '安装并启动' }))
    await waitFor(() =>
      expect(mocks.handleSetupComplete).toHaveBeenCalledWith(
        'http://192.168.1.20:9630',
        '12345678',
      ),
    )
  })

  it('treats a localhost business URL as local when the public URL is a LAN IP', async () => {
    mocks.serverUrl.value = 'http://localhost:9630'
    mocks.status.mockResolvedValue({
      ...localStatus,
      configured: true,
      server_url: 'http://localhost:9630',
      computer_id: 12,
    })
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      publicUrl: 'http://192.168.1.23:9630',
    })
    renderPanel()
    expect(await screen.findByRole('heading', { name: '本机服务' })).toBeInTheDocument()
    expect(screen.queryByText('已接入服务器')).not.toBeInTheDocument()
  })

  it('shows the admin hint when the account cannot elevate', async () => {
    mocks.desktopSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: false,
      canRunAsAdmin: false,
    })
    renderPanel()
    expect(await screen.findByText('需要管理员账号才能开启。')).toBeInTheDocument()
  })

  it('opens the leave drawer and calls leaveServer', async () => {
    mocks.leaveServer.mockResolvedValue(undefined)
    renderPanel()
    fireEvent.click(await screen.findByText('离开当前服务器'))
    expect(await screen.findByText('离开当前服务器？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '离开当前服务器' }))
    await waitFor(() => expect(mocks.leaveServer).toHaveBeenCalledOnce())
  })
})

describe('ControlPanel remote mode', () => {
  beforeEach(() => {
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      publicUrl: 'http://localhost:19630',
    })
    mocks.status.mockResolvedValue(remoteStatus)
  })

  it('shows the connected card without local server install', async () => {
    renderPanel()
    expect(await screen.findByText('已接入服务器')).toBeInTheDocument()
    expect(screen.getByText('服务器可以给这台电脑派任务。')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '本机服务' })).not.toBeInTheDocument()
    expect(screen.queryByText('一键安装')).not.toBeInTheDocument()
    expect(screen.getByText('20261122101500-daemon')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(mocks.stopDaemon).toHaveBeenCalledOnce())
  })

  it('shows only leave for a removed computer', async () => {
    mocks.status.mockResolvedValue({ ...remoteStatus, register_state: 'deleted' })
    renderPanel()
    expect(await screen.findByText('这台电脑已被移除')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新配置' })).not.toBeInTheDocument()
    expect(screen.getByText('离开当前服务器')).toBeInTheDocument()
  })

  it('shows an expired code with no runtime action', async () => {
    mocks.status.mockResolvedValue({ ...remoteStatus, register_state: 'blocked' })
    renderPanel()
    expect(await screen.findByText('配置码已失效')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
  })

  it('shows connecting with a stop action', async () => {
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      output: JSON.stringify({ health: false, taskState: 'Running' }),
      register_state: 'retrying',
    })
    renderPanel()
    expect(await screen.findByText('正在连接服务器')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
  })

  it('shows connecting while the daemon is health but the tunnel is retrying', async () => {
    // 真实守护进程在服务器断开时 status 仍是 ok（进程健康），health 为 true；
    // 这时不能显示「已接入服务器」。
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      output: JSON.stringify({ health: true, taskState: 'Running' }),
      register_state: 'retrying',
    })
    renderPanel()
    expect(await screen.findByText('正在连接服务器')).toBeInTheDocument()
    expect(screen.queryByText('已接入服务器')).not.toBeInTheDocument()
  })

  it('shows stopped with a start action', async () => {
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      output: JSON.stringify({ health: false, taskState: 'Ready' }),
      register_state: 'registered',
    })
    renderPanel()
    expect(await screen.findByText('接入已停止')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动' })).toBeInTheDocument()
  })

  it('points to the dedicated connect page when unconfigured', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: false, server_url: null })
    renderPanel()
    expect(await screen.findByText('还没有接入服务器')).toBeInTheDocument()
    expect(screen.getByText('接入服务器后，服务器才能给这台电脑派任务。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('粘贴配置码')).not.toBeInTheDocument()
  })
})
