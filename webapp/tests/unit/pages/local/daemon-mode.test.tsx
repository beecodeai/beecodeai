import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useCallback, useRef, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalRuntimeStatus } from '@/services/local-runtime'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  refreshComputerInfo: vi.fn(),
  startDaemon: vi.fn(),
  stopDaemon: vi.fn(),
  uninstallDaemon: vi.fn(),
  enableAdb: vi.fn(),
  disableAdb: vi.fn(),
  refreshAdb: vi.fn(),
  openBatterySettings: vi.fn(),
  setAutoStart: vi.fn(),
  openAppSettings: vi.fn(),
  openAutoStartSettings: vi.fn(),
}))

vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => true,
  localRuntime: {
    status: mocks.status,
    refreshComputerInfo: mocks.refreshComputerInfo,
    startDaemon: mocks.startDaemon,
    stopDaemon: mocks.stopDaemon,
    uninstallDaemon: mocks.uninstallDaemon,
    enableAdb: mocks.enableAdb,
    disableAdb: mocks.disableAdb,
    refreshAdb: mocks.refreshAdb,
    openBatterySettings: mocks.openBatterySettings,
    setAutoStart: mocks.setAutoStart,
    openAppSettings: mocks.openAppSettings,
    openAutoStartSettings: mocks.openAutoStartSettings,
  },
}))

import { DaemonModePage } from '@/pages/local/daemon-mode'

function status(daemon: Partial<LocalRuntimeStatus['daemon']>): LocalRuntimeStatus {
  return {
    mode: 'daemon',
    server: {
      state: 'idle',
      installed: true,
      detail: '',
      loopbackUrl: 'http://127.0.0.1:9630',
      addresses: [],
      bootstrapCode: null,
      search: 'ok',
    },
    daemon: {
      state: 'running',
      detail: '',
      computerId: 12,
      serverUrl: 'http://192.168.1.10:9630',
      computerName: 'Redmi K80',
      link: 'online',
      linkDetail: null,
      ...daemon,
    },
    adb: { available: true, state: 'disabled', detail: '', paired: false },
    phantomGuard: { enabled: false, writable: false },
    battery: { ignoring: false },
    autoStart: false,
    autoStartPlatform: 'default',
    storage: { state: 'prompt' },
    version: '20261212103000-3f2a91c8d7e0',
  }
}

function renderPage(value: LocalRuntimeStatus) {
  return render(
    <MemoryRouter initialEntries={['/local']}>
      <DaemonModePage status={value} refresh={async () => true} />
    </MemoryRouter>,
  )
}

/** 受控开关的渲染级用例：refresh 把 status.autoStart 改掉后，开关必须跟着变。 */
function StatefulPage({ initial }: { initial: LocalRuntimeStatus }) {
  const [value, setValue] = useState(initial)
  // 首次 refresh 是页面挂载时的状态读取；第二次才是保存开关后的刷新。
  const refreshes = useRef(0)
  const refresh = useCallback(async () => {
    refreshes.current += 1
    if (refreshes.current > 1) setValue((prev) => ({ ...prev, autoStart: true }))
    return true
  }, [])
  return (
    <MemoryRouter initialEntries={['/local']}>
      <DaemonModePage status={value} refresh={refresh} />
    </MemoryRouter>
  )
}

