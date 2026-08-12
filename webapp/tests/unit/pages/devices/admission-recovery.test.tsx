import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { encodeCanonicalCbor } from '@/features/provisioning/protocol/cbor'
import { encodeFrames, FRAME_KIND } from '@/features/provisioning/protocol/frame'
import {
  clearProvisioningClient,
  setProvisioningDevice,
  setProvisioningTransport,
} from '@/features/provisioning/session'
import { DeviceConnect } from '@/pages/devices/connect'
import { DeviceDiscover } from '@/pages/devices/discover'
import { useProvisioningStore } from '@/services/provisioning-store'

afterEach(async () => {
  cleanup()
  await clearProvisioningClient()
  useProvisioningStore.getState().setForeground(true)
})

describe('admission failure recovery', () => {
  it('returns from Connect to Discover with a stable pairing recovery action', async () => {
    const transport: BleTransport = {
      initialize: vi.fn().mockResolvedValue(undefined),
      isEnabled: vi.fn().mockResolvedValue(true),
      scan: vi.fn(),
      stopScan: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(undefined),
      createBond: vi.fn().mockRejectedValue(new Error('transport.pairing_required')),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    setProvisioningTransport(transport)
    setProvisioningDevice({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: null })

    render(
      <MemoryRouter initialEntries={['/devices/connect']}>
        <Routes>
          <Route path="/devices/connect" element={<DeviceConnect />} />
          <Route path="/devices/discover" element={<DeviceDiscover transport={transport} />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(useProvisioningStore.getState().admissionFailure).toBe('transport.pairing_required'),
    )
    await screen.findByText('配对未完成，请在系统配对提示中确认后重新查找设备。')
    expect(screen.getByRole('button', { name: '开始查找' })).toBeEnabled()
    expect(screen.queryByText('连接设备')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('transport.pairing_required')
  })

  it('shows a busy-device recovery action after a session.open failure envelope', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn().mockResolvedValue(undefined),
      isEnabled: vi.fn().mockResolvedValue(true),
      scan: vi.fn(),
      stopScan: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(undefined),
      createBond: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    setProvisioningTransport(transport)
    setProvisioningDevice({ connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: null })

    render(
      <MemoryRouter initialEntries={['/devices/connect']}>
        <Routes>
          <Route path="/devices/connect" element={<DeviceConnect />} />
          <Route path="/devices/discover" element={<DeviceDiscover transport={transport} />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(transport.write).toHaveBeenCalled())
    respondFailure(onResponse!, 'control.busy')

    await waitFor(() =>
      expect(useProvisioningStore.getState().admissionFailure).toBe('control.busy'),
    )
    await screen.findByText('设备正在被其他手机设置，请稍后重新查找。')
    expect(document.body.textContent).not.toContain('control.busy')
  })
})

function respondFailure(callback: (value: Uint8Array) => void, code: string): void {
  const response = encodeCanonicalCbor({
    protocol_major: 1,
    request_id: 1,
    ok: false,
    error: { code, retryable: false },
  })
  for (const frame of encodeFrames({
    kind: FRAME_KIND.response,
    requestId: 1,
    payload: response,
    maxPayloadBytes: 20,
  }))
    callback(frame)
}
