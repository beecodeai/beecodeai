import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { ControlPanel } from '@/pages/desktop/control-panel'

function renderPanel() {
  return render(
    <MemoryRouter>
      <ControlPanel />
    </MemoryRouter>,
  )
}

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  desktopSettings: vi.fn(),
  saveConfig: vi.fn(),
  setKeepAwake: vi.fn(),
  setRunAsAdmin: vi.fn(),
  startDaemon: vi.fn(),
  stopDaemon: vi.fn(),
  restartDaemon: vi.fn(),
  readLogs: vi.fn(),
  localServerStatus: vi.fn(),
  localServerInstall: vi.fn(),
  localServerStop: vi.fn(),
  localServerStart: vi.fn(),
  sharingStatus: vi.fn(),
  enableSharing: vi.fn(),
  disableSharing: vi.fn(),
  prepare: vi.fn(),
  saveLocalText: vi.fn(),
}))

vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.status,
    desktopSettings: mocks.desktopSettings,
    saveConfig: mocks.saveConfig,
    setKeepAwake: mocks.setKeepAwake,
    setRunAsAdmin: mocks.setRunAsAdmin,
    startDaemon: mocks.startDaemon,
    stopDaemon: mocks.stopDaemon,
    restartDaemon: mocks.restartDaemon,
    readLogs: mocks.readLogs,
    localServerStatus: mocks.localServerStatus,
    localServerInstall: mocks.localServerInstall,
    localServerStop: mocks.localServerStop,
    localServerStart: mocks.localServerStart,
    sharingStatus: mocks.sharingStatus,
    enableSharing: mocks.enableSharing,
    disableSharing: mocks.disableSharing,
  },
  listenLocalServerLog: vi.fn(async () => () => undefined),
}))
vi.mock('@/services/daemon-install', () => ({
  prepareDaemonInstallConfig: mocks.prepare,
}))
vi.mock('@/plugins/file-download', () => ({ saveLocalText: mocks.saveLocalText }))
vi.mock('@/services/server-url', () => ({ getServerUrl: () => 'http://192.168.1.20:9630' }))

const localServer = {
  installed: true,
  running: true,
  publicUrl: 'http://192.168.1.20:9630',
  serverBuildId: '20261106120000-server',
  bootstrapCode: null,
  initialized: true,
  ready: true,
  docker: { found: true, running: true },
  wsl: null,
  error: null,
}
const unconfigured = {
  configured: false,
  server_url: null,
  computer_id: null,
  output: JSON.stringify({ health: false, taskState: 'Ready' }),
  register_state: null,
  startup_error: null,
  elevated: null,
  daemon_build_id: '20261107101500-daemon',
}
const configured = {
  configured: true,
  server_url: 'http://192.168.1.20:9630',
  computer_id: 12,
  output: JSON.stringify({ health: true, taskState: 'Running', buildId: '20261107101500-daemon' }),
  register_state: 'registered',
  startup_error: null,
  elevated: true,
  daemon_build_id: '20261107101500-daemon',
}

beforeEach(() => {
  mocks.status.mockResolvedValue(unconfigured)
  mocks.desktopSettings.mockResolvedValue({
    supported: true,
    keepAwake: true,
    runAsAdmin: false,
    canRunAsAdmin: true,
  })
  mocks.localServerStatus.mockResolvedValue(localServer)
  mocks.sharingStatus.mockResolvedValue({
    visible: false,
    enabled: false,
    state: 'off',
    lanUrl: null,
  })
  mocks.prepare.mockResolvedValue({
    code: 'beecodeai_prepared',
    serverUrl: 'http://192.168.1.20:9630',
    computerId: 12,
    name: '这台电脑',
    expiresAt: Date.now() + 86400_000,
  })
  mocks.saveConfig.mockResolvedValue(undefined)
  mocks.localServerStop.mockResolvedValue({ ...localServer, running: false })
  mocks.localServerStart.mockResolvedValue(localServer)
})

describe('ControlPanel B layout', () => {
  it('renders the server address from status and removes old top/update/quit cards', async () => {
    renderPanel()
    expect(await screen.findByText('http://192.168.1.20:9630')).toBeInTheDocument()
    expect(screen.queryByText('当前服务器')).not.toBeInTheDocument()
    expect(screen.queryByText('版本更新')).not.toBeInTheDocument()
    expect(screen.queryByText('退出应用')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '服务器' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '守护进程' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '其他' })).toBeInTheDocument()
  })

  it('runs the local server stop action from the status row', async () => {
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '停止服务器' }))
    await waitFor(() => expect(mocks.localServerStop).toHaveBeenCalledOnce())
  })

  it('prepares the code and saves the returned code', async () => {
    renderPanel()
    fireEvent.change(await screen.findByPlaceholderText('粘贴配置码'), {
      target: { value: 'beecodeai_original' },
    })
    fireEvent.click(screen.getByRole('button', { name: '配置' }))
    expect(await screen.findByText('配置码属于「这台电脑」（编号 12）。')).toBeInTheDocument()
    expect(mocks.prepare).toHaveBeenCalledWith('beecodeai_original', 'http://192.168.1.20:9630')
    fireEvent.click(screen.getByRole('button', { name: '确认配置' }))
    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_prepared'))
  })

  it('falls back to the raw code when the server has no prepareInstallConfig', async () => {
    mocks.prepare.mockRejectedValueOnce(
      new SdkError('接口方法不存在：daemon/computer/prepareInstallConfig', 404, 'MethodNotFound'),
    )
    renderPanel()
    fireEvent.change(await screen.findByPlaceholderText('粘贴配置码'), {
      target: { value: 'beecodeai_original' },
    })
    fireEvent.click(screen.getByRole('button', { name: '配置' }))
    expect(
      await screen.findByText('当前服务器版本较旧，未做预校验；保存后由守护进程直接校验。'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认配置' }))
    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalledWith('beecodeai_original'))
  })

  it('shows daemon computer id and actions when configured', async () => {
    mocks.status.mockResolvedValue(configured)
    renderPanel()
    expect(await screen.findByText('电脑编号 12')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '配置' })).toBeInTheDocument()
  })

  it('explains why the admin switch is disabled for non-admin accounts', async () => {
    mocks.status.mockResolvedValue(configured)
    mocks.desktopSettings.mockResolvedValue({
      supported: true,
      keepAwake: true,
      runAsAdmin: false,
      canRunAsAdmin: false,
    })
    renderPanel()
    expect(
      await screen.findByText('需要管理员账号才能让守护进程以管理员权限运行。'),
    ).toBeInTheDocument()
  })

  it('opens the blocked exit dialog while the local server is running', async () => {
    renderPanel()
    fireEvent.click(await screen.findByText('退出服务器'))
    expect(await screen.findByText('先停止再退出')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()
  })

  it('opens the confirm exit dialog when the server and daemon are stopped', async () => {
    mocks.localServerStatus.mockResolvedValue({
      ...localServer,
      running: false,
      publicUrl: null,
      serverBuildId: null,
    })
    renderPanel()
    fireEvent.click(await screen.findByText('退出服务器'))
    expect(await screen.findByText('退出服务器？')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })
})
