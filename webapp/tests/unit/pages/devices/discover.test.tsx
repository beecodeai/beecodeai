import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { beginProvisioningSession, clearProvisioningClient } from '@/features/provisioning/session'
import { DeviceDiscover } from '@/pages/devices/discover'
import { useProvisioningStore } from '@/services/provisioning-store'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

function createTransport(): BleTransport & {
  onDevice?: (device: { connectionId: string; name: string; rssi: number | null }) => void
} {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    isEnabled: vi.fn().mockResolvedValue(true),
    scan: vi.fn().mockImplementation(async (onDevice) => {
      transport.onDevice = onDevice
    }),
    stopScan: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    createBond: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getMtu: vi.fn().mockResolvedValue(23),
    write: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
  }
}

let transport: ReturnType<typeof createTransport>

function renderDiscover() {
  transport = createTransport()
  return render(
    <MemoryRouter>
      <Routes>
        <Route path="*" element={<DeviceDiscover transport={transport} />} />
        <Route path="/devices/connect" element={<Location />} />
      </Routes>
    </MemoryRouter>,
  )
}

function Location() {
  return <p>{useLocation().pathname}</p>
}

afterEach(async () => {
  vi.useRealTimers()
  await clearProvisioningClient()
  useProvisioningStore.getState().reset()
})

