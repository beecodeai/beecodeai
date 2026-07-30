import { BleClient } from '@capacitor-community/bluetooth-le'
import { type BleTransport, type NearbyDevice, PROVISIONING_GATT } from './transport'

export class CapacitorBleTransport implements BleTransport {
  async initialize(): Promise<void> {
    await sanitizeBleFailure('initialize', () =>
      BleClient.initialize({ androidNeverForLocation: true }),
    )
  }

  async isEnabled(): Promise<boolean> {
    return sanitizeBleFailure('availability', () => BleClient.isEnabled())
  }

  async openBluetoothSettings(): Promise<void> {
    await sanitizeBleFailure('availability', () => BleClient.openBluetoothSettings())
  }

  async openAppSettings(): Promise<void> {
    await sanitizeBleFailure('availability', () => BleClient.openAppSettings())
  }
  async isLocationEnabled(): Promise<boolean> {
    return sanitizeBleFailure('availability', () => BleClient.isLocationEnabled())
  }
  async openLocationSettings(): Promise<void> {
    await sanitizeBleFailure('availability', () => BleClient.openLocationSettings())
  }

  async scan(onDevice: (device: NearbyDevice) => void): Promise<void> {
    await sanitizeBleFailure('scan', () =>
      BleClient.requestLEScan(
        { services: [PROVISIONING_GATT.service], allowDuplicates: true },
        ({ device, localName, rssi }) => {
          onDevice({
            connectionId: device.deviceId,
            name: localName ?? device.name ?? 'Ubuntu 设备',
            rssi: rssi ?? null,
          })
        },
      ),
    )
  }

  async stopScan(): Promise<void> {
    await sanitizeBleFailure('scan', () => BleClient.stopLEScan())
  }

  async startEnabledNotifications(onEnabledChanged: (enabled: boolean) => void): Promise<void> {
    await sanitizeBleFailure('availability', () =>
      BleClient.startEnabledNotifications(onEnabledChanged),
    )
  }

  async stopEnabledNotifications(): Promise<void> {
    await sanitizeBleFailure('availability', () => BleClient.stopEnabledNotifications())
  }

  async connect(connectionId: string, onDisconnect: () => void): Promise<void> {
    await sanitizeBleFailure('connection', () => BleClient.connect(connectionId, onDisconnect))
  }

  async createBond(connectionId: string, options?: { timeout: number }): Promise<void> {
    await sanitizeBleFailure('pairing', () => BleClient.createBond(connectionId, options))
  }

  async disconnect(connectionId: string): Promise<void> {
    await sanitizeBleFailure('connection', () => BleClient.disconnect(connectionId))
  }

  async getMtu(connectionId: string): Promise<number> {
    return sanitizeBleFailure('connection', () => BleClient.getMtu(connectionId))
  }

  async write(connectionId: string, characteristic: string, value: Uint8Array): Promise<void> {
    await sanitizeBleFailure('write', () =>
      BleClient.write(
        connectionId,
        PROVISIONING_GATT.service,
        characteristic,
        new DataView(value.buffer, value.byteOffset, value.byteLength),
      ),
    )
  }

  async subscribe(
    connectionId: string,
    characteristic: string,
    onValue: (value: Uint8Array) => void,
  ): Promise<void> {
    await sanitizeBleFailure('subscribe', () =>
      BleClient.startNotifications(
        connectionId,
        PROVISIONING_GATT.service,
        characteristic,
        (value) => onValue(dataViewBytes(value)),
      ),
    )
  }

  async unsubscribe(connectionId: string, characteristic: string): Promise<void> {
    await sanitizeBleFailure('connection', () =>
      BleClient.stopNotifications(connectionId, PROVISIONING_GATT.service, characteristic),
    )
  }
}

function dataViewBytes(value: DataView): Uint8Array {
  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
}

async function sanitizeBleFailure<T>(
  operation:
    | 'availability'
    | 'connection'
    | 'initialize'
    | 'pairing'
    | 'scan'
    | 'subscribe'
    | 'write',
  execute: () => Promise<T>,
): Promise<T> {
  try {
    return await execute()
  } catch (error) {
    throw new Error(bleErrorCode(operation, error))
  }
}

function bleErrorCode(operation: string, error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  if (message.includes('permission') || message.includes('denied'))
    return 'transport.permission_denied'
  if (message.includes('not supported') || message.includes('unsupported'))
    return 'transport.unsupported'
  if (
    message.includes('authentication') ||
    message.includes('encryption') ||
    message.includes('bond')
  )
    return 'transport.pairing_required'
  if (operation === 'scan') return 'transport.scan_failed'
  return 'transport.disconnected'
}
