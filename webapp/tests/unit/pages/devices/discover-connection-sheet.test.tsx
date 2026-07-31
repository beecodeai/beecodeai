import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BleTransport, NearbyDevice } from '@/features/provisioning/ble/transport'
import { useProvisioningStore } from '@/services/provisioning-store'

const session = vi.hoisted(() => ({
  beginProvisioningSession: vi.fn(),
  clearProvisioningClient: vi.fn(),
  setProvisioningDevice: vi.fn(),
  setProvisioningTransport: vi.fn(),
}))

vi.mock('@/features/provisioning/session', () => session)

import { DeviceDiscover } from '@/pages/devices/discover'

function createTransport(): BleTransport & {
  report?: (device: NearbyDevice) => void
} {
  const transport: BleTransport & { report?: (device: NearbyDevice) => void } = {
    initialize: vi.fn().mockResolvedValue(undefined),
    isEnabled: vi.fn().mockResolvedValue(true),
    scan: vi.fn().mockImplementation(async (report) => {
      transport.report = report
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
  return transport
}

function Location() {
  return <p>{useLocation().pathname}</p>
}

function renderDiscover(transport: BleTransport) {
  return render(
    <MemoryRouter initialEntries={['/devices/discover']}>
      <Routes>
        <Route path="/devices/discover" element={<DeviceDiscover transport={transport} />} />
        <Route path="/devices/connect" element={<Location />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  session.beginProvisioningSession.mockReset()
  session.clearProvisioningClient.mockReset()
  session.setProvisioningDevice.mockReset()
  session.setProvisioningTransport.mockReset()
  useProvisioningStore.getState().reset()
})

describe('DeviceDiscover connection sheet', () => {
  it('establishes session.open in a sheet before entering the login page', async () => {
    let finishAdmission: ((value: Record<string, unknown>) => void) | undefined
    session.beginProvisioningSession.mockImplementation(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishAdmission = resolve
        }),
    )
    const transport = createTransport()
    renderDiscover(transport)

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.report?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -55 }))
    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))

    await screen.findByText('正在连接 Ubuntu 设备')
    await screen.findByText('正在建立安全连接，请保持靠近设备。')
    expect(session.beginProvisioningSession).toHaveBeenCalledWith(transport, {
      connectionId: 'ephemeral',
      name: 'Ubuntu 设备',
      rssi: -55,
    })
    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()

    useProvisioningStore.getState().setConnection('ready')
    finishAdmission?.({ hostname: 'ubuntu-provisioned' })
    await screen.findByText('/devices/connect')
    expect(useProvisioningStore.getState().connection).toBe('ready')
  })

  it('keeps a failed connection in the sheet and retries the selected device', async () => {
    session.beginProvisioningSession
      .mockRejectedValueOnce(new Error('transport.pairing_required'))
      .mockResolvedValueOnce({ hostname: 'ubuntu-provisioned' })
    const transport = createTransport()
    renderDiscover(transport)

    fireEvent.click(screen.getByRole('button', { name: '开始查找' }))
    await act(async () => undefined)
    act(() => transport.report?.({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: -78 }))
    fireEvent.click(screen.getByRole('button', { name: /Ubuntu 设备/ }))

    await screen.findByText('配对未完成，请在系统配对提示中确认后重试。')
    expect(screen.getByRole('button', { name: '重试连接' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '选择其他设备' })).toBeEnabled()
    expect(screen.queryByText('/devices/connect')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }))

    await waitFor(() => expect(session.beginProvisioningSession).toHaveBeenCalledTimes(2))
    await screen.findByText('/devices/connect')
  })
})
