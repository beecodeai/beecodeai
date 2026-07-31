export const PROVISIONING_GATT = {
  service: 'aad20142-4521-4efb-863b-3ac7007cdb6b',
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
  openBluetoothSettings?(): Promise<void>
  openAppSettings?(): Promise<void>
  isLocationEnabled?(): Promise<boolean>
  openLocationSettings?(): Promise<void>
  scan(onDevice: (device: NearbyDevice) => void): Promise<void>
  stopScan(): Promise<void>
  startEnabledNotifications?(onEnabledChanged: (enabled: boolean) => void): Promise<void>
  stopEnabledNotifications?(): Promise<void>
  connect(connectionId: string, onDisconnect: () => void): Promise<void>
  createBond(connectionId: string, options?: { timeout: number }): Promise<void>
  disconnect(connectionId: string): Promise<void>
  getMtu(connectionId: string): Promise<number>
  write(connectionId: string, characteristic: string, value: Uint8Array): Promise<void>
  subscribe(
    connectionId: string,
    characteristic: string,
    onValue: (value: Uint8Array) => void,
  ): Promise<void>
  unsubscribe(connectionId: string, characteristic: string): Promise<void>
}
