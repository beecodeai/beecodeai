import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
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
  openLink: vi.fn(),
  connectRemoteComputer: vi.fn(),
  readConfiguredComputer: vi.fn(),
  leaveServer: vi.fn(),
  logout: vi.fn(),
  handleSetupComplete: vi.fn(),
  user: { value: null as Record<string, unknown> | null },
  serverUrl: { value: 'http://192.168.1.20:9630' as string | null },
}))

vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({
    user: mocks.user.value,
    logout: mocks.logout,
    leaveServer: mocks.leaveServer,
    handleSetupComplete: mocks.handleSetupComplete,
  }),
}))
vi.mock('@/services/server-url', () => ({ getServerUrl: () => mocks.serverUrl.value }))
vi.mock('@/utils/open-link', () => ({ openLink: mocks.openLink }))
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
vi.mock('@/services/remote-computer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/remote-computer')>()
  return {
    ...actual,
    connectRemoteComputer: mocks.connectRemoteComputer,
    readConfiguredComputer: mocks.readConfiguredComputer,
  }
})

const media = vi.hoisted(() => ({ desktop: false }))

vi.mock('@/hooks/use-media-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-media-query')>()
  return { ...actual, useIsDesktop: () => media.desktop }
})

function renderPanel(path = '/desktop') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ControlPanel />
    </MemoryRouter>,
  )
}

