import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROVISIONING_ERROR } from '@/features/provisioning/errors'
import {
  clearProvisioningClient,
  connectProvisioningWifi,
  endConnectRoute,
  preserveProvisioningSession,
  setProvisioningClient,
} from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'

afterEach(async () => {
  await clearProvisioningClient()
  useProvisioningStore.getState().setForeground(true)
})

describe('provisioning Wi-Fi operation', () => {
  it('preserves Network to Connect once, then terminates Connect to Discover', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    setProvisioningClient({ close } as never)

    preserveProvisioningSession()
    await endConnectRoute()
    expect(close).not.toHaveBeenCalled()

    await endConnectRoute()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('stores the terminal result in session state instead of a route callback', async () => {
    const request = vi.fn().mockResolvedValue({ connected: true })
    setProvisioningClient({ request, close: vi.fn().mockResolvedValue(undefined) } as never)

    connectProvisioningWifi(new Uint8Array([0x41]), 'temporary-secret')

    await vi.waitFor(() =>
      expect(useProvisioningStore.getState().pendingWifiResult).toEqual({
        status: 'connected',
        code: null,
      }),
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
      expect(useProvisioningStore.getState().pendingWifiResult).toEqual({
        status: 'disconnected',
        code: 'transport.disconnected',
      }),
    )
  })

  it('keeps a stable Wi-Fi failure code for foreground and background recovery', async () => {
    const request = vi.fn().mockRejectedValue(new Error('wifi.authentication_failed'))
    setProvisioningClient({ request, close: vi.fn().mockResolvedValue(undefined) } as never)

    connectProvisioningWifi(new Uint8Array([0x41]), 'temporary-secret')

    await vi.waitFor(() =>
      expect(useProvisioningStore.getState().pendingWifiResult).toEqual({
        status: 'failed',
        code: 'wifi.authentication_failed',
      }),
    )
  })

  it.each([
    PROVISIONING_ERROR.controlBusy,
    PROVISIONING_ERROR.authRequired,
    PROVISIONING_ERROR.wifiUnavailable,
    PROVISIONING_ERROR.wifiNotFound,
    PROVISIONING_ERROR.wifiAuthenticationFailed,
    PROVISIONING_ERROR.wifiActivationFailed,
    PROVISIONING_ERROR.wifiActivationTimeout,
    PROVISIONING_ERROR.wifiNoDefaultRoute,
    PROVISIONING_ERROR.networkManagerRestarted,
    PROVISIONING_ERROR.systemInternal,
    PROVISIONING_ERROR.transportDisconnected,
    PROVISIONING_ERROR.transportTimeout,
  ])('retains final contract code %s', async (code) => {
    const request = vi.fn().mockRejectedValue(new Error(code))
    setProvisioningClient({ request, close: vi.fn().mockResolvedValue(undefined) } as never)

    connectProvisioningWifi(new Uint8Array([0x41]), 'temporary-secret')

    await vi.waitFor(() =>
      expect(useProvisioningStore.getState().pendingWifiResult).toEqual({
        status: code === PROVISIONING_ERROR.transportDisconnected ? 'disconnected' : 'failed',
        code,
      }),
    )
  })
})