describe('DeviceDiscover', () => {
  it('keeps the empty device list hidden and spaces the scan button content', async () => {
    renderDiscover()

    expect(screen.queryByRole('list', { name: '附近设备' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开始查找' })).toHaveClass('gap-2')

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))

    expect(screen.getByRole('list', { name: '附近设备' })).toBeInTheDocument()
  })

  it('shows a recoverable pairing result after real admission cleanup returns to discovery', async () => {
    transport = createTransport()
    transport.createBond = vi.fn().mockRejectedValue(new Error('transport.pairing_required'))

    await expect(
      beginProvisioningSession(transport, {
        connectionId: 'ephemeral',
        name: 'Ubuntu 设备',
        rssi: null,
      }),
    ).rejects.toThrow('transport.pairing_required')

    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<DeviceDiscover transport={transport} />} />
        </Routes>
      </MemoryRouter>,
    )

    await screen.findByText('配对未完成，请在系统配对提示中确认后重新查找设备。')
    expect(screen.getByRole('button', { name: '开始查找' })).toBeEnabled()
    expect(document.body.textContent).not.toContain('transport.pairing_required')

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    expect(
      screen.queryByText('配对未完成，请在系统配对提示中确认后重新查找设备。'),
    ).not.toBeInTheDocument()
  })

  it('does not claim no devices were found when a device was discovered before the scan window ends', async () => {
    vi.useFakeTimers()
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))

    await act(async () => vi.advanceTimersByTimeAsync(15_000))

    expect(screen.getByText('Ubuntu 设备')).toBeInTheDocument()
    expect(screen.queryByText('未找到设备，请靠近设备后再次查找。')).not.toBeInTheDocument()
  })

  it('stops an active scan when the app becomes hidden', async () => {
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })

    act(() => document.dispatchEvent(new Event('visibilitychange')))

    expect(transport.stopScan).toHaveBeenCalled()
  })

  it('ignores a delayed result after stopping the scan', async () => {
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    act(() => transport.onDevice?.({ connectionId: 'stale', name: '不应出现', rssi: -45 }))

    expect(transport.stopScan).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('不应出现')).not.toBeInTheDocument()
  })

  it('stops scanning before opening connection admission for the selected device', async () => {
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ })))

    expect(transport.stopScan).toHaveBeenCalled()
    expect(screen.getByText('正在连接 Ubuntu 设备')).toBeInTheDocument()
    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()
  })

  it('keeps the user in discovery when scan stop does not acknowledge before selecting', async () => {
    vi.useFakeTimers()
    renderDiscover()
    transport.stopScan = vi.fn(() => new Promise<void>(() => undefined))
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))

    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))
    await act(async () => vi.advanceTimersByTimeAsync(4_000))

    expect(screen.getByText('暂时无法停止设备查找，请重试。')).toBeInTheDocument()
    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()
    expect(transport.stopScan).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }))
    await act(async () => vi.advanceTimersByTimeAsync(4_000))

    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()
    expect(transport.stopScan).toHaveBeenCalledTimes(2)
  })

  it('does not start admission while a timed-out stop remains unconfirmed', async () => {
    vi.useFakeTimers()
    renderDiscover()
    let resolveSecondStop: (() => void) | undefined
    transport.stopScan = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>(() => undefined))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecondStop = resolve
          }),
      )
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))
    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))
    await act(async () => vi.advanceTimersByTimeAsync(4_000))

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }))
    await act(async () => undefined)

    expect(transport.scan).toHaveBeenCalledTimes(1)
    expect(transport.stopScan).toHaveBeenCalledTimes(2)
    expect(transport.connect).not.toHaveBeenCalled()
    resolveSecondStop?.()
    await act(async () => undefined)
    expect(transport.connect).toHaveBeenCalledTimes(1)
  })

  it('does not let a late acknowledgement from an older stop unblock a newer stop', async () => {
    vi.useFakeTimers()
    renderDiscover()
    let resolveFirstStop: (() => void) | undefined
    transport.stopScan = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstStop = resolve
          }),
      )
      .mockImplementationOnce(() => new Promise<void>(() => undefined))

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))
    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))
    await act(async () => vi.advanceTimersByTimeAsync(4_000))

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }))
    resolveFirstStop?.()
    await act(async () => undefined)

    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()
    expect(transport.stopScan).toHaveBeenCalledTimes(2)
  })

  it('recovers discovery after scan start rejects', async () => {
    renderDiscover()
    transport.scan = vi
      .fn()
      .mockRejectedValueOnce(new Error('scan failed'))
      .mockResolvedValue(undefined)

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await screen.findByText('暂时无法查找设备，请稍后重试。')
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))

    await vi.waitFor(() => expect(transport.scan).toHaveBeenCalledTimes(2))
  })

  it('does not misreport no devices when automatic scan stop is unconfirmed', async () => {
    vi.useFakeTimers()
    renderDiscover()
    transport.stopScan = vi.fn(() => new Promise<void>(() => undefined))
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)

    await act(async () => vi.advanceTimersByTimeAsync(19_000))

    expect(screen.getByText('停止查找失败，请重试。')).toBeInTheDocument()
    expect(screen.queryByText('未找到设备，请靠近设备后再次查找。')).not.toBeInTheDocument()
  })

  it('stops a deferred scan when the app is hidden and ignores its late result', async () => {
    vi.useFakeTimers()
    renderDiscover()
    let resolveScan: (() => void) | undefined
    let reportDevice:
      | ((device: { connectionId: string; name: string; rssi: number | null }) => void)
      | undefined
    transport.scan = vi.fn(
      (onDevice) =>
        new Promise<void>((resolve) => {
          reportDevice = onDevice
          resolveScan = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => undefined)

    expect(transport.stopScan).toHaveBeenCalledTimes(1)
    resolveScan?.()
    await act(async () => undefined)
    act(() => reportDevice?.({ connectionId: 'late', name: '不应出现', rssi: -45 }))
    await act(async () => vi.advanceTimersByTimeAsync(15_000))

    expect(screen.queryByText('正在查找附近设备…')).not.toBeInTheDocument()
    expect(screen.queryByText('不应出现')).not.toBeInTheDocument()
    expect(screen.queryByText('未找到设备，请靠近设备后再次查找。')).not.toBeInTheDocument()
  })

  it('stops a deferred scan when the discovery page unmounts', async () => {
    const view = renderDiscover()
    transport.scan = vi.fn(() => new Promise<void>(() => undefined))

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    await act(async () => {
      view.unmount()
      await undefined
    })

    expect(transport.stopScan).toHaveBeenCalledTimes(1)
  })

  it('does not let an older scan rejection overwrite a newer active scan', async () => {
    renderDiscover()
    let rejectFirstScan: ((error: Error) => void) | undefined
    transport.scan = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstScan = reject
          }),
      )
      .mockResolvedValueOnce(undefined)

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => undefined)

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    rejectFirstScan?.(new Error('late scan failure'))
    await act(async () => undefined)

    expect(screen.getByText('正在查找附近设备…')).toBeInTheDocument()
    expect(screen.queryByText('暂时无法查找设备，请稍后重试。')).not.toBeInTheDocument()
    expect(useProvisioningStore.getState().connection).toBe('discovering')
  })

  it('recovers selection when scan stop throws synchronously', async () => {
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.onDevice?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -45 }))
    transport.stopScan = vi.fn(() => {
      throw new Error('raw plugin failure')
    })

    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))

    await screen.findByText('暂时无法停止设备查找，请重试。')
    expect(screen.getByRole('button', { name: '重试连接' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '选择其他设备' })).toBeEnabled()
    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()
  })

  it('retires a deferred initialization when the app becomes hidden', async () => {
    renderDiscover()
    let resolveInitialize: (() => void) | undefined
    transport.initialize = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInitialize = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    resolveInitialize?.()
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.isEnabled).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
    expect(useProvisioningStore.getState().connection).toBe('idle')
  })

  it('retires a deferred Bluetooth check when the app becomes hidden', async () => {
    renderDiscover()
    let resolveEnabled: ((value: boolean) => void) | undefined
    transport.isEnabled = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveEnabled = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    resolveEnabled?.(true)
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
  })

  it('retires a deferred preparation when the discovery page unmounts', async () => {
    const view = renderDiscover()
    let resolveEnabled: ((value: boolean) => void) | undefined
    transport.isEnabled = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveEnabled = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    await act(async () => {
      view.unmount()
      await undefined
    })
    resolveEnabled?.(true)
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
  })

  it('retires a deferred preparation when the user returns from discovery', async () => {
    renderDiscover()
    let resolveInitialize: (() => void) | undefined
    transport.initialize = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInitialize = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    resolveInitialize?.()
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.isEnabled).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
  })

  it('retires a deferred legacy location success when the app becomes hidden', async () => {
    const originalUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android 10' })
    renderDiscover()
    let resolveLocation: ((value: boolean) => void) | undefined
    ;(
      transport as BleTransport & { isLocationEnabled?: () => Promise<boolean> }
    ).isLocationEnabled = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLocation = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    resolveLocation?.(true)
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
    expect(useProvisioningStore.getState().connection).toBe('idle')
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent })
  })

  it('retires a deferred legacy location failure when the user returns', async () => {
    const originalUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android 10' })
    renderDiscover()
    let resolveLocation: ((value: boolean) => void) | undefined
    ;(
      transport as BleTransport & { isLocationEnabled?: () => Promise<boolean> }
    ).isLocationEnabled = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLocation = resolve
        }),
    )

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    resolveLocation?.(false)
    await act(async () => undefined)

    expect(transport.stopScan).not.toHaveBeenCalled()
    expect(transport.scan).not.toHaveBeenCalled()
    expect(screen.queryByText('请打开位置信息以查找附近设备。')).not.toBeInTheDocument()
    expect(useProvisioningStore.getState().connection).toBe('idle')
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent })
  })

  it('does not mix results from a prior scan into a new scan', async () => {
    renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    const firstScan = transport.onDevice
    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => firstScan?.({ connectionId: 'old', name: '旧设备', rssi: -45 }))
    act(() => transport.onDevice?.({ connectionId: 'new', name: '新设备', rssi: -45 }))

    expect(screen.queryByText('旧设备')).not.toBeInTheDocument()
    expect(screen.getByText('新设备')).toBeInTheDocument()
  })

  it('stops an active scan when the page unmounts', async () => {
    const view = renderDiscover()
    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)

    view.unmount()

    expect(transport.stopScan).toHaveBeenCalled()
  })

  it('offers Bluetooth settings when Bluetooth is turned off', async () => {
    renderDiscover()
    transport.isEnabled = vi.fn().mockResolvedValue(false)
    const bluetoothSettings = vi.fn().mockResolvedValue(undefined)
    ;(
      transport as BleTransport & { openBluetoothSettings?: () => Promise<void> }
    ).openBluetoothSettings = bluetoothSettings

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))

    await screen.findByText('请先打开蓝牙以查找附近设备。')
    fireEvent.click(screen.getByRole('button', { name: '打开蓝牙设置' }))
    expect(bluetoothSettings).toHaveBeenCalledTimes(1)
  })

  it('explains an unavailable Bluetooth adapter without mislabeling it as a permission denial', async () => {
    renderDiscover()
    transport.initialize = vi.fn().mockRejectedValue(new Error('transport.unsupported'))

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))

    await screen.findByText('此手机不支持附近设备连接。')
    expect(screen.queryByText('需要附近设备权限才能查找设备。')).not.toBeInTheDocument()
  })

  it('offers location settings when Android 11 location services are disabled', async () => {
    const originalUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Android 11' })
    renderDiscover()
    const openLocationSettings = vi.fn().mockResolvedValue(undefined)
    ;(
      transport as BleTransport & { isLocationEnabled?: () => Promise<boolean> }
    ).isLocationEnabled = vi.fn().mockResolvedValue(false)
    ;(
      transport as BleTransport & { openLocationSettings?: () => Promise<void> }
    ).openLocationSettings = openLocationSettings

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))

    await screen.findByText('请打开位置信息以查找附近设备。')
    fireEvent.click(screen.getByRole('button', { name: '打开位置信息设置' }))
    expect(openLocationSettings).toHaveBeenCalledTimes(1)
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent })
  })

  it('consumes a failed settings action without exposing plugin details', async () => {
    renderDiscover()
    transport.isEnabled = vi.fn().mockResolvedValue(false)
    ;(
      transport as BleTransport & { openBluetoothSettings?: () => Promise<void> }
    ).openBluetoothSettings = vi
      .fn()
      .mockRejectedValue(
        new Error('AA:BB:CC username=private-user passphrase=private-pass payload=raw stack=raw'),
      )
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    localStorage.clear()
    sessionStorage.clear()
    const consoleError = vi.spyOn(console, 'error')

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await screen.findByRole('button', { name: '打开蓝牙设置' })
    fireEvent.click(screen.getByRole('button', { name: '打开蓝牙设置' }))

    await screen.findByText('无法打开系统设置，请手动完成后返回应用。')
    expect(document.body.textContent).not.toMatch(/AA:BB|private-user|private-pass|payload|stack/)
    expect(JSON.stringify(window.__APP_DIAGNOSTICS__?.getErrors() ?? [])).not.toMatch(
      /AA:BB|private-user|private-pass|payload|stack/,
    )
    expect(JSON.stringify(window.__APP_DIAGNOSTICS__?.getEventLog() ?? [])).not.toMatch(
      /AA:BB|private-user|private-pass|payload|stack/,
    )
    expect(JSON.stringify(localStorage)).not.toMatch(/private-user|private-pass/)
    expect(JSON.stringify(sessionStorage)).not.toMatch(/private-user|private-pass/)
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })
})