/** 带 /help 落点的渲染：验证帮助中心行真的会导航，而不是只渲染文案。 */
function renderPanelWithHelp(path = '/desktop') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/desktop" element={<ControlPanel />} />
        <Route path="/help" element={<div>帮助中心页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

const localServer = {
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

const writableUser = {
  id: 1,
  account: 'boss',
  displayName: 'boss',
  status: 'active',
  isSuperAdmin: false,
  isReadOnly: false,
  createdAt: 0,
  updatedAt: 0,
}

beforeEach(() => {
  vi.clearAllMocks()
  media.desktop = false
  mocks.user.value = null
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
  mocks.readConfiguredComputer.mockResolvedValue({ kind: 'mine' })
  mocks.connectRemoteComputer.mockResolvedValue({ computerId: 12 })
  mocks.logout.mockResolvedValue(undefined)
})

describe('ControlPanel local mode', () => {
  it('shows the local service rows and stops both sides', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: true, computer_id: 12 })
    renderPanel()
    expect(await screen.findByRole('heading', { name: '本机服务' })).toBeInTheDocument()
    expect(screen.getByText('数据库')).toBeInTheDocument()
    expect(screen.getByText('搜索')).toBeInTheDocument()
    expect(screen.getByText('接入状态')).toBeInTheDocument()
    expect(screen.getByText('20261122120000-server')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止服务' }))
    await waitFor(() => expect(mocks.stopDaemon).toHaveBeenCalledOnce())
    await waitFor(() => expect(mocks.localServerStop).toHaveBeenCalledOnce())
  })

  it('offers help and support before the local server is installed', async () => {
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      wsl: null,
    })
    renderPanelWithHelp()
    expect(await screen.findByRole('heading', { name: '帮助与支持' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /帮助中心/ }))
    expect(await screen.findByText('帮助中心页')).toBeInTheDocument()
  })

  it('keeps help and support while the local server is running', async () => {
    mocks.serverUrl.value = null
    mocks.status.mockResolvedValue({ ...localStatus, configured: true, computer_id: 12 })
    renderPanelWithHelp()
    expect(await screen.findByRole('heading', { name: '帮助与支持' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /帮助中心/ })).toBeInTheDocument()
  })

  it('keeps help and support after the local install fails', async () => {
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      wsl: null,
    })
    mocks.localServerInstall.mockRejectedValue({ message: '安装脚本退出码 1' })
    renderPanelWithHelp()
    fireEvent.click(await screen.findByRole('button', { name: '安装并启动' }))
    expect(await screen.findByText('本机服务没有安装完成。')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '帮助与支持' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /帮助中心/ })).toBeInTheDocument()
  })

  it('shows the help section in remote mode too', async () => {
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      wsl: null,
    })
    renderPanelWithHelp()
    expect(await screen.findByRole('heading', { name: '帮助与支持' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /帮助中心/ }))
    expect(await screen.findByText('帮助中心页')).toBeInTheDocument()
  })

  it('shows daemon disconnected while the tunnel is retrying', async () => {
    // 接入器进程健康（health true）但隧道在重连时，本机页也不能显示「已接入」。
    mocks.status.mockResolvedValue({
      ...localStatus,
      configured: true,
      computer_id: 12,
      output: JSON.stringify({ health: true, taskState: 'Running' }),
      register_state: 'retrying',
    })
    renderPanel()
    expect(await screen.findByText('未接入')).toBeInTheDocument()
    expect(screen.queryByText('已接入')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新接入' })).toBeInTheDocument()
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

  it('honours the explicit local entry even when a saved address is remote', async () => {
    // 「在本机创建服务器」进入 = 明确本机意图；装不了也要看到安装指引。
    mocks.serverUrl.value = 'http://192.168.1.20:9630'
    mocks.status.mockResolvedValue(remoteStatus)
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: 'http://192.0.2.10:19631',
      serverBuildId: null,
      wsl: { available: false, distro: 'Ubuntu-QA', stopped: false },
      guidance: '这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。',
    })
    renderPanel('/desktop?mode=local')
    expect(await screen.findByRole('button', { name: '查看安装指引' })).toBeInTheDocument()
    expect(screen.queryByText('已接入服务器')).not.toBeInTheDocument()
  })

  it('keeps the remote card when only a remote server is saved and WSL2 is missing', async () => {
    // 只接入远程服务器的电脑不需要 WSL2：保存的地址和本机地址不同，仍进远程。
    mocks.serverUrl.value = 'http://192.168.1.20:9630'
    mocks.status.mockResolvedValue(remoteStatus)
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: 'http://192.0.2.10:19631',
      serverBuildId: null,
      wsl: { available: false, distro: 'Ubuntu-QA', stopped: false },
      guidance: '这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。',
    })
    renderPanel()
    // 远程接入卡片（已接入服务器），不是本机安装指引。
    expect(await screen.findByText('已接入服务器')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看安装指引' })).not.toBeInTheDocument()
    expect(screen.queryByText('本机服务')).not.toBeInTheDocument()
  })

  it('stays on the local page when the saved address is this machine and WSL2 is missing', async () => {
    // 真机路径：装过服务后把发行版转成 WSL1；配置里保留用户自定的局域网地址，
    // WebView 里存的也是同一个地址——必须仍判成本机，给出安装指引。
    mocks.serverUrl.value = 'http://192.0.2.10:19631'
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      // 后端只带地址、不标已安装（read_status 对不可安装状态的处理）。
      publicUrl: 'http://192.0.2.10:19631',
      serverBuildId: null,
      wsl: { available: false, distro: 'Ubuntu-QA', stopped: false },
      guidance: '这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。',
    })
    renderPanel()
    expect(
      await screen.findByText('这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看安装指引' })).toBeInTheDocument()
    expect(screen.queryByText('这台电脑还没有接入')).not.toBeInTheDocument()
  })

  it('offers the install guide instead of install when WSL2 is missing', async () => {
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      // 缺 WSL2 / 默认发行版是 WSL1：后端给 guidance，前端不给注定失败的「安装并启动」。
      wsl: { available: false, distro: 'Ubuntu-20.04', stopped: false },
      guidance: '这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。',
    })
    renderPanel()
    expect(
      await screen.findByText('这台电脑还没有 WSL2，需要先完成系统设置，才能安装服务。'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '安装并启动' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看安装指引' }))
    await waitFor(() =>
      expect(mocks.openLink).toHaveBeenCalledWith(
        expect.stringMatching(/\/docs\/install-windows\/$/),
      ),
    )
  })

  it('keeps install when WSL2 is stopped (still installable)', async () => {
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      wsl: { available: true, distro: 'Ubuntu-24.04', stopped: true },
      guidance: '',
    })
    renderPanel()
    expect(await screen.findByRole('button', { name: '安装并启动' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看安装指引' })).not.toBeInTheDocument()
  })

  it('keeps retry next to the install guide when the environment cannot host Docker', async () => {
    // 环境不支持是「这次操作」的结果：修好环境后原页就能重试，不用重启 App。
    mocks.serverUrl.value = null
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      installed: false,
      running: false,
      publicUrl: null,
      serverBuildId: null,
      wsl: { available: true, distro: 'Ubuntu-QA', stopped: false },
    })
    mocks.localServerInstall.mockRejectedValue({
      code: 'env_unsupported',
      message: 'Docker 环境不支持',
    })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '安装并启动' }))
    expect(await screen.findByText(/不能自动安装或启动 Docker/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看安装指引' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(mocks.localServerInstall).toHaveBeenCalledTimes(2))
    expect(mocks.localServerStart).not.toHaveBeenCalled()
  })

  it('retries the failed action when starting the service hits an unsupported environment', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: true, computer_id: 12 })
    mocks.localServerStatus.mockResolvedValue({ ...localServer, running: false })
    mocks.localServerStart.mockRejectedValue({
      code: 'env_unsupported',
      message: 'Docker 环境不支持',
    })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '启动服务' }))
    expect(await screen.findByText(/不能自动安装或启动 Docker/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(mocks.localServerStart).toHaveBeenCalledTimes(2))
    expect(mocks.localServerInstall).not.toHaveBeenCalled()
  })

  it('shows only retry for an ordinary failure', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: true, computer_id: 12 })
    mocks.localServerStatus.mockResolvedValue({ ...localServer, running: false })
    mocks.localServerStart.mockRejectedValue({ message: 'docker：连接失败' })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '启动服务' }))
    expect(await screen.findByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看安装指引' })).not.toBeInTheDocument()
  })

  it('opens a closable dialog when enabling sharing fails', async () => {
    const detail =
      'Windows 的端口转发服务（IP Helper）没有运行，其他设备暂时连不上。启动该服务后再试。'
    media.desktop = true
    mocks.sharingStatus.mockResolvedValue({
      supported: true,
      visible: true,
      enabled: false,
      state: 'off',
      listenPort: 9542,
      lanUrl: null,
      firewallAllowed: false,
      blockedByRule: false,
      iphlpsvcRunning: false,
      serverPresent: true,
      error: null,
    })
    mocks.enableSharing.mockRejectedValue({ message: detail })
    renderPanel()
    const [sharing] = await screen.findAllByRole('switch')
    fireEvent.click(sharing)
    expect(await screen.findByText('共享设置失败')).toBeInTheDocument()
    expect(screen.getByText(detail)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByText('共享设置失败')).not.toBeInTheDocument())
  })

  it('says IP Helper is not running when sharing is on but the forwarding service is down', async () => {
    mocks.sharingStatus.mockResolvedValue({
      supported: true,
      visible: true,
      enabled: true,
      state: 'rules-missing',
      listenPort: 9542,
      lanUrl: 'http://192.168.1.20:9542',
      firewallAllowed: true,
      blockedByRule: false,
      iphlpsvcRunning: false,
      serverPresent: true,
      error: null,
    })
    renderPanel()
    expect(
      await screen.findByText(
        'Windows 的端口转发服务（IP Helper）没有运行，其他设备暂时连不上；启动该服务后再试。',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText('共享规则缺失，关闭后再开启一次。')).not.toBeInTheDocument()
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
    expect(await screen.findByText('正在接入服务器')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
  })

  it('shows connecting while the daemon is health but the tunnel is retrying', async () => {
    // 真实接入器在服务器断开时 status 仍是 ok（进程健康），health 为 true；
    // 这时不能显示「已接入服务器」。
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      output: JSON.stringify({ health: true, taskState: 'Running' }),
      register_state: 'retrying',
    })
    renderPanel()
    expect(await screen.findByText('正在接入服务器')).toBeInTheDocument()
    expect(screen.queryByText('已接入服务器')).not.toBeInTheDocument()
  })

  it('shows stopped with a start action', async () => {
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      output: JSON.stringify({ health: false, taskState: 'Ready' }),
      register_state: 'registered',
    })
    renderPanel()
    expect(await screen.findByText('接入器已停止')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '启动' })).toBeInTheDocument()
  })

  it('points to the dedicated connect page when unconfigured', async () => {
    mocks.status.mockResolvedValue({ ...localStatus, configured: false, server_url: null })
    renderPanel()
    expect(await screen.findByText('这台电脑还没有接入')).toBeInTheDocument()
    expect(screen.getByText('接入服务器后，服务器才能给这台电脑派任务。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('粘贴配置码')).not.toBeInTheDocument()
  })
})

