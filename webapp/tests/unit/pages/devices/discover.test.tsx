import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { DeviceDiscover } from '@/pages/devices/discover'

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
  }
}

let transport: ReturnType<typeof createTransport>

function renderDiscover() {
  transport = createTransport()
  return render(
    <MemoryRouter>
      <DeviceDiscover transport={transport} />
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('DeviceDiscover', () => {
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

    expect(transport.stopScan).toHaveBeenCalledTimes(1)
  })
})
