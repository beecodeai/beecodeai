import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import { DeviceControlSheet } from '@/pages/local/device-control-sheet'

/**
 * 设备控制对话框的查找/超时规则：
 * 打开后每秒读一次 adb 状态，30 秒内没等到 waiting_pair 就给「重新查找」出口，
 * 不能一直转圈；配对码要 6 位才能点「配对」。
 */
const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  refreshAdb: vi.fn(),
  pairAdb: vi.fn(),
  openDeveloperSettings: vi.fn(),
}))

vi.mock('@/services/local-runtime', () => ({
  localRuntime: {
    status: mocks.status,
    refreshAdb: mocks.refreshAdb,
    pairAdb: mocks.pairAdb,
    openDeveloperSettings: mocks.openDeveloperSettings,
  },
}))

const adb = { state: 'disconnected' as const, detail: '' }

function renderSheet(mode?: 'enable' | 'pair' | 'continue') {
  return render(<DeviceControlSheet open mode={mode} adb={adb} onClose={() => undefined} />)
}

/** 关掉测试里的组件，避免展开的定时器在断言后继续跑（act 警告）。 */
async function closeSheet(view: ReturnType<typeof renderSheet>) {
  await advance(0)
  view.unmount()
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('DeviceControlSheet', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.refreshAdb.mockResolvedValue(undefined)
    mocks.pairAdb.mockResolvedValue(undefined)
    mocks.openDeveloperSettings.mockResolvedValue(undefined)
    mocks.status.mockResolvedValue({ adb })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('30 秒没等到配对服务就给「重新查找」，不会一直转圈', async () => {
    mocks.status.mockResolvedValue({ adb: { state: 'disconnected', detail: '' } })
    const view = renderSheet()
    await advance(0)
    expect(screen.getByText('正在查找配对服务…')).toBeInTheDocument()

    await advance(29_000)
    expect(screen.queryByText('没发现配对服务，先点「使用配对码配对设备」')).toBeNull()

    await advance(2_000)
    expect(screen.getByText('没发现配对服务，先点「使用配对码配对设备」')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新查找' })).toBeInTheDocument()
    expect(screen.queryByText('正在查找配对服务…')).toBeNull()
    await closeSheet(view)
  })

  it('三步文案补齐 USB 调试，不出现厂商名', async () => {
    const view = renderSheet('enable')
    await advance(0)
    expect(screen.getByText('在「设置 → 开发者选项」里打开「USB 调试」')).toBeInTheDocument()
    expect(screen.getByText('打开「无线调试」，点「使用配对码配对设备」')).toBeInTheDocument()
    expect(screen.getByText('把配对弹窗和这个页面分屏（或开小窗）')).toBeInTheDocument()
    expect(screen.queryByText(/小米|红米|安全设置/)).toBeNull()
    await closeSheet(view)
  })

  it('点「重新查找」重新开始一轮，状态回到查找中', async () => {
    mocks.status.mockResolvedValue({ adb: { state: 'disconnected', detail: '' } })
    const view = renderSheet()
    await advance(31_000)
    expect(screen.getByRole('button', { name: '重新查找' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重新查找' }))
    await advance(0)
    expect(screen.getByText('正在查找配对服务…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新查找' })).toBeNull()
    await closeSheet(view)
  })

  it('等到 waiting_pair 后，配对码不足 6 位不能配对', async () => {
    mocks.status.mockResolvedValue({ adb: { state: 'waiting_pair', detail: '' } })
    const view = renderSheet()
    await advance(1_000)
    expect(screen.queryByText('正在查找配对服务…')).toBeNull()

    const pairButton = screen.getByRole('button', { name: '配对' })
    expect(pairButton).toBeDisabled()

    fireEvent.change(screen.getByLabelText('6 位配对码'), { target: { value: '123' } })
    expect(pairButton).toBeDisabled()

    fireEvent.change(screen.getByLabelText('6 位配对码'), { target: { value: '123456' } })
    expect(pairButton).toBeEnabled()
    fireEvent.click(pairButton)
    expect(mocks.pairAdb).toHaveBeenCalledWith('123456')
    await closeSheet(view)
  })

  it('pair 模式用「重新配对」标题和配对步骤', async () => {
    mocks.status.mockResolvedValue({ adb })
    const view = render(<DeviceControlSheet open mode="pair" adb={adb} onClose={() => undefined} />)
    await advance(0)
    expect(screen.getByText('重新配对')).toBeInTheDocument()
    expect(
      screen.getByText('按系统弹窗输入 6 位配对码；配对成功后会自动连接。'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('点「无线调试 → 使用配对码配对设备」，系统弹出 6 位配对码'),
    ).toBeInTheDocument()
    await closeSheet(view)
  })

  it('开启无线调试模式只给「去设置」，不显示配对码', async () => {
    const view = render(
      <DeviceControlSheet open mode="enable" adb={adb} onClose={() => undefined} />,
    )
    await advance(0)
    expect(screen.getByText('开启无线调试')).toBeInTheDocument()
    expect(screen.queryByLabelText('6 位配对码')).toBeNull()
    expect(screen.getByRole('button', { name: '去设置' })).toBeInTheDocument()
    await closeSheet(view)
  })

  it('点 X 关闭，返回键同样关闭', async () => {
    mocks.status.mockResolvedValue({ adb: { state: 'waiting_pair', detail: '' } })
    const onClose = vi.fn()
    const view = render(<DeviceControlSheet open adb={adb} onClose={onClose} />)
    await advance(0)

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(2)
    await closeSheet(view)
  })
})