describe('接入模式的本机页', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.refreshComputerInfo.mockResolvedValue({
      computerId: 12,
      name: 'Redmi K80',
      link: 'online',
    })
    mocks.startDaemon.mockResolvedValue(undefined)
    mocks.stopDaemon.mockResolvedValue(undefined)
    mocks.uninstallDaemon.mockResolvedValue(undefined)
    mocks.setAutoStart.mockResolvedValue(undefined)
    mocks.openAppSettings.mockResolvedValue(undefined)
    mocks.openAutoStartSettings.mockResolvedValue(undefined)
    mocks.refreshAdb.mockResolvedValue(undefined)
    mocks.status.mockResolvedValue({ adb: { state: 'disconnected', detail: '' } })
  })

  it('接入器页的设备控制与主入口共用动作/文案', async () => {
    const disconnected = status({})
    disconnected.adb = { ...disconnected.adb, state: 'disconnected' }
    const view = renderPage(disconnected)
    const section = (await screen.findByText('设备控制')).closest('section') as HTMLElement
    const button = await within(section).findByRole('button', { name: '重新配对' })
    fireEvent.click(button)
    expect(
      await screen.findByText('按系统弹窗输入 6 位配对码；配对成功后会自动连接。'),
    ).toBeInTheDocument()
    view.unmount()

    const searching = status({})
    searching.adb = { ...searching.adb, state: 'searching' }
    renderPage(searching)
    const searchingSection = (await screen.findByText('设备控制')).closest('section') as HTMLElement
    expect(within(searchingSection).queryByRole('button', { name: '重新配对' })).toBeNull()
    expect(within(searchingSection).getByText('正在连接这台手机…')).toBeInTheDocument()
  })

  it('已接入时给出结论，并把电脑名称和编号放在一行', async () => {
    renderPage(status({ link: 'online' }))
    expect(await screen.findByText('运行中 · 已接入')).toBeInTheDocument()
    expect(screen.getByText('已接入服务器')).toBeInTheDocument()
    expect(screen.getByText('Redmi K80')).toBeInTheDocument()
    expect(screen.getByText('编号 12')).toBeInTheDocument()
    expect(screen.getByText('接入器版本')).toBeInTheDocument()
  })

  it('刚启动、还在连时显示接入中，不误报未接入', async () => {
    renderPage(status({ link: 'connecting' }))
    expect(await screen.findByText('运行中 · 接入中')).toBeInTheDocument()
    expect(screen.getByText('正在接入服务器')).toBeInTheDocument()
    expect(screen.queryByText('未连上服务器')).not.toBeInTheDocument()
  })

  it('电脑被服务器删除时给退出重接的出口，不承诺自动重连', async () => {
    renderPage(
      status({ link: 'deleted', linkDetail: '这台电脑已在服务器上删除，退出后重新添加接入。' }),
    )
    expect(await screen.findByText('电脑已被删除')).toBeInTheDocument()
    expect(screen.queryByText(/检查网络后会自动重连/)).not.toBeInTheDocument()
    expect(screen.getByText(/退出后重新添加接入/)).toBeInTheDocument()
  })

  it('凭证失效时指向退出后重新接入', async () => {
    renderPage(status({ link: 'credential', linkDetail: '接入凭证已失效，退出后重新接入。' }))
    expect(await screen.findByText('接入凭证已失效')).toBeInTheDocument()
  })

  it('网络断开时提示检查网络并可刷新重试', async () => {
    renderPage(status({ link: 'offline' }))
    expect(await screen.findByText('未连上服务器')).toBeInTheDocument()
    expect(screen.getByText(/检查网络后会自动重连/)).toBeInTheDocument()
  })

  it('接入器自己退出时显示原生给的原因，不用通用句子盖掉', async () => {
    renderPage(status({ state: 'stopped', link: 'offline', detail: '系统结束了接入器进程' }))
    expect(await screen.findByText('系统结束了接入器进程')).toBeInTheDocument()
  })

  it('启动中按原生阶段显示说明，不写死「首次」', async () => {
    renderPage(status({ state: 'starting', link: null, detail: '正在接入服务器…' }))
    expect(await screen.findByText('正在接入服务器…')).toBeInTheDocument()
  })

  it('已停止时留在本页，点启动调用 startDaemon', async () => {
    mocks.status.mockResolvedValue(status({ state: 'stopped', link: 'offline' }))
    renderPage(status({ state: 'stopped', link: 'offline' }))
    expect(await screen.findByText('接入器已停止')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '启动' }))
    await waitFor(() => expect(mocks.startDaemon).toHaveBeenCalledTimes(1))
  })

  it('已停止时每 2 秒复查本机状态，原生把接入器拉起来后页面能跟上', async () => {
    vi.useFakeTimers()
    try {
      const refresh = vi.fn(async () => true)
      render(
        <MemoryRouter initialEntries={['/local']}>
          <DaemonModePage status={status({ state: 'stopped', link: null })} refresh={refresh} />
        </MemoryRouter>,
      )
      // 挂载时的首读不算，只看停止态有没有建立复查节拍。
      await act(async () => {
        await Promise.resolve()
      })
      refresh.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(refresh).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('退出需要确认，确认后先关开机自启再清配置回首页', async () => {
    renderPage(status({ link: 'online' }))
    fireEvent.click(await screen.findByText('退出当前服务器'))
    expect(await screen.findByText('退出当前服务器？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '退出当前服务器' }))
    await waitFor(() => expect(mocks.uninstallDaemon).toHaveBeenCalledTimes(1))
    expect(mocks.setAutoStart).toHaveBeenCalledWith(false)
    expect(mocks.setAutoStart.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.uninstallDaemon.mock.invocationCallOrder[0],
    )
  })

  it('打开开机自启会保存并弹系统引导，默认平台去设置打开应用信息', async () => {
    renderPage(status({ link: 'online' }))
    fireEvent.click(await screen.findByRole('switch', { name: '开机自启' }))
    await waitFor(() => expect(mocks.setAutoStart).toHaveBeenCalledWith(true))
    expect(await screen.findByText('开机自启已开启')).toBeInTheDocument()
    expect(screen.getByText(/还需要在系统设置里允许本应用/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    await waitFor(() => expect(mocks.openAutoStartSettings).toHaveBeenCalledTimes(1))
  })

  it('华为平台显示手机管家路径，按钮打开手机管家', async () => {
    renderPage({ ...status({ link: 'online' }), autoStartPlatform: 'huawei' })
    fireEvent.click(await screen.findByRole('switch', { name: '开机自启' }))
    expect(await screen.findByText(/应用启动管理/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开手机管家' }))
    await waitFor(() => expect(mocks.openAutoStartSettings).toHaveBeenCalledTimes(1))
  })

  it('保存后刷新状态，受控开关跟随 status.autoStart 变成开启', async () => {
    render(<StatefulPage initial={status({ link: 'online' })} />)
    const toggle = await screen.findByRole('switch', { name: '开机自启' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
    expect(mocks.setAutoStart).toHaveBeenCalledWith(true)
  })

  it('停止接入器会先关开机自启', async () => {
    renderPage(status({ link: 'online' }))
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))
    await waitFor(() => expect(mocks.stopDaemon).toHaveBeenCalledTimes(1))
    expect(mocks.setAutoStart).toHaveBeenCalledWith(false)
    expect(mocks.setAutoStart.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.stopDaemon.mock.invocationCallOrder[0],
    )
  })
})
