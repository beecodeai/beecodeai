import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  enableAdb: vi.fn(),
  disableAdb: vi.fn(),
  refreshAdb: vi.fn(),
  backupStatus: vi.fn(),
  onBackupChange: vi.fn(),
  stopServer: vi.fn(),
  setAutoStart: vi.fn(),
  openAppSettings: vi.fn(),
  openAutoStartSettings: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    status: 'ready',
    handleSetupComplete: vi.fn(),
    retry: vi.fn(),
  }),
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => true,
  resolveLocalServerUrl: (server: { loopbackUrl?: string }) =>
    server.loopbackUrl ?? 'http://127.0.0.1:9630',
  localRuntime: {
    status: mocks.status,
    enableAdb: mocks.enableAdb,
    disableAdb: mocks.disableAdb,
    refreshAdb: mocks.refreshAdb,
    backupStatus: mocks.backupStatus,
    onBackupChange: mocks.onBackupChange,
    stopServer: mocks.stopServer,
    setAutoStart: mocks.setAutoStart,
    openAppSettings: mocks.openAppSettings,
    openAutoStartSettings: mocks.openAutoStartSettings,
  },
}))
vi.mock('@/services/local-computer', () => ({
  ensureLocalComputerAccess: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/services/server-url', () => ({ getServerUrl: () => 'http://127.0.0.1:9630' }))

import { LocalPage } from '@/pages/local/page'
import { adbDescription, adbInfo, addressHint } from '@/pages/local/shared'

function localStatus(adbState: string) {
  return {
    mode: 'server',
    server: {
      state: 'running',
      installed: true,
      detail: '',
      loopbackUrl: 'http://127.0.0.1:9630',
      addresses: [{ url: 'http://127.0.0.1:9630', type: 'wifi' }],
      bootstrapCode: null,
      search: 'ok',
    },
    daemon: { state: 'running', detail: '', computerId: 1, serverUrl: 'http://127.0.0.1:9630' },
    adb: { available: true, state: adbState, detail: '', paired: true },
    accessibility: { supported: true, enabled: false, connected: false },
    phantomGuard: { enabled: false, writable: true },
    battery: { ignoring: true },
    autoStart: false,
    autoStartPlatform: 'default',
    storage: { state: 'prompt' },
    version: 'test',
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/local']}>
      <LocalPage />
    </MemoryRouter>,
  )
}

describe('本机页设备控制与地址文案', () => {
  it('已关闭状态有独立标签和说明', () => {
    expect(adbInfo('disabled')).toEqual({ label: '已关闭', tone: 'idle' })
    expect(adbDescription('disabled')).toBe('智能体不能操作这台手机。')
  })

  it('Wi-Fi 和私有网络地址说明对方网络条件', () => {
    expect(addressHint('wifi')).toBe(' · 需要对方也在同一个 Wi-Fi')
    expect(addressHint('vpn')).toBe(' · 需要对方也在同一私有网络')
    expect(addressHint('ethernet')).toBe('')
  })
})

describe('设备控制行', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.status.mockResolvedValue(localStatus('connected'))
    mocks.backupStatus.mockResolvedValue({
      state: 'idle',
      phase: null,
      progress: { processed: 0, total: 0 },
      displayPath: null,
      error: null,
      lastResult: null,
    })
    mocks.onBackupChange.mockReturnValue(() => undefined)
  })

  it('显示 ADB 无线调试和无障碍服务', async () => {
    mocks.status.mockResolvedValue(localStatus('connected'))
    renderPage()
    expect(await screen.findByText('ADB 无线调试')).toBeInTheDocument()
    expect(screen.getByText('无障碍服务')).toBeInTheDocument()
    expect(screen.getByText('开启后，智能体可以截屏、读取屏幕内容。')).toBeInTheDocument()
  })
})

