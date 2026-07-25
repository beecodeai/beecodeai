import { BleClient } from '@capacitor-community/bluetooth-le'
import { type BleTransport, type NearbyDevice, PROVISIONING_GATT } from './transport'

export class CapacitorBleTransport implements BleTransport {
  async initialize(): Promise<void> {
    await BleClient.initialize({ androidNeverForLocation: true })
  }

  isEnabled(): Promise<boolean> {
    return BleClient.isEnabled()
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
}
