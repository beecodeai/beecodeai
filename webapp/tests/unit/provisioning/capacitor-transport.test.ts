import { describe, expect, it, vi } from 'vitest'

const ble = vi.hoisted(() => ({
  BleClient: {
    initialize: vi.fn(),
    isEnabled: vi.fn(),
    requestLEScan: vi.fn(),
    stopLEScan: vi.fn(),
    connect: vi.fn(),
    createBond: vi.fn(),
    disconnect: vi.fn(),
    getMtu: vi.fn(),
    write: vi.fn(),
    startNotifications: vi.fn(),
    stopNotifications: vi.fn(),
    startEnabledNotifications: vi.fn(),
    stopEnabledNotifications: vi.fn(),
    openBluetoothSettings: vi.fn(),
    openAppSettings: vi.fn(),
    isLocationEnabled: vi.fn(),
    openLocationSettings: vi.fn(),
  },
}))
vi.mock('@capacitor-community/bluetooth-le', () => ble)

import { CapacitorBleTransport } from '@/features/provisioning/ble/capacitor-transport'

describe('CapacitorBleTransport', () => {
  it('converts raw plugin failure details into a stable permission code', async () => {
    ble.BleClient.initialize.mockRejectedValueOnce(
      new Error('permission denied at AA:BB:CC:DD payload=private-passphrase stack=raw'),
    )
    const transport = new CapacitorBleTransport()

    const failure = await transport.initialize().catch((error: Error) => error)
    expect(failure).toMatchObject({ message: 'transport.permission_denied' })
    expect(failure.message).not.toMatch(/AA:BB|payload|passphrase|stack/)
  })

  it('converts an encrypted characteristic failure into a pairing requirement', async () => {
    ble.BleClient.write.mockRejectedValueOnce(new Error('GATT_INSUFFICIENT_AUTHENTICATION 0x85'))
    const transport = new CapacitorBleTransport()

    await expect(
      transport.write('ephemeral', 'characteristic', new Uint8Array([1])),
    ).rejects.toThrow('transport.pairing_required')
  })

  it('forwards the admission-bounded pairing timeout to the plugin', async () => {
    ble.BleClient.createBond.mockResolvedValueOnce(undefined)
    const transport = new CapacitorBleTransport()

    await transport.createBond('ephemeral', { timeout: 8_000 })

    expect(ble.BleClient.createBond).toHaveBeenCalledWith('ephemeral', { timeout: 8_000 })
  })

  it('converts the plugin bonding timeout into a stable pairing requirement', async () => {
    ble.BleClient.createBond.mockRejectedValueOnce(new Error('Bonding timeout. raw plugin detail'))
    const transport = new CapacitorBleTransport()

    await expect(transport.createBond('ephemeral', { timeout: 8_000 })).rejects.toThrow(
      'transport.pairing_required',
    )
  })

  it('forwards Bluetooth adapter state notifications', async () => {
    let pluginCallback: ((enabled: boolean) => void) | undefined
    ble.BleClient.startEnabledNotifications.mockImplementationOnce(async (callback) => {
      pluginCallback = callback
    })
    ble.BleClient.stopEnabledNotifications.mockResolvedValueOnce(undefined)
    const onEnabledChanged = vi.fn()
    const transport = new CapacitorBleTransport()

    await transport.startEnabledNotifications(onEnabledChanged)
    pluginCallback?.(false)
    await transport.stopEnabledNotifications()

    expect(onEnabledChanged).toHaveBeenCalledWith(false)
    expect(ble.BleClient.stopEnabledNotifications).toHaveBeenCalledTimes(1)
  })
})