describe('设备控制按钮', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.status.mockResolvedValue(localStatus('connected'))
    mocks.enableAdb.mockResolvedValue(undefined)
    mocks.disableAdb.mockResolvedValue(undefined)
    mocks.refreshAdb.mockResolvedValue(undefined)
    mocks.backupStatus.mockResolvedValue({
      state: 'idle',
      phase: null,
      progress: { processed: 0, total: 0 },
      displayPath: null,
      error: null,
      lastResult: null,
    })
    mocks.onBackupChange.mockReturnValue(() => undefined)
  })

  it('已连接时点「关闭」调用 disableAdb 并刷新', async () => {
    renderPage()
    expect(await screen.findByRole('button', { name: '关闭' })).toBeInTheDocument()

    const callsBefore = mocks.status.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => expect(mocks.disableAdb).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mocks.status.mock.calls.length).toBeGreaterThan(callsBefore))
    expect(mocks.enableAdb).not.toHaveBeenCalled()
  })

  it('已关闭时点「开启」调用 enableAdb，并在状态变化后显示已连接', async () => {
    mocks.status.mockResolvedValue(localStatus('disabled'))
    renderPage()

    const deviceSection = (await screen.findByText('设备控制')).closest('section') as HTMLElement
    const button = await within(deviceSection).findByRole('button', { name: '开启' })
    mocks.status.mockResolvedValue(localStatus('connected'))
    fireEvent.click(button)

    await waitFor(() => expect(mocks.enableAdb).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('未连接时点「重新配对」打开配对弹层并开始查找', async () => {
    mocks.status.mockResolvedValue(localStatus('disconnected'))
    renderPage()

    const button = await screen.findByRole('button', { name: '重新配对' })
    fireEvent.click(button)

    await waitFor(() => expect(mocks.refreshAdb).toHaveBeenCalledTimes(1))
    expect(
      await screen.findByText('按系统弹窗输入 6 位配对码；配对成功后会自动连接。'),
    ).toBeInTheDocument()
  })
})

describe('开机自启', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.status.mockResolvedValue(localStatus('connected'))
    mocks.setAutoStart.mockResolvedValue(undefined)
    mocks.stopServer.mockResolvedValue(undefined)
    mocks.openAppSettings.mockResolvedValue(undefined)
    mocks.openAutoStartSettings.mockResolvedValue(undefined)
    mocks.backupStatus.mockResolvedValue({
      state: 'idle',
      phase: null,
      progress: { processed: 0, total: 0 },
      displayPath: null,
      error: null,
      lastResult: null,
    })
    mocks.onBackupChange.mockReturnValue(() => undefined)
  })

  it('打开开关会保存并弹系统引导，默认平台去设置打开应用信息', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('switch', { name: '开机自启' }))
    await waitFor(() => expect(mocks.setAutoStart).toHaveBeenCalledWith(true))
    expect(await screen.findByText('开机自启已开启')).toBeInTheDocument()
    expect(screen.getByText(/还需要在系统设置里允许本应用/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    await waitFor(() => expect(mocks.openAutoStartSettings).toHaveBeenCalledTimes(1))
  })

  it('华为平台显示手机管家路径，按钮打开手机管家', async () => {
    mocks.status.mockResolvedValue({ ...localStatus('connected'), autoStartPlatform: 'huawei' })
    renderPage()
    fireEvent.click(await screen.findByRole('switch', { name: '开机自启' }))
    expect(await screen.findByText(/应用启动管理/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开手机管家' }))
    await waitFor(() => expect(mocks.openAutoStartSettings).toHaveBeenCalledTimes(1))
  })

  it('停止服务会先关开机自启', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))
    await waitFor(() => expect(mocks.stopServer).toHaveBeenCalledTimes(1))
    expect(mocks.setAutoStart).toHaveBeenCalledWith(false)
    expect(mocks.setAutoStart.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.stopServer.mock.invocationCallOrder[0],
    )
  })
})

describe('接入状态行', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('未接入时显示「重新接入」按钮', async () => {
    mocks.status.mockResolvedValue({
      ...localStatus('connected'),
      daemon: { state: 'unconfigured', detail: '', computerId: null, serverUrl: null },
    })
    renderPage()
    expect(await screen.findByText('接入状态')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新接入' })).toBeInTheDocument()
  })

  it('接入中不显示按钮，只显示转圈', async () => {
    mocks.status.mockResolvedValue({
      ...localStatus('connected'),
      daemon: { state: 'starting', detail: '', computerId: null, serverUrl: null },
    })
    renderPage()
    expect(await screen.findByText('接入中')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新接入' })).not.toBeInTheDocument()
  })

  it('已接入时不显示按钮', async () => {
    mocks.status.mockResolvedValue({
      ...localStatus('connected'),
      daemon: {
        state: 'running',
        detail: '',
        computerId: 1,
        serverUrl: 'http://127.0.0.1:9630',
      },
    })
    renderPage()
    expect(await screen.findByText('已接入')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新接入' })).not.toBeInTheDocument()
  })
})

describe('接入模式与小屏入口', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('接入模式但没有可用配置时落在首页，不落在没有配置入口的本机页', async () => {
    mocks.status.mockResolvedValue({
      mode: 'daemon',
      server: {
        state: 'idle',
        installed: false,
        detail: '',
        addresses: [],
        bootstrapCode: null,
        search: 'ok',
      },
      daemon: {
        state: 'unconfigured',
        detail: '',
        computerId: null,
        serverUrl: null,
        computerName: null,
        link: null,
        linkDetail: null,
      },
      adb: { available: false, state: 'not_ready', detail: '', paired: false },
      battery: { ignoring: false },
      version: 'test',
    })
    renderPage()
    expect(await screen.findByRole('button', { name: '启动服务' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入已有服务器' })).toBeInTheDocument()
  })

  it('首屏有「接入已有服务器」入口', async () => {
    mocks.status.mockResolvedValue({
      mode: 'server',
      server: {
        state: 'idle',
        installed: false,
        detail: '',
        addresses: [],
        bootstrapCode: null,
        search: 'ok',
      },
      daemon: {
        state: 'unconfigured',
        detail: '',
        computerId: null,
        serverUrl: null,
        computerName: null,
        link: null,
        linkDetail: null,
      },
      adb: { available: false, state: 'not_ready', detail: '', paired: false },
      battery: { ignoring: false },
      version: 'test',
    })
    renderPage()
    expect(await screen.findByRole('button', { name: '接入已有服务器' })).toBeInTheDocument()
  })
})
