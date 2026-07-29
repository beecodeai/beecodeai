import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { PROVISIONING_ERROR } from '@/features/provisioning/errors'
import {
  beginProvisioningSession,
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
  it('retains only a whitelisted admission failure code after cleanup', async () => {
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(),
      createBond: vi.fn().mockRejectedValue(new Error('raw-plugin-error private-payload')),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }

    await expect(
      beginProvisioningSession(transport, {
        connectionId: 'ephemeral',
        name: 'Ubuntu 设备',
        rssi: null,
      }),
    ).rejects.toThrow('raw-plugin-error private-payload')

    expect(useProvisioningStore.getState().admissionFailure).toBe('transport.disconnected')
    expect(JSON.stringify(useProvisioningStore.getState())).not.toContain('private-payload')
  })

  it('shares an in-progress admission instead of starting two BLE connections', async () => {
    let resolveConnect: (() => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveConnect = resolve
          }),
      ),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }

    const first = beginProvisioningSession(transport, {
      connectionId: 'ephemeral',
      name: 'Ubuntu 设备',
      rssi: null,
    })
    const second = beginProvisioningSession(transport, {
      connectionId: 'ephemeral',
      name: 'Ubuntu 设备',
      rssi: null,
    })

    await vi.waitFor(() => expect(transport.connect).toHaveBeenCalledTimes(1))
    expect(second).toBe(first)
    await clearProvisioningClient()
    resolveConnect?.()
    await expect(first).rejects.toThrow('transport.disconnected')
  })

  it('does not revive a cleared admission when its pending connect later resolves', async () => {
    const resolvers: Array<() => void> = []
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve)
          }),
      ),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const device = { connectionId: 'ephemeral', name: 'Ubuntu 设备', rssi: null }

    const staleAdmission = beginProvisioningSession(transport, device)
    await vi.waitFor(() => expect(transport.connect).toHaveBeenCalledTimes(1))
    await clearProvisioningClient()
    resolvers.shift()?.()

    await expect(staleAdmission).rejects.toThrow('transport.disconnected')
    expect(useProvisioningStore.getState().connection).not.toBe('ready')

    const nextAdmission = beginProvisioningSession(transport, device)
    await vi.waitFor(() => expect(transport.connect).toHaveBeenCalledTimes(2))
    await clearProvisioningClient()
    resolvers.shift()?.()
    await expect(nextAdmission).rejects.toThrow('transport.disconnected')
  })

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
