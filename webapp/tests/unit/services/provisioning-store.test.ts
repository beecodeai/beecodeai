import { afterEach, describe, expect, it } from 'vitest'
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
})
