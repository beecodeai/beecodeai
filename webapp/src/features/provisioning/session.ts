import type { ProvisioningDeviceInfo } from '@/services/provisioning-store'
import { useProvisioningStore } from '@/services/provisioning-store'
import type { BleTransport, NearbyDevice } from './ble/transport'
import { PROVISIONING_ERROR, stableAdmissionFailureCode, stableWifiTerminalCode } from './errors'
import { ProvisioningClient } from './protocol/client'

let activeClient: ProvisioningClient | null = null
let activeTransport: BleTransport | null = null
let activeDevice: NearbyDevice | null = null
let sessionGeneration = 0
let preserveOnNextRouteChange = false
let startingSession: Promise<Record<string, unknown>> | null = null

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
        status:
          stableWifiTerminalCode(error) === PROVISIONING_ERROR.transportDisconnected
            ? 'disconnected'
            : 'failed',
        code: stableWifiTerminalCode(error),
      })
    })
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
export function beginProvisioningSession(
  transport: BleTransport,
  device: NearbyDevice,
): Promise<Record<string, unknown>> {
  if (!canStartProvisioningOperation()) return Promise.reject(new Error('app.background'))
  if (startingSession) return startingSession
  const generation = ++sessionGeneration
  const session = (async () => {
    let admitting = true
    // Discovery records the just-selected device before this route mounts.
    // Closing a previous client is necessary, but resetting that new selection
    // here makes Connect redirect before admission reaches native connect.
    if (activeClient) await disposeProvisioningClient()
    if (generation !== sessionGeneration) throw new Error('transport.disconnected')
    const client = new ProvisioningClient(transport, device.connectionId, () => {
      if (generation !== sessionGeneration) return
      // `connectAndAdmit()` reports its own terminal failure after closing the
      // transport.  Do not race that cleanup with a generic disconnect reset:
      // it would erase the whitelist-only recovery code before Discover mounts.
      if (admitting) return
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
      admitting = false
      useProvisioningStore.getState().setDeviceInfo(normalizeDeviceInfo(deviceInfo))
      if (typeof deviceInfo.hostname === 'string')
        useProvisioningStore.getState().setDeviceName(deviceInfo.hostname)
      useProvisioningStore.getState().setConnection('ready')
      return deviceInfo
    } catch (error) {
      if (generation === sessionGeneration) {
        await client.close()
        if (generation === sessionGeneration) {
          activeClient = null
          activeTransport = null
          activeDevice = null
          useProvisioningStore.getState().reset()
          useProvisioningStore.getState().setConnection('disconnected')
          useProvisioningStore.getState().setAdmissionFailure(stableAdmissionFailureCode(error))
        }
      }
      throw error
    } finally {
      admitting = false
    }
  })()
  startingSession = session
  void session
    .finally(() => {
      if (startingSession === session) startingSession = null
    })
    .catch(() => undefined)
  return session
}

function normalizeDeviceInfo(value: Record<string, unknown>): ProvisioningDeviceInfo {
  const text = (field: string) => (typeof value[field] === 'string' ? value[field] : null)
  return {
    hostname: text('hostname'),
    vendor: text('vendor'),
    model: text('model'),
    os_name: text('os_name'),
    os_version: text('os_version'),
  }
}

export async function clearProvisioningClient(): Promise<void> {
  sessionGeneration += 1
  startingSession = null
  await disposeProvisioningClient()
}

async function disposeProvisioningClient(): Promise<void> {
  const client = activeClient
  const hadSession = client !== null || activeTransport !== null || activeDevice !== null
  activeClient = null
  activeTransport = null
  activeDevice = null
  preserveOnNextRouteChange = false
  // A terminal admission failure closes the client before the Connect route
  // observes the cleared device and redirects to Discover.  That subsequent
  // route cleanup is intentionally a no-op for product state: otherwise it
  // would erase the stable recovery code written after the client close.
  if (hadSession) useProvisioningStore.getState().reset()
  await client?.close()
}
