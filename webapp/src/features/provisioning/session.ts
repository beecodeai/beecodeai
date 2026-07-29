import { useProvisioningStore } from '@/services/provisioning-store'
import type { BleTransport, NearbyDevice } from './ble/transport'
import { ProvisioningClient } from './protocol/client'

let activeClient: ProvisioningClient | null = null
let activeTransport: BleTransport | null = null
let activeDevice: NearbyDevice | null = null
let sessionGeneration = 0
let preserveOnNextRouteChange = false

export function setProvisioningTransport(transport: BleTransport): void {
  activeTransport = transport
}

export function getProvisioningTransport(): BleTransport | null {
  return activeTransport
}
export function setProvisioningDevice(device: NearbyDevice): void {
  activeDevice = device
}
export function getProvisioningDevice(): NearbyDevice | null {
  return activeDevice
}
export function preserveProvisioningSession(): void {
  preserveOnNextRouteChange = true
}
export async function endConnectRoute(): Promise<void> {
  if (preserveOnNextRouteChange) {
    preserveOnNextRouteChange = false
    return
  }
  await clearProvisioningClient()
}

export function setProvisioningClient(client: ProvisioningClient): void {
  activeClient = client
}

export function getProvisioningClient(): ProvisioningClient | null {
  return activeClient
}

/**
 * Wi-Fi configuration is deliberately owned by the in-memory session, not a
 * route.  A backgrounded or unmounted page therefore cannot perform a late
 * navigation when the device finally returns its terminal result.
 */
export function connectProvisioningWifi(ssid: Uint8Array, passphrase: string): void {
  const client = activeClient
  if (!client) {
    useProvisioningStore
      .getState()
      .setPendingWifiResult({ status: 'failed', code: 'transport.disconnected' })
    return
  }
  useProvisioningStore.getState().setWifi('connecting')
  void client
    .request('wifi.connect', { ssid, passphrase }, 50_000)
    .then(() => {
      useProvisioningStore.getState().setWifi('connected')
      useProvisioningStore.getState().setPendingWifiResult({ status: 'connected', code: null })
    })
    .catch((error) => {
      useProvisioningStore.getState().setWifi('failed')
      useProvisioningStore.getState().setPendingWifiResult({
        status: stableWifiErrorCode(error) === 'transport.disconnected' ? 'disconnected' : 'failed',
        code: stableWifiErrorCode(error),
      })
    })
}

function stableWifiErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  return new Set([
    'control.busy',
    'transport.disconnected',
    'transport.timeout',
    'wifi.activation_timeout',
    'wifi.authentication_failed',
    'wifi.network_manager_restarted',
    'wifi.no_default_route',
    'wifi.not_found',
    'wifi.unavailable',
  ]).has(code)
    ? code
    : 'wifi.failed'
}

/** New BLE work is foreground-only; existing requests may finish safely. */
export function canStartProvisioningOperation(): boolean {
  return useProvisioningStore.getState().foreground
}

/**
 * Starts the one in-memory provisioning session.  It deliberately belongs to
 * the feature, rather than to a route: moving from login to network must not
 * disconnect the device.
 */
export async function beginProvisioningSession(
  transport: BleTransport,
  device: NearbyDevice,
): Promise<Record<string, unknown>> {
  if (!canStartProvisioningOperation()) throw new Error('app.background')
  await clearProvisioningClient()
  const generation = ++sessionGeneration
  const client = new ProvisioningClient(transport, device.connectionId, () => {
    if (generation !== sessionGeneration) return
    activeClient = null
    activeTransport = null
    activeDevice = null
    useProvisioningStore.getState().reset()
    useProvisioningStore.getState().setConnection('disconnected')
  })
  activeTransport = transport
  activeDevice = device
  activeClient = client
  useProvisioningStore.getState().setConnection('connecting')

  try {
    const deviceInfo = await client.connectAndAdmit()
    if (generation !== sessionGeneration) throw new Error('transport.disconnected')
    if (typeof deviceInfo.hostname === 'string')
      useProvisioningStore.getState().setDeviceName(deviceInfo.hostname)
    useProvisioningStore.getState().setConnection('ready')
    return deviceInfo
  } catch (error) {
    if (generation === sessionGeneration) {
      activeClient = null
      activeTransport = null
      useProvisioningStore.getState().setConnection('disconnected')
      await client.close()
    }
    throw error
  }
}

export async function clearProvisioningClient(): Promise<void> {
  sessionGeneration += 1
  const client = activeClient
  activeClient = null
  activeTransport = null
  activeDevice = null
  preserveOnNextRouteChange = false
  useProvisioningStore.getState().reset()
  await client?.close()
}
