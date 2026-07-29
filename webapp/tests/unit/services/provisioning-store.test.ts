import { afterEach, describe, expect, it } from 'vitest'
import * as provisioningSession from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'

afterEach(() => useProvisioningStore.getState().reset())

describe('provisioning store', () => {
  it('keeps product state across pages without retaining credentials or BLE addresses', () => {
    useProvisioningStore.getState().setConnection('ready')
    useProvisioningStore.getState().setDeviceName('Ubuntu 设备-12AB')
    useProvisioningStore.getState().setWifi('connecting')

    const state = useProvisioningStore.getState()
    expect(state.connection).toBe('ready')
    expect(state.deviceName).toBe('Ubuntu 设备-12AB')
    expect(state.wifi).toBe('connecting')
    expect(Object.keys(state)).not.toContain('password')
    expect(Object.keys(state)).not.toContain('passphrase')
    expect(Object.keys(state)).not.toContain('connectionId')
  })

  it('can cache a non-secret Wi-Fi result while the app is backgrounded', () => {
    useProvisioningStore.getState().setForeground(false)
    useProvisioningStore.getState().setPendingWifiResult('connected')

    expect(useProvisioningStore.getState()).toMatchObject({
      foreground: false,
      pendingWifiResult: 'connected',
    })
  })

  it('does not allow a new provisioning operation while the app is backgrounded', () => {
    useProvisioningStore.getState().setForeground(false)

    const canStart = (
      provisioningSession as unknown as { canStartProvisioningOperation?: () => boolean }
    ).canStartProvisioningOperation

    expect(canStart).toBeTypeOf('function')
    expect(canStart?.()).toBe(false)
  })
})
