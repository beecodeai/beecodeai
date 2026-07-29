import { BleClient } from '@capacitor-community/bluetooth-le'
import { type BleTransport, type NearbyDevice, PROVISIONING_GATT } from './transport'

export class CapacitorBleTransport implements BleTransport {
  async initialize(): Promise<void> {
    await BleClient.initialize({ androidNeverForLocation: true })
  }

  isEnabled(): Promise<boolean> {
    return BleClient.isEnabled()
  }

  openBluetoothSettings(): Promise<void> {
    return BleClient.openBluetoothSettings()
  }

  openAppSettings(): Promise<void> {
    return BleClient.openAppSettings()
  }
  isLocationEnabled(): Promise<boolean> {
    return BleClient.isLocationEnabled()
  }
  openLocationSettings(): Promise<void> {
    return BleClient.openLocationSettings()
  }

  async scan(onDevice: (device: NearbyDevice) => void): Promise<void> {
    await BleClient.requestLEScan(
      { services: [PROVISIONING_GATT.service], allowDuplicates: true },
      ({ device, localName, rssi }) => {
        onDevice({
          connectionId: device.deviceId,
          name: localName ?? device.name ?? 'Ubuntu 设备',
          rssi: rssi ?? null,
        })
      },
    )
  }

  stopScan(): Promise<void> {
    return BleClient.stopLEScan()
  }

  connect(connectionId: string, onDisconnect: () => void): Promise<void> {
    return BleClient.connect(connectionId, onDisconnect)
  }

  createBond(connectionId: string): Promise<void> {
    return BleClient.createBond(connectionId)
  }

  disconnect(connectionId: string): Promise<void> {
    return BleClient.disconnect(connectionId)
  }

  async getMtu(connectionId: string): Promise<number> {
    return BleClient.getMtu(connectionId)
  }

  async write(connectionId: string, characteristic: string, value: Uint8Array): Promise<void> {
    await BleClient.write(
      connectionId,
      PROVISIONING_GATT.service,
      characteristic,
      new DataView(value.buffer, value.byteOffset, value.byteLength),
    )
  }

  async subscribe(
    connectionId: string,
    characteristic: string,
    onValue: (value: Uint8Array) => void,
  ): Promise<void> {
    await BleClient.startNotifications(
      connectionId,
      PROVISIONING_GATT.service,
      characteristic,
      (value) => onValue(dataViewBytes(value)),
    )
  }

  unsubscribe(connectionId: string, characteristic: string): Promise<void> {
    return BleClient.stopNotifications(connectionId, PROVISIONING_GATT.service, characteristic)
  }
}

function dataViewBytes(value: DataView): Uint8Array {
  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
}
