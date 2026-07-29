import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearProvisioningClient,
  connectProvisioningWifi,
  setProvisioningClient,
} from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'

afterEach(async () => {
  await clearProvisioningClient()
  useProvisioningStore.getState().setForeground(true)
})

describe('provisioning Wi-Fi operation', () => {
  it('stores the terminal result in session state instead of a route callback', async () => {
    const request = vi.fn().mockResolvedValue({ connected: true })
    setProvisioningClient({ request, close: vi.fn().mockResolvedValue(undefined) } as never)

    connectProvisioningWifi(new Uint8Array([0x41]), 'temporary-secret')

    await vi.waitFor(() =>
      expect(useProvisioningStore.getState().pendingWifiResult).toBe('connected'),
    )
    expect(request).toHaveBeenCalledWith(
      'wifi.connect',
      { ssid: new Uint8Array([0x41]), passphrase: 'temporary-secret' },
      50_000,
    )
  })

  it('keeps a disconnected terminal result recoverable without exposing the transport error', async () => {
    const request = vi.fn().mockRejectedValue(new Error('transport.disconnected'))
    setProvisioningClient({ request, close: vi.fn().mockResolvedValue(undefined) } as never)

    connectProvisioningWifi(new Uint8Array([0x41]), 'temporary-secret')

    await vi.waitFor(() =>
      expect(useProvisioningStore.getState().pendingWifiResult).toBe('disconnected'),
    )
  })
})
