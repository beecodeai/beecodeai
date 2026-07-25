export const PROVISIONING_GATT = {
  service: 'aad20142-4521-4efb-863b-3ac7007cdb6b',
  deviceInfo: 'c6383b2c-14fa-4bf5-a28c-a0c448e01f4a',
  request: 'c771c33a-1f78-410f-92b5-05324b6fa8fd',
  response: 'dccc636e-d3a1-4de3-b4ad-767a378d23cd',
} as const

export interface NearbyDevice {
  /** Ephemeral connection handle. Never persist or display it. */
  connectionId: string
  name: string
  rssi: number | null
}

export interface BleTransport {
  initialize(): Promise<void>
  isEnabled(): Promise<boolean>
  scan(onDevice: (device: NearbyDevice) => void): Promise<void>
  stopScan(): Promise<void>
}