describe('ControlPanel remote one-click', () => {
  beforeEach(() => {
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      publicUrl: 'http://localhost:19630',
    })
    mocks.status.mockResolvedValue(localStatus)
    mocks.user.value = writableUser
  })

  it('offers one-click and manual for a logged-in writable account', async () => {
    renderPanel()
    expect(await screen.findByText('这台电脑还没有接入')).toBeInTheDocument()
    expect(screen.getByText('用当前登录账号接入，不用再复制配置码。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '一键接入' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '手动配置' })).toBeInTheDocument()
  })

  it('calls the remote service with the current server and user', async () => {
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '一键接入' }))
    await waitFor(() =>
      expect(mocks.connectRemoteComputer).toHaveBeenCalledWith({
        serverUrl: 'http://192.168.1.20:9630',
        user: writableUser,
        computerId: null,
      }),
    )
  })

  it('shows read-only copy without one-click', async () => {
    mocks.user.value = { ...writableUser, isReadOnly: true }
    renderPanel()
    expect(await screen.findByText('这台电脑还没有接入')).toBeInTheDocument()
    expect(
      screen.getByText('当前账号只有查看权限，不能添加电脑。请用管理员提供的配置码。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '手动配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '一键接入' })).not.toBeInTheDocument()
  })

  it('shows conflict-other with logout, no manual', async () => {
    const { RemoteConnectError } = await import('@/services/remote-computer')
    mocks.connectRemoteComputer.mockRejectedValue(
      new RemoteConnectError({
        kind: 'conflict-other',
        summary: '服务器上已有一台「本机 · DESKTOP」的电脑，属于「CEO百万」。',
        detail: 'ObjectAlreadyExists',
        conflictOwner: 'CEO百万',
      }),
    )
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '一键接入' }))
    expect(await screen.findByRole('button', { name: '退出当前账号' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '手动配置' })).not.toBeInTheDocument()
    expect(screen.getByText(/请退出当前账号，用「CEO百万」的账号登录/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '退出当前账号' }))
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledOnce())
  })

  it('shows conflict-mine with manual and retry', async () => {
    const { RemoteConnectError } = await import('@/services/remote-computer')
    mocks.connectRemoteComputer.mockRejectedValue(
      new RemoteConnectError({
        kind: 'conflict-mine',
        summary: '服务器上已有一台「本机 · DESKTOP」的电脑。',
        detail: 'ObjectAlreadyExists',
      }),
    )
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '一键接入' }))
    expect(await screen.findByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '手动配置' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出当前账号' })).not.toBeInTheDocument()
  })

  it('shows the start failure conclusion with retry', async () => {
    const { RemoteConnectError } = await import('@/services/remote-computer')
    mocks.connectRemoteComputer.mockRejectedValue(
      new RemoteConnectError({
        kind: 'start',
        summary: '配置已写入，但接入器没有启动。',
        detail: 'daemon start timed out',
        computerId: 12,
      }),
    )
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '一键接入' }))
    expect(await screen.findByText('配置已写入，但接入器没有启动。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('shows other-account with computer, owner and server copy', async () => {
    mocks.status.mockResolvedValue(remoteStatus)
    mocks.readConfiguredComputer.mockResolvedValue({
      kind: 'other',
      name: '本机 · DESKTOP-8F3K2L',
      id: 12,
      owner: 'CEO百万',
    })
    renderPanel()
    expect(await screen.findByText('这台电脑已接入其他账号')).toBeInTheDocument()
    expect(screen.getByText('运行中 · 其他账号')).toBeInTheDocument()
    expect(screen.getByText(/由「CEO百万」接入/)).toBeInTheDocument()
    expect(screen.getByText('本机 · DESKTOP-8F3K2L')).toBeInTheDocument()
    expect(screen.getByText('编号 12')).toBeInTheDocument()
    expect(screen.getByText('CEO百万')).toBeInTheDocument()
    expect(screen.getByLabelText('复制 http://192.168.1.20:9630')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '退出当前账号' }))
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledOnce())
  })

  it('shows other-server with the specific address and no actions', async () => {
    mocks.status.mockResolvedValue({
      ...remoteStatus,
      server_url: 'http://10.0.0.5:9630',
    })
    mocks.readConfiguredComputer.mockResolvedValue({
      kind: 'other-server',
      serverUrl: 'http://10.0.0.5:9630',
    })
    renderPanel()
    expect(await screen.findByText('这台电脑接入了 10.0.0.5:9630')).toBeInTheDocument()
    expect(screen.getByText('运行中 · 未接入')).toBeInTheDocument()
    expect(screen.getByText(/会断开与 10.0.0.5:9630 的接入/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
  })

  it('shows removed when get returns 404', async () => {
    mocks.status.mockResolvedValue(remoteStatus)
    mocks.readConfiguredComputer.mockResolvedValue({ kind: 'removed' })
    renderPanel()
    expect(await screen.findByText('这台电脑已被移除')).toBeInTheDocument()
  })
})
