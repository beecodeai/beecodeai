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
  restartComponent: vi.fn(),
  refreshServerHealth: vi.fn(),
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
    restartComponent: mocks.restartComponent,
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

vi.mock('@/services/server-health-store', async () => {
  const actual = await vi.importActual<typeof import('@/services/server-health-store')>(
    '@/services/server-health-store',
  )
  return { ...actual, refreshServerHealth: mocks.refreshServerHealth }
})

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
    expect(screen.getByText('开启后，智能体可以截屏、读取并操作屏幕。')).toBeInTheDocument()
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

describe('接入器行', () => {
  const daemonStatus = (state: string, detail = '') => ({
    ...localStatus('connected'),
    daemon: { state, detail, computerId: 1, serverUrl: 'http://127.0.0.1:9630' },
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('没配置过时显示「重新接入」，不显示重启', async () => {
    mocks.status.mockResolvedValue(daemonStatus('unconfigured'))
    renderPage()
    expect(await screen.findByText('接入器')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新接入' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
  })

  it('异常退出时只说原因，并显示「重启」', async () => {
    mocks.status.mockResolvedValue(daemonStatus('stopped', '异常退出'))
    renderPage()
    expect(await screen.findByText('异常退出')).toBeInTheDocument()
    // 不再压一行「未接入」：有具体原因时状态词让位
    expect(screen.queryByText('未接入')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重启' })).toBeInTheDocument()
  })

  it('没有原因时退回「未接入」', async () => {
    mocks.status.mockResolvedValue(daemonStatus('stopped'))
    renderPage()
    expect(await screen.findByText('未接入')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重启' })).toBeInTheDocument()
  })

  it('接入中是正常中间态：只转圈，不给重启入口', async () => {
    mocks.status.mockResolvedValue(daemonStatus('starting', '正在接入服务器…'))
    renderPage()
    expect(await screen.findByText('接入中')).toBeInTheDocument()
    // 接入中保留「正在做什么」这一行，别把中间态变成只有状态词
    expect(screen.getByText('正在接入服务器…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
  })

  it('已接入时没有按钮', async () => {
    mocks.status.mockResolvedValue(daemonStatus('running'))
    renderPage()
    expect(await screen.findByText('已接入')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新接入' })).not.toBeInTheDocument()
  })
})

describe('数据库与搜索的重启入口', () => {
  const withServer = (over: Record<string, unknown>) => ({
    ...localStatus('connected'),
    server: { ...localStatus('connected').server, ...over },
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.restartComponent.mockResolvedValue(undefined)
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

  it('数据库进程退出时出现「重启」', async () => {
    mocks.status.mockResolvedValue(withServer({ database: 'down' }))
    renderPage()
    expect(await screen.findByText('进程已退出')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重启' })).toBeInTheDocument()
  })

  it('数据库启动中（初始化）不给重启入口', async () => {
    // 冷启动窗口：进程已 up，但 health 还没取到 → 「状态读取中」是正常中间态
    mocks.status.mockResolvedValue(withServer({ database: 'up' }))
    renderPage()
    expect(await screen.findByText('状态读取中')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重启' })).not.toBeInTheDocument()
  })

  it('搜索降级时出现「重启」', async () => {
    mocks.status.mockResolvedValue(withServer({ search: 'degraded' }))
    renderPage()
    expect(await screen.findByText('不可用')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重启' })).toBeInTheDocument()
  })

  it('点「重启」会重启该组件并立刻补探健康结论', async () => {
    mocks.status.mockResolvedValue(withServer({ search: 'degraded' }))
    mocks.refreshServerHealth.mockResolvedValue(undefined)
    renderPage()
    const button = await screen.findByRole('button', { name: '重启' })
    fireEvent.click(button)
    await waitFor(() => expect(mocks.restartComponent).toHaveBeenCalledWith('search'))
    await waitFor(() => expect(mocks.refreshServerHealth).toHaveBeenCalled())
  })

  it('三个都正常时卡里除了「停止」没有别的按钮', async () => {
    mocks.status.mockResolvedValue(localStatus('connected'))
    renderPage()
    expect(await screen.findByText('运行状态')).toBeInTheDocument()
    const card = screen.getByText('运行状态').closest('div')?.parentElement as HTMLElement
    const buttons = within(card).getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveTextContent('停止')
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
